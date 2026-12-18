import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bounded, ElectronLifetime, launchMarker } from "./electron-lifetime";
import {
  _electron as electron,
  expect,
  test as base,
  type ElectronApplication,
  type Page,
  type TestInfo,
} from "@playwright/test";

export const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
export const installedArtifact = Boolean(process.env.EPOCANVAS_ACCEPTANCE_EXE);
export const testKey = "sk-offline-fixture-only-9876";

// Never inherit a real provider key, subscription credential, dev server, or Node injection.
export function isolatedEnvironment(root: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|^EPOCANVAS_|^VITE_|^NODE_OPTIONS$|^NODE_PATH$|^ELECTRON_RUN_AS_NODE$|^ELECTRON_NO_SANDBOX$/i.test(
        key,
      )
    ) {
      env[key] = value;
    }
  }
  const appData = path.join(root, "AppData 漫游");
  const localAppData = path.join(root, "AppData 本地");
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  return { ...env, APPDATA: appData, LOCALAPPDATA: localAppData };
}

function sessionRoot(): string {
  const retainedRoot = installedArtifact ? process.env.EPOCANVAS_ACCEPTANCE_DATA_ROOT : undefined;
  if (!retainedRoot) return fs.mkdtempSync(path.join(os.tmpdir(), "epocanvas 验收 isolated "));
  const relative = path.relative(os.tmpdir(), retainedRoot);
  if (!path.isAbsolute(retainedRoot) || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(
      "Retained installer acceptance data must remain beneath the OS temporary directory",
    );
  }
  fs.mkdirSync(retainedRoot, { recursive: true });
  return fs.mkdtempSync(path.join(retainedRoot, "验收 session "));
}

export class DesktopSession {
  app!: ElectronApplication;
  page!: Page;
  readonly root = sessionRoot();
  readonly userData = path.join(this.root, "用户 数据");
  dataDirectory = this.userData;
  readonly projectDir = path.join(this.root, "项目 有空格");
  readonly logs: string[] = [];
  private launchIndex = 0;
  private lifetime?: ElectronLifetime;

  get mainMarker(): string {
    if (!this.lifetime) throw new Error("Electron has not been started");
    return this.lifetime.marker;
  }

  constructor(private readonly info: TestInfo) {
    fs.mkdirSync(this.userData, { recursive: true });
  }

