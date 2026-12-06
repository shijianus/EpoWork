import { appendFileSync } from "node:fs";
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
  const result = await new Promise((resolve) => {
    const child = spawn(probe, ["--breakaway", "--", process.execPath, "-e", "process.exit(0)"], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.once("error", (error) => resolve({ error: error.message, stdout, stderr }));
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  log({ type: "breakaway-probe", result });
}

async function main() {
  await runBreakawayProbe();
  if (mode === "single") {
    await new Promise((resolve) => setTimeout(resolve, holdMs));
    process.exitCode = exitCode;
    return;
  }
  if (mode !== "tree") throw new Error(`Unknown fixture mode ${mode}`);
  if (depth <= 0) {
    await new Promise((resolve) => setTimeout(resolve, holdMs));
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
