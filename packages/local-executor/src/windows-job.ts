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

/** Constructed only after native cleanup and helper exit have both been verified. */
export class WindowsJobAbortError extends DOMException {
  constructor() {
    super("Aborted after Windows Job cleanup", "AbortError");
  }
}

export class WindowsJobInterruptedError extends Error {
  constructor(readonly reason: string) {
    super(`Windows Job execution interrupted (${reason})`);
    this.name = "WindowsJobInterruptedError";
  }
}

export interface WindowsJobProtocolIdentity {
  token: string;
  helperPid: number;
  ownerPid: number;
  ancestorPid: number;
  onEvent?: (event: WindowsJobEvent) => void;
}

const PROTOCOL_VERSION = 1;
const COMPLETION_REASONS = new Set([
  "exited",
  "cancel",
  "timeout",
  "cleanup",
  "owner-exit",
  "ancestor-exit",
  "disconnect",
]);
const isUInt32 = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffff_ffff;
const isPid = (value: unknown): value is number => isUInt32(value) && value > 0;

/** Validates the dedicated helper-status stream; target stdout/stderr are not protocol input. */
export class WindowsJobProtocol {
  private readonly prefix: string;
  private state: "start" | "ready" | "complete" | "error" = "start";
  private readyEvent: WindowsJobEvent | undefined;
  private completeEvent: WindowsJobEvent | undefined;
  private nativeError: WindowsJobEvent | undefined;
  private protocolError: Error | undefined;

  constructor(private readonly identity: WindowsJobProtocolIdentity) {
    this.prefix = `\x1eEPOJOB:${identity.token}:`;
  }

  acceptLine(line: string): void {
    if (this.protocolError) throw this.protocolError;
    try {
      if (!line.startsWith(this.prefix))
        throw new Error("Unauthenticated Windows Job status record");
      const value: unknown = JSON.parse(line.slice(this.prefix.length));
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Invalid Windows Job status object");
      const event = value as WindowsJobEvent;
      if (event.protocolVersion !== PROTOCOL_VERSION || typeof event.event !== "string")
        throw new Error("Unsupported Windows Job protocol version or event");

      if (event.event === "error") {
        if (
          this.state === "complete" ||
          typeof event.operation !== "string" ||
          !isUInt32(event.win32Error)
        )
          throw new Error("Invalid Windows Job error event");
        this.state = "error";
        this.nativeError ??= event;
      } else if (this.state === "error" || this.state === "complete") {
        throw new Error("Windows Job status followed a terminal event");
      } else if (event.event === "ready") {
        if (this.state !== "start")
          throw new Error("Duplicate or out-of-order Windows Job ready event");
        this.validateIdentity(event);
        if (
          !isPid(event.pid) ||
          event.jobAssigned !== true ||
          event.limitFlags !== 0x2000 ||
          typeof event.ownerInJob !== "boolean" ||
          typeof event.ancestorInJob !== "boolean"
        )
          throw new Error("Windows Job assignment was not confirmed");
        this.readyEvent = event;
        this.state = "ready";
      } else if (event.event === "inspect") {
        if (this.state !== "ready") throw new Error("Out-of-order Windows Job inspect event");
        this.validateIdentity(event);
        if (
          event.pid !== this.readyEvent?.pid ||
          !isUInt32(event.activeProcesses) ||
          !Array.isArray(event.pids) ||
          !event.pids.every(isPid) ||
          new Set(event.pids).size !== event.pids.length ||
          event.pids.length !== event.activeProcesses
        )
          throw new Error("Invalid or inconsistent Windows Job inspection accounting");
      } else if (event.event === "complete") {
        if (this.state !== "ready") throw new Error("Out-of-order Windows Job complete event");
        this.validateIdentity(event);
        if (
          event.pid !== this.readyEvent?.pid ||
          typeof event.reason !== "string" ||
          !COMPLETION_REASONS.has(event.reason) ||
          !isUInt32(event.exitCode) ||
          (event.reason === "timeout" && event.exitCode !== 124) ||
          (event.reason !== "exited" && event.reason !== "timeout" && event.exitCode !== 130) ||
          event.activeProcesses !== 0 ||
          !isUInt32(event.emptyObservations) ||
          event.emptyObservations < 3 ||
          !Array.isArray(event.pids) ||
          event.pids.length !== 0
        )
          throw new Error("Windows Job cleanup or completion identity was not confirmed");
        this.completeEvent = event;
        this.state = "complete";
      } else {
        throw new Error(`Unknown Windows Job status event: ${event.event}`);
      }
      this.identity.onEvent?.(event);
    } catch (error) {
      this.protocolError = error instanceof Error ? error : new Error(String(error));
      throw this.protocolError;
    }
  }