  async start(providerUrl?: string): Promise<void> {
    if (this.lifetime && !this.lifetime.exited)
      throw new Error("Stop the current Electron session before starting another one");
    if (providerUrl && installedArtifact) {
      throw new Error("Offline test-provider injection is forbidden for installed artifacts");
    }
    const env = isolatedEnvironment(this.root);
    env.EPOCANVAS_USER_DATA = this.dataDirectory;
    if (providerUrl) env.EPOCANVAS_TEST_PROVIDER_URL = providerUrl;
    const executablePath = process.env.EPOCANVAS_ACCEPTANCE_EXE;
    if (executablePath && !path.isAbsolute(executablePath)) {
      throw new Error("Installed acceptance requires an absolute executable path");
    }
    const marker = launchMarker();
    this.app = await electron.launch({
      ...(executablePath ? { executablePath } : {}),
      args: [
        ...(!executablePath
          ? [path.join(repositoryRoot, "apps/desktop/dist/electron/main.cjs")]
          : []),
        marker,
        // A recovered profile must open via the same environment-only selection as the user guide.
        ...(this.dataDirectory === this.userData ? [`--user-data-dir=${this.userData}`] : []),
      ],
      chromiumSandbox: true,
      env,
      cwd: this.root,
      // Allow a bounded cold start, including the Windows launcher and both debugger connections.
      timeout: 60_000,
    });
    this.launchIndex += 1;
    this.lifetime = new ElectronLifetime(this.app, marker, this.logs);
    await this.lifetime.initialize(installedArtifact);
    const child = this.app.process();
    child.stdout?.on("data", (data: Buffer) => this.logs.push(`[stdout] ${data.toString()}`));
    child.stderr?.on("data", (data: Buffer) => this.logs.push(`[stderr] ${data.toString()}`));
    this.app.on("console", (message) =>
      this.logs.push(`[main:${message.type()}] ${message.text()}`),
    );
    this.page = await this.app.firstWindow();
    this.page.on("pageerror", (error) => this.logs.push(`[pageerror] ${error.message}`));
    this.page.on("console", (message) =>
      this.logs.push(`[renderer:${message.type()}] ${message.text()}`),
    );
    await this.page.waitForLoadState("domcontentloaded");
    await expect(this.page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
    await expect.poll(() => this.page.evaluate(() => typeof window.epocanvas)).toBe("object");
    const info = await this.page.evaluate(() => window.epocanvas.getInfo());
    expect(path.resolve(info.dbPath)).toBe(path.join(this.dataDirectory, "epocanvas.sqlite"));
    await this.info.attach(`runtime-${this.launchIndex}`, {
      body: JSON.stringify(
        await this.app.evaluate(({ app, BrowserWindow }) => ({
          packaged: app.isPackaged,
          executable: process.execPath,
          argv: process.argv,
          appPath: app.getAppPath(),
          userData: app.getPath("userData"),
          preferences: (
            BrowserWindow.getAllWindows()[0]?.webContents as unknown as {
              getLastWebPreferences(): Record<string, unknown>;
            }
          ).getLastWebPreferences(),
        })),
        null,
        2,
      ),
      contentType: "application/json",
    });
    const actualUserData = await this.app.evaluate(({ app }) => app.getPath("userData"));
    expect(path.resolve(actualUserData)).toBe(this.dataDirectory);
    if (executablePath) {
      expect(await this.app.evaluate(({ app }) => app.isPackaged)).toBe(true);
      expect(path.resolve(await this.app.evaluate(() => process.execPath))).toBe(
        path.resolve(executablePath),
      );
    }
  }

  async stop(): Promise<void> {
    if (this.lifetime) await this.lifetime.stop(false);
  }

  async restart(providerUrl?: string): Promise<void> {
    await this.capture(`before-restart-${this.launchIndex}`);
    await this.stop();
    await this.start(providerUrl);
  }

  async capture(name: string): Promise<void> {
    if (!this.page || this.page.isClosed()) return;
    const output = this.info.outputPath(`${name}.png`);
    await this.page.screenshot({ path: output, fullPage: true, timeout: 10_000 });
    await this.info.attach(name, { path: output, contentType: "image/png" });
  }

  async finish(): Promise<void> {
    const cleanupErrors: unknown[] = [];
    try {
      await this.capture(
        this.info.status === this.info.expectedStatus ? "electron-window" : "failure-window",
      );
    } finally {
      try {
        if (this.lifetime && !this.lifetime.exited) {
          try {
            await this.lifetime.stop(true);
          } catch (error) {
            this.logs.push(
              `[lifecycle] bounded cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            cleanupErrors.push(error);
            try {
              await this.lifetime.emergencyExit();
            } catch (emergencyError) {
              cleanupErrors.push(emergencyError);
              this.logs.push(
                `[lifecycle] emergency cleanup failed: ${emergencyError instanceof Error ? emergencyError.message : String(emergencyError)}`,
              );
            }
          }
        }
      } finally {
        await this.info.attach("electron-diagnostics", {
          body: this.logs.join("\n"),
          contentType: "text/plain",
        });
        if (
          process.env.EPOCANVAS_TEST_RETAIN_DATA === "1" ||
          (installedArtifact && process.env.EPOCANVAS_ACCEPTANCE_DATA_ROOT)
        ) {
          await this.info.attach("retained-data-directory", {
            body: JSON.stringify({
              root: this.root,
              userData: this.userData,
              activeData: this.dataDirectory,
              project: this.projectDir,
            }),
            contentType: "application/json",
          });
        } else {
          await bounded(
            fs.promises.rm(this.root, {
              recursive: true,
              force: true,
              maxRetries: 10,
              retryDelay: 200,
            }),
            15_000,
            "Electron fixture directory removal",
          );
        }
      }
    }
    if (cleanupErrors.length && this.info.status === this.info.expectedStatus)
      throw new AggregateError(cleanupErrors, "Electron fixture cleanup failed");
  }

  async configureKey(key = testKey): Promise<void> {
    await this.page.getByRole("button", { name: "Settings", exact: true }).click();
    await this.page.getByLabel("OpenAI API key", { exact: true }).fill(key);
    await this.page.getByLabel("OpenAI key storage", { exact: true }).selectOption("persistent");
    await this.page
      .getByRole("button", { name: /^(Save|Replace)$/, exact: true })
      .first()
      .click();
    const confirmation = this.page.getByRole("button", { name: "Replace key", exact: true });
    if (await confirmation.count()) await confirmation.click();
    await expect(
      this.page.getByText(`KEY_SAVED · ${key.slice(0, 4)}...${key.slice(-4)}`, { exact: true }),
    ).toBeVisible();
    await expect(this.page.getByLabel("OpenAI API key", { exact: true })).toHaveValue("");
  }

  async setNativeBuildDecision(response: number): Promise<void> {
    if (installedArtifact || (await this.app.evaluate(({ app }) => app.isPackaged))) {
      throw new Error(
        "Native dialog injection is forbidden for packaged acceptance; use the real OS dialog",
      );
    }
    await this.app.evaluate(({ dialog }, result) => {
      dialog.showMessageBox = async () => ({ response: result, checkboxChecked: false });
    }, response);
  }
}

export const test = base.extend<{ desktop: DesktopSession }>({
  desktop: [
    // Playwright inspects the destructured fixture parameter even when no built-in fixture is needed.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, info) => {
      const desktop = new DesktopSession(info);
      try {
        await use(desktop);
      } finally {
        await desktop.finish();
      }
    },
    // A failed assertion must not consume the budget for capture, process exit and safe cleanup.
    { timeout: 120_000 },
  ],
});
export { expect };
