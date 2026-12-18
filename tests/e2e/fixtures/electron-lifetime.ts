import { randomUUID } from "node:crypto";
import type { ElectronApplication } from "@playwright/test";
import { terminateMain } from "./windows-main";

export async function bounded<T>(operation: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Playwright's app.close() disconnects Main's debugger before waiting for exit.
// Keep it attached across a veto. Capture the original methods before test code runs.
function sourceQuitHandler(application: ElectronApplication) {
  return application.evaluateHandle(({ app, dialog, BrowserWindow }) => {
    if (app.isPackaged) throw new Error("Refusing to inject packaged dialogs");
    const original = {
      showOpenDialog: dialog.showOpenDialog,
      showSaveDialog: dialog.showSaveDialog,
      showMessageBox: dialog.showMessageBox,
      showMessageBoxSync: dialog.showMessageBoxSync,
    };
    return async (cleanup: boolean) => {
      const decision = dialog.showMessageBoxSync;
      Object.assign(dialog, original);
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) {
        setImmediate(() => app.quit());
        return "no-window";
      }
      let discarded = false;
      let closed!: () => void;
      try {
        return await new Promise<string>((resolve, reject) => {
          closed = () => resolve(discarded ? "discarded" : "closed");
          window.once("closed", closed);
          dialog.showMessageBoxSync = (...args: unknown[]) => {
            const options = args.at(-1) as { title?: string; buttons?: string[] } | undefined;
            if (
              options?.title !== "Close project workspace?" ||
              options.buttons?.[1] !== "Discard and close"
            ) {
              reject(new Error("Unexpected native dialog during Electron shutdown"));
              return 0;
            }
            try {
              // A normal stop needs an explicit discard decision. Cleanup alone may
              // discard a leftover draft in the isolated source fixture.
              discarded =
                cleanup ||
                (decision !== original.showMessageBoxSync &&
                  Reflect.apply(decision, dialog, args) === 1);
              if (!discarded) resolve("vetoed");
              return discarded ? 1 : 0;
            } catch (error) {
              reject(error);
              return 0;
            }
          };
          app.quit();
        });
      } finally {
        window.removeListener("closed", closed);
        Object.assign(dialog, original);
      }
    };
  });
}

export function launchMarker() {
  return `--epocanvas-e2e-id=${randomUUID()}`;
}

export class ElectronLifetime {
  private readonly child;
  private readonly exit: Promise<void>;
  private identity?: { pid: number; executable: string };
  private quit?: Awaited<ReturnType<typeof sourceQuitHandler>>;

  constructor(
    private readonly application: ElectronApplication,
    readonly marker: string,
    private readonly logs: string[],
  ) {
    this.child = application.process();
    this.exit = new Promise<void>((resolve) => {
      if (this.exited) resolve();
      else this.child.once("exit", () => resolve());
    });
  }

  get exited() {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  async initialize(installed: boolean) {
    this.identity = await this.application.evaluate((_electron, marker) => {
      if (!process.argv.includes(marker))
        throw new Error("Missing isolated Electron launch marker");
      return { pid: process.pid, executable: process.execPath };
    }, this.marker);
    if (!installed) this.quit = await sourceQuitHandler(this.application);
  }

  async stop(cleanup: boolean) {
    if (this.exited) {
      this.logs.push(
        `[lifecycle] already exited code=${this.child.exitCode} signal=${this.child.signalCode}`,
      );
      return;
    }
    // Keep Main's debugger connected across a veto. Once the window accepts
    // closing, use Playwright's close path to disconnect it before waiting for exit.
    await bounded(this.requestExit(cleanup), 40_000, "Electron shutdown");
    if (this.child.exitCode !== 0) {
      throw new Error(
        `Abnormal Electron exit code=${this.child.exitCode} signal=${this.child.signalCode}`,
      );
    }
  }

  private async requestExit(cleanup: boolean) {
    const outcome = this.quit
      ? await bounded(
          this.quit.evaluate((quit, final) => quit(final), cleanup),
          10_000,
          "Electron window close",
        )
      : undefined;
    if (outcome === "vetoed") throw new Error("Electron quit vetoed: Keep editing");
    this.logs.push(`[lifecycle] window ${outcome ?? "native"}; disconnecting debugger`);
    await bounded(this.application.close(), 30_000, "Electron debugger disconnect and close");
    await this.exit;
    this.logs.push(
      `[lifecycle] ${cleanup ? "cleanup" : "stop"} ${outcome ?? "native"} code=${this.child.exitCode}`,
    );
  }

  // Windows may launch cmd.exe. Use the verified Electron Main identity instead.
  async emergencyExit() {
    if (this.exited) return;
    if (!this.identity) throw new Error("Cannot verify Electron Main ownership");
    const { pid, executable } = this.identity;
    this.logs.push(`[lifecycle] emergency termination requested for Main ${pid}`);
    if (process.platform === "win32") {
      const result = await terminateMain(pid, executable, this.marker);
      if (result.alreadyExited) {
        // Playwright launches Electron through a Windows shell. Main may already
        // be gone while that owned launcher is still waiting on its pipe.
        if (!this.exited) this.child.kill();
        await bounded(this.exit, 5_000, "Electron launcher exit");
        this.logs.push(`[lifecycle] Main ${pid} was already gone; launcher exit observed`);
        return;
      }
      if (result.pid !== pid || !result.heldHandle || result.exitCode !== 137)
        throw new Error("Could not verify emergency Main termination");
    } else if (this.child.pid !== pid || !this.child.kill("SIGKILL")) {
      throw new Error("Could not terminate the owned Electron child");
    }
    await bounded(this.exit, 5_000, "Electron launcher exit");
    this.logs.push(
      `[lifecycle] forced exit code=${this.child.exitCode} signal=${this.child.signalCode}`,
    );
  }
}