  finish(helperCode: number | null, helperSignal: NodeJS.Signals | null): WindowsJobEvent {
    if (this.protocolError) throw this.protocolError;
    if (this.nativeError)
      throw new Error(
        `Windows Job containment failed (${String(this.nativeError.operation)}, Win32 ${String(this.nativeError.win32Error)}). Execution was not permitted outside a Job.`,
      );
    if (!this.completeEvent)
      throw new Error("Windows Job cleanup was not confirmed; execution interrupted");
    if (helperSignal || helperCode === null)
      throw new Error("Windows Job helper exited unexpectedly; execution interrupted");
    if (helperCode >>> 0 !== this.completeEvent.exitCode)
      throw new Error("Windows Job completion exit code did not match the helper process");
    return this.completeEvent;
  }

  private validateIdentity(event: WindowsJobEvent): void {
    if (
      event.helperPid !== this.identity.helperPid ||
      event.ownerPid !== this.identity.ownerPid ||
      event.ancestorPid !== this.identity.ancestorPid ||
      !isPid(event.pid)
    )
      throw new Error("Windows Job status process identity mismatch");
  }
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
  const timeoutMs = Math.min(300_000, Math.max(1, options.timeoutMs ?? 60_000));
  const child = spawn(
    helper,
    [
      "--protocol",
      String(PROTOCOL_VERSION),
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
    { cwd, env: options.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe", "pipe"] },
  );
  const statusStream = child.stdio[3]!;
  const protocol = new WindowsJobProtocol({
    token,
    helperPid: child.pid ?? 0,
    ownerPid: process.pid,
    ancestorPid: process.ppid,
    onEvent: (event) => {
      supervisor.onEvent?.(event);
      if (event.event === "ready" && !options.signal?.aborted && !stopPromise && !protocolError)
        child.stdin.write("go\n");
    },
  });
  const maximumOutput = 256 * 1024;
  const maximumStatusLine = 16 * 1024 * 1024;
  let stdout: Buffer = Buffer.alloc(0);
  let stderr: Buffer = Buffer.alloc(0);
  let pendingStatus = "";
  const statusDecoder = new StringDecoder("utf8");
  let protocolError: Error | undefined;
  let aborted = false;
  let timedOut = false;
  let stopPromise: Promise<void> | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const append = (current: Buffer, chunk: Buffer): Buffer =>
    current.length >= maximumOutput
      ? current
      : Buffer.concat([current, chunk.subarray(0, maximumOutput - current.length)]);
  const failProtocol = (error: unknown) => {
    protocolError ??= error instanceof Error ? error : new Error(String(error));
    void stop("cleanup").catch(() => undefined);
  };
  const statusChunk = (chunk: Buffer) => {
    if (protocolError) return;
    pendingStatus += statusDecoder.write(chunk);
    let end: number;
    while ((end = pendingStatus.indexOf("\n")) !== -1) {
      if (end > maximumStatusLine) {
        failProtocol(new Error("Windows Job status record exceeded its size limit"));
        return;
      }
      let record = pendingStatus.slice(0, end);
      pendingStatus = pendingStatus.slice(end + 1);
      if (record.endsWith("\r")) record = record.slice(0, -1);
      try {
        protocol.acceptLine(record);
      } catch (error) {
        failProtocol(error);
        return;
      }
    }
    if (pendingStatus.length > maximumStatusLine) {
      failProtocol(new Error("Windows Job status record exceeded its size limit"));
    }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    stdout = append(stdout, chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = append(stderr, chunk);
  });
  statusStream.on("data", statusChunk);
  statusStream.on("error", failProtocol);
  // A closed control pipe is expected when the root exits just before a cancellation arrives.
  child.stdin.on("error", () => undefined);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        pendingStatus += statusDecoder.end();
        if (pendingStatus.length && !protocolError)
          protocolError = new Error("Truncated Windows Job status record");
        resolve({ code, signal });
      });
    },
  );
  const verifyCleanup = (result: { code: number | null; signal: NodeJS.Signals | null }) => {
    if (protocolError) throw protocolError;
    return protocol.finish(result.code, result.signal);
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
        void closed.then((result) => {
          clearTimeout(stopTimer);
          try {
            verifyCleanup(result);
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
      const completion = verifyCleanup(result);
      if (aborted || options.signal?.aborted) throw new WindowsJobAbortError();
      if (completion.reason === "timeout") {
        if (!timedOut) throw new Error("Windows Job timed out without a local timeout request");
        return {
          stdout: redactString(stdout.toString("utf8")),
          stderr: redactString(
            `${stderr.toString("utf8")}\n[Timed out after ${timeoutMs}ms; process tree terminated by Windows Job]`,
          ).trim(),
          exitCode: 124,
        };
      }
      if (completion.reason !== "exited")
        throw new WindowsJobInterruptedError(String(completion.reason));
      return {
        stdout: redactString(stdout.toString("utf8")),
        stderr: redactString(stderr.toString("utf8")).trim(),
        exitCode: completion.exitCode as number,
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
