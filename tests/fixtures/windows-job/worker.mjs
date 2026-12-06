import { appendFileSync, existsSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const value = (key, fallback = "") => {
  const index = args.indexOf(key);
  return index < 0 ? fallback : (args[index + 1] ?? fallback);
};
const marker = value("--marker");
const journal = value("--journal");
const role = value("--role", "worker");
const mode = value("--mode", "single");
const depth = Number(value("--depth", "0"));
const holdMs = Number(value("--hold-ms", "100"));
const exitCode = Number(value("--exit-code", "0"));
const exitEarly = args.includes("--exit-early");
const detached = args.includes("--detached");
const runBreakaway = args.includes("--breakaway-probe");
const probe = value("--probe");
const helper = value("--helper");
const sentinel = value("--sentinel");
const releaseFile = value("--release-file");
if (sentinel) writeFileSync(sentinel, "executed");

function log(event) {
  appendFileSync(
    journal,
    `${JSON.stringify({ at: new Date().toISOString(), marker, pid: process.pid, ppid: process.ppid, ...event })}\n`,
  );
}

log({ type: "process", phase: "start", role, mode, depth, detached, breakaway: runBreakaway });
process.on("exit", (code) => log({ type: "process", phase: "exit", role, exitCode: code }));
if (typeof process.send === "function")
  process.send({ type: "started", pid: process.pid }, () => process.disconnect());

async function runBreakawayProbe() {
  if (!runBreakaway) return;
  const cleanupRelease = path.join(path.dirname(journal), "release-breakaway-cleanup");
  const result = await new Promise((resolve, reject) => {
    const child = spawn(
      probe,
      ["--breakaway-held", "--", process.execPath, "-e", "process.exit(0)", "--", marker],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let pending = "";
    let created = false;
    const checkRelease = () => {
      if (created && existsSync(cleanupRelease) && !child.stdin.writableEnded) child.stdin.end("x");
    };
    const watcher = watch(path.dirname(cleanupRelease), checkRelease);
    const timer = setTimeout(() => {
      watcher.close();
      child.stdin.end();
      reject(new Error("Breakaway ownership probe did not finish within its safety bound"));
    }, 25000);
    const finish = () => {
      clearTimeout(timer);
      watcher.close();
    };
    watcher.once("error", (error) => {
      finish();
      child.stdin.end();
      reject(error);
    });
    child.stdin.on("error", () => undefined);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        try {
          const event = JSON.parse(line);
          if (event.event === "breakaway-created") {
            if (
              created ||
              !Number.isInteger(event.pid) ||
              event.pid <= 0 ||
              event.targetResumed !== false
            )
              throw new Error("Invalid suspended breakaway target identity");
            created = true;
            log({ type: "breakaway-created", childPid: event.pid, probePid: child.pid, event });
            checkRelease();
          }
        } catch (error) {
          finish();
          child.stdin.end();
          reject(error);
        }
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.once("error", (error) => {
      finish();
      reject(error);
    });
    child.once("close", (code, signal) => {
      finish();
      resolve({ code, signal, stdout, stderr });
    });
  });
  log({ type: "breakaway-layer-probe", result });
  if (result.code !== 1 || result.signal)
    throw new Error(`Breakaway ownership probe failed: ${JSON.stringify(result)}`);
}

async function hold() {
  if (!releaseFile) {
    await new Promise((resolve) => setTimeout(resolve, holdMs));
    return;
  }
  await new Promise((resolve, reject) => {
    const check = () => {
      if (!existsSync(releaseFile)) return;
      clearTimeout(timer);
      watcher.close();
      resolve();
    };
    const watcher = watch(path.dirname(releaseFile), check);
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error("Fixture release barrier timed out"));
    }, 30000);
    watcher.once("error", (error) => {
      clearTimeout(timer);
      watcher.close();
      reject(error);
    });
    check();
  });
}

async function main() {
  await runBreakawayProbe();
  if (mode === "single") {
    await hold();
    process.exitCode = exitCode;
    return;
  }
  if (mode !== "tree") throw new Error(`Unknown fixture mode ${mode}`);
  if (depth <= 0) {
    await hold();
    process.exitCode = exitCode;
    return;
  }
  const childArgs = [
    scriptPath,
    "--marker",
    marker,
    "--journal",
    journal,
    "--role",
    `${role}-depth-${depth - 1}`,
    "--mode",
    "tree",
    "--depth",
    String(depth - 1),
    "--hold-ms",
    String(holdMs),
    "--exit-code",
    String(exitCode),
  ];
  if (detached) childArgs.push("--detached");
  if (probe) childArgs.push("--probe", probe);
  if (helper) childArgs.push("--helper", helper);
  if (releaseFile) childArgs.push("--release-file", releaseFile);
  const child = spawn(process.execPath, childArgs, {
    cwd: process.cwd(),
    env: process.env,
    detached,
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  if (!child.pid) throw new Error("Node fixture child did not receive a PID");
  log({ type: "process", phase: "spawned", childPid: child.pid, detached });
  if (exitEarly) {
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("message", (message) =>
        message?.type === "started" ? resolve() : reject(new Error("Invalid child readiness")),
      );
    });
    process.exit(exitCode);
    return;
  }
  const childCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(signal ? null : code));
  });
  process.exitCode = childCode ?? 1;
}

main().catch((error) => {
  log({
    type: "process",
    phase: "error",
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 97;
});
