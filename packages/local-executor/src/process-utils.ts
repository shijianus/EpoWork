import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { redactString } from "@ai-workspace/shared";

const ENV_ALLOWLIST = new Map([
  ["path", "PATH"],
  ["systemroot", "SystemRoot"],
  ["windir", "WINDIR"],
  ["comspec", "COMSPEC"],
  ["pathext", "PATHEXT"],
  ["temp", "TEMP"],
  ["tmp", "TMP"],
  ["tmpdir", "TMPDIR"],
  ["lang", "LANG"],
  ["lc_all", "LC_ALL"],
  ["tz", "TZ"],
  ["number_of_processors", "NUMBER_OF_PROCESSORS"],
  ["processor_architecture", "PROCESSOR_ARCHITECTURE"],
]);
/** Positive allowlist: no provider keys, HOME, NODE_OPTIONS, proxy, npm or Git injection variables. */
export function buildSafeChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    const destination = ENV_ALLOWLIST.get(key.toLowerCase());
    if (destination && value !== undefined) safe[destination] = value;
  }
  if (safe.PATH)
    safe.PATH = safe.PATH.split(path.delimiter)
      .filter((entry) => path.isAbsolute(entry) && entry !== ".")
      .join(path.delimiter);
  return safe;
}
export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
interface OwnedProcess {
  stop: () => Promise<void>;
  done: Promise<ProcessResult>;
}
const MAX_OUTPUT_BYTES = 256 * 1024;

async function killProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
    await new Promise<void>((resolve, reject) => {
      const killer = spawn(
        path.join(systemRoot, "System32", "taskkill.exe"),
        ["/PID", String(child.pid), "/T", "/F"],
        {
          env: buildSafeChildEnv(),
          windowsHide: true,
          stdio: "ignore",
        },
      );
      const timer = setTimeout(() => {
        killer.kill();
        reject(new Error("Process-tree cleanup timed out"));
      }, 10_000);
      killer.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      killer.once("exit", (code) => {
        clearTimeout(timer);
        // 128 is "not found", valid only after the owned process has already exited.
        if (code === 0 || (code === 128 && child.exitCode !== null)) resolve();
        else reject(new Error(`Process-tree cleanup failed (${code})`));
      });
    });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

/** Owns command lifetimes. Abort/timeout completion waits for taskkill and pipe closure. */
export class ProcessSupervisor {
  private readonly owned = new Set<OwnedProcess>();
  private cleanupFailure: unknown;
  async cleanup(): Promise<void> {
    const active = [...this.owned];
    const stopped = await Promise.allSettled(active.map((entry) => entry.stop()));
    await Promise.allSettled(active.map((entry) => entry.done));
    const failure = stopped.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    if (this.cleanupFailure) throw this.cleanupFailure;
  }
  run(
    file: string,
    args: string[],
    cwd: string,
    options: {
      timeoutMs?: number;
      signal?: AbortSignal;
      windowsVerbatimArguments?: boolean;
      env?: NodeJS.ProcessEnv;
    } = {},
  ): Promise<ProcessResult> {
    options.signal?.throwIfAborted();
    const child = spawn(file, args, {
      cwd,
      env: options.env ?? buildSafeChildEnv(),
      windowsHide: true,
      windowsVerbatimArguments: options.windowsVerbatimArguments,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stopPromise: Promise<void> | undefined;
    let timedOut = false;
    let aborted = false;
    let cleanupError: unknown;
    let stdout: Buffer = Buffer.alloc(0);
    let stderr: Buffer = Buffer.alloc(0);
    let closeResolve!: () => void;
    const closed = new Promise<void>((resolve) => {
      closeResolve = resolve;
    });
    const stop = () => {
      if (!stopPromise)
        stopPromise = killProcessTree(child).catch((error: unknown) => {
          cleanupError = error;
          this.cleanupFailure = error;
          child.kill("SIGKILL");
          throw error;
        });
      return stopPromise;
    };
    const onAbort = () => {
      aborted = true;
      void stop().catch(() => undefined);
    };
    const timeoutMs = Math.min(300_000, Math.max(1, options.timeoutMs ?? 60_000));
    const timer = setTimeout(() => {
      timedOut = true;
      void stop().catch(() => undefined);
    }, timeoutMs);
    const capture = (current: Buffer, chunk: Buffer): Buffer =>
      current.length >= MAX_OUTPUT_BYTES
        ? current
        : Buffer.concat([current, chunk.subarray(0, MAX_OUTPUT_BYTES - current.length)]);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = capture(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = capture(stderr, chunk);
    });
    child.once("close", () => {
      closeResolve();
    });
    const owned: OwnedProcess = {
      stop,
      get done() {
        return done;
      },
    };
    const done = (async (): Promise<ProcessResult> => {
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        await closed;
        await stopPromise;
        if (cleanupError) throw cleanupError;
        if (aborted || options.signal?.aborted)
          throw new DOMException("Aborted after process-tree cleanup", "AbortError");
        const output = {
          stdout: redactString(stdout.toString("utf8")),
          stderr: redactString(stderr.toString("utf8")),
          exitCode: code ?? 1,
        };
        return timedOut
          ? {
              ...output,
              exitCode: 124,
              stderr:
                `${output.stderr}\n[Timed out after ${timeoutMs}ms; process tree terminated]`.trim(),
            }
          : output;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.owned.delete(owned);
      }
    })();
    this.owned.add(owned);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    return done;
  }
}
