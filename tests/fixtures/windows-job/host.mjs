import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const value = (key, fallback = "") => {
  const index = args.indexOf(key);
  return index < 0 ? fallback : (args[index + 1] ?? fallback);
};
const role = value("--role", "executor");
const marker = value("--marker");
const journal = value("--journal");
const helper = value("--helper");
const fixture = value("--fixture");
const probe = value("--probe");
const depth = value("--depth", "2");
const holdMs = value("--hold-ms", "30000");

function log(event) {
  appendFileSync(
    journal,
    `${JSON.stringify({ at: new Date().toISOString(), marker, pid: process.pid, ppid: process.ppid, ...event })}\n`,
  );
}

function fixtureArgs(mode = "tree") {
  const target = [
    fixture,
    "--marker",
    marker,
    "--journal",
    journal,
    "--role",
    `${role}-root`,
    "--mode",
    mode,
    "--depth",
    depth,
    "--hold-ms",
    holdMs,
    "--exit-code",
    "0",
    "--probe",
    probe,
  ];
  if (role === "nested") target.push("--breakaway-probe");
  return target;
}

function launchHelper(targetArgs, label) {
  const token = randomBytes(16).toString("hex");
  const prefix = `\x1eEPOJOB:${token}:`;
  const child = spawn(
    helper,
    [
      "--protocol",
      "1",
      "--owner",
      String(process.pid),
      "--ancestor",
      String(process.ppid),
      "--token",
      token,
      "--verbatim",
      "0",
      "--",
      process.execPath,
      ...targetArgs,
    ],
    {
      cwd: process.cwd(),
      env: process.env,
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe", "pipe"],
    },
  );
  child.stderr.setEncoding("utf8").on("data", (line) => {
    log({ type: "helper-stderr", label, line });
  });
  let pending = "";
  const decoder = new StringDecoder("utf8");
  const statusStream = child.stdio[3];
  statusStream.on("data", (chunk) => {
    pending += decoder.write(chunk);
    let newline;
    while ((newline = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, "");
      pending = pending.slice(newline + 1);
      if (!line.startsWith(prefix)) {
        log({
          type: "helper-protocol-error",
          label,
          message: "Unauthenticated status record",
          line,
        });
        child.stdin.end("cleanup\n");
        continue;
      }
      try {
        const event = JSON.parse(line.slice(prefix.length));
        if (event.protocolVersion !== 1) throw new Error("Unsupported helper protocol version");
        if (event.event === "ready") {
          if (
            event.helperPid !== child.pid ||
            event.ownerPid !== process.pid ||
            event.ancestorPid !== process.ppid ||
            event.jobAssigned !== true ||
            event.limitFlags !== 0x2000
          )
            throw new Error("Invalid native ready identity or Job assignment");
          child.stdin.write("go\n");
        }
        log({ type: "helper-event", label, helperPid: child.pid, event });
      } catch (error) {
        log({ type: "helper-protocol-error", label, message: String(error), line });
        child.stdin.end("cleanup\n");
      }
    }
  });
  statusStream.on("error", (error) => {
    log({ type: "helper-protocol-error", label, message: String(error) });
    child.stdin.end("cleanup\n");
  });
  child.once("error", (error) => log({ type: "helper-error", label, message: error.message }));
  child.once("close", (code, signal) => {
    pending += decoder.end();
    if (pending)
      log({
        type: "helper-protocol-error",
        label,
        message: "Truncated status record",
        line: pending,
      });
    log({ type: "helper-close", label, helperPid: child.pid, code, signal });
  });
  child.stdin.on("error", () => undefined);
  return child;
}

log({ type: "host", role, phase: "start" });
if (role === "main") {
  const child = spawn(
    process.execPath,
    [scriptPath, "--role", "executor", ...args.slice(args.indexOf("--role") + 2)],
    {
      cwd: process.cwd(),
      env: process.env,
      windowsHide: true,
      stdio: "ignore",
    },
  );
  log({ type: "host", role, phase: "spawned", childPid: child.pid });
  child.once("error", (error) =>
    log({ type: "host", role, phase: "error", message: error.message }),
  );
} else if (role === "executor") {
  launchHelper(fixtureArgs(), role);
} else if (role === "nested") {
  launchHelper(fixtureArgs("tree"), "nested-inner");
} else {
  throw new Error(`Unknown host role ${role}`);
}
