import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { redactString } from "@ai-workspace/shared";
import type { ProcessResult } from "./process-utils.js";

export interface WindowsJobEvent {
  event: string;
  [key: string]: unknown;
}
export interface WindowsJobOptions {
  helperPath?: string;
  onEvent?: (event: WindowsJobEvent) => void;
}
export interface WindowsJobCommandOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  env: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
}

export function windowsJobHelperPath(): string {
  const directory =
    typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(directory, "../native/epowork-job.exe"),
    path.resolve(directory, "../../../apps/desktop/dist/native/epowork-job.exe"),
  ].map((candidate) => candidate.replace(/\.asar([\\/])/i, ".asar.unpacked$1"));
  const result = candidates.find((candidate) => fs.existsSync(candidate));
  if (!result)
    throw new Error("Windows Job helper is missing. Rebuild or reinstall the application.");
  return result;
}

/** Resolve from absolute PATH entries only; CreateProcess must never search the project directory. */
function executablePath(file: string, env: NodeJS.ProcessEnv): string {
  if (path.isAbsolute(file)) return file;
  if (file.includes("/") || file.includes("\\"))
    throw new Error("Absolute executable path required");
  const searchPath = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1];
  for (const directory of (searchPath ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    for (const name of path.extname(file) ? [file] : [`${file}.exe`]) {
      const candidate = path.join(directory, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  throw new Error(`Executable was not found on the trusted PATH: ${file}`);
}

/** The native helper owns the only Job handle. No unconstrained spawn fallback is permitted. */
export function startWindowsJob(
  file: string,
  args: string[],
  cwd: string,
  options: WindowsJobCommandOptions,
  supervisor: WindowsJobOptions,
): { done: Promise<ProcessResult>; stop: () => Promise<void> } {
  options.signal?.throwIfAborted();
  const helper = supervisor.helperPath ?? windowsJobHelperPath();
  if (!path.isAbsolute(helper) || !fs.statSync(helper).isFile())
    throw new Error("An absolute Windows Job helper executable is required");
  const executable = executablePath(file, options.env);
  const token = randomBytes(16).toString("hex");
  const prefix = `\x1eEPOJOB:${token}:`;
  const timeoutMs = Math.min(300_000, Math.max(1, options.timeoutMs ?? 60_000));
  const child = spawn(
    helper,
    [
      "--owner",
      String(process.pid),
      "--ancestor",
      String(process.ppid),
      "--token",
      token,
      "--verbatim",
      options.windowsVerbatimArguments ? "1" : "0",
      "--",
      executable,
      ...args,
    ],
    { cwd, env: options.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  const maximumOutput = 256 * 1024;
  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  let pending = "";
  const decoder = new StringDecoder("utf8");
  let ready: WindowsJobEvent | undefined;
  let complete: WindowsJobEvent | undefined;
  let nativeError: WindowsJobEvent | undefined;
  let protocolError: Error | undefined;
  let aborted = false;
  let timedOut = false;
  let stopPromise: Promise<void> | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const append = (current: Buffer, chunk: Buffer): Buffer =>
    current.length >= maximumOutput
      ? current
      : Buffer.concat([current, chunk.subarray(0, maximumOutput - current.length)]);
  const line = (value: string) => {
    if (!value.startsWith(prefix)) {
      stderr = append(stderr, Buffer.from(value));
      return;
    }
    try {
      const event = JSON.parse(value.slice(prefix.length)) as WindowsJobEvent;
      if (!event || typeof event.event !== "string") throw new Error("Invalid Job status");
      if (event.event === "ready") ready = event;
      else if (event.event === "complete") complete = event;
      else if (event.event === "error") nativeError = event;
      supervisor.onEvent?.(event);
    } catch {
      protocolError = new Error("Invalid Windows Job helper status");
      child.stdin.end("cleanup\n");
    }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    stdout = append(stdout, chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    pending += decoder.write(chunk);
    let end: number;
    while ((end = pending.indexOf("\n")) !== -1) {
      line(pending.slice(0, end + 1));
      pending = pending.slice(end + 1);
    }
    // Keep memory bounded even for a hostile command that never writes a newline.
    if (pending.length > maximumOutput) {
      const keep = prefix.length;
      stderr = append(stderr, Buffer.from(pending.slice(0, -keep)));
      pending = pending.slice(-keep);
    }
  });
  // A closed control pipe is expected when the root exits just before a cancellation arrives.
  child.stdin.on("error", () => undefined);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        pending += decoder.end();
        if (pending) line(pending);
        resolve({ code, signal });
      });
    },
  );
  const verifyCleanup = () => {
    if (protocolError) throw protocolError;
    if (nativeError)
      throw new Error(
        `Windows Job containment failed (${String(nativeError.operation)}, Win32 ${String(nativeError.win32Error)}). Execution was not permitted outside a Job.`,
      );
    if (!ready || ready.jobAssigned !== true || ready.limitFlags !== 0x2000)
      throw new Error("Windows Job assignment was not confirmed; command result rejected");
    if (!complete || complete.activeProcesses !== 0)
      throw new Error("Windows Job cleanup was not confirmed; execution interrupted");
  };
  const stop = (reason = "cleanup"): Promise<void> => {
    if (!stopPromise) {
      child.stdin.end(`${reason}\n`);
      stopPromise = new Promise<void>((resolve, reject) => {
        stopTimer = setTimeout(() => {
          // Killing the trusted owner closes its non-inherited Job handle. The missing
          // native acknowledgement still fails this operation instead of claiming success.
          child.kill("SIGKILL");
          reject(new Error("Windows Job cleanup acknowledgement timed out"));
        }, 12_000);
        void closed.then(() => {
          clearTimeout(stopTimer);
          try {
            verifyCleanup();
            resolve();
          } catch (error) {
            reject(error);
          }
        }, reject);
      });
    }
    return stopPromise;
  };
  const onAbort = () => {
    aborted = true;
    void stop("cancel").catch(() => undefined);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const timer = setTimeout(() => {
    timedOut = true;
    void stop("timeout").catch(() => undefined);
  }, timeoutMs);
  const done = (async (): Promise<ProcessResult> => {
    try {
      const result = await closed;
      await stopPromise;
      verifyCleanup();
      if (result.signal || result.code === null)
        throw new Error("Windows Job helper exited unexpectedly; execution interrupted");
      if (aborted || options.signal?.aborted)
        throw new DOMException("Aborted after Windows Job cleanup", "AbortError");
      return {
        stdout: redactString(stdout.toString("utf8")),
        stderr: redactString(
          `${stderr.toString("utf8")}${timedOut ? `\n[Timed out after ${timeoutMs}ms; process tree terminated by Windows Job]` : ""}`,
        ).trim(),
        exitCode: timedOut ? 124 : result.code,
      };
    } finally {
      clearTimeout(timer);
      clearTimeout(stopTimer);
      options.signal?.removeEventListener("abort", onAbort);
      child.stdin.destroy();
    }
  })();
  return { done, stop: () => stop() };
}
