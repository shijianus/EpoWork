import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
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
const releaseFile = value("--release-file");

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
  if (releaseFile) target.push("--release-file", releaseFile);
  if (role === "nested") target.push("--breakaway-probe");
  return target;
}

function launchHelper(targetArgs, label, executable = process.execPath) {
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
      executable,
      ...targetArgs,
    ],
    {
      cwd: process.cwd(),
      env: process.env,
      windowsHide: true,
      stdio: ["pipe", executable === probe ? "pipe" : "ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  let readyPid;
  let suspendedBreakaway;
  let ownershipProved = false;
  let ownershipTimer;
  let ownershipWatcher;
  if (role === "nested" && label === "nested-inner") {
    const findCreated = () => {
      if (suspendedBreakaway) return;
      try {
        const completeLines = readFileSync(journal, "utf8").split("\n").slice(0, -1);
        const created = completeLines
          .map((line) => JSON.parse(line))
          .find((event) => event.type === "breakaway-created" && event.marker === marker);
        if (!created) return;
        if (
          created.pid !== readyPid ||
          !Number.isInteger(created.childPid) ||
          created.childPid <= 0 ||
          !Number.isInteger(created.probePid) ||
          created.probePid <= 0 ||
          created.event?.targetResumed !== false
        )
          throw new Error("Invalid held breakaway process identity");
        suspendedBreakaway = created;
        child.stdin.write("inspect\n");
      } catch (error) {
        log({ type: "breakaway-membership-error", message: String(error) });
        child.stdin.end("cleanup\n");
      }
    };
    ownershipWatcher = watch(journal, findCreated);
    ownershipWatcher.once("error", (error) => {
      log({ type: "breakaway-membership-error", message: String(error) });
      child.stdin.end("cleanup\n");
    });
    ownershipTimer = setTimeout(() => {
      log({ type: "breakaway-membership-error", message: "Held process ownership was not proved" });
      child.stdin.end("cleanup\n");
    }, 8000);
    findCreated();
  }
  child.stdout?.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (line) => {
    stderr += line;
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
          readyPid = event.pid;
          child.stdin.write("go\n");
        }
        log({ type: "helper-event", label, helperPid: child.pid, event });
        if (event.event === "inspect" && suspendedBreakaway && !ownershipProved) {
          if (
            event.helperPid !== child.pid ||
            event.ownerPid !== process.pid ||
            event.ancestorPid !== process.ppid ||
            event.pid !== readyPid ||
            !Array.isArray(event.pids) ||
            event.activeProcesses !== event.pids.length ||
            !event.pids.includes(readyPid) ||
            !event.pids.includes(suspendedBreakaway.probePid) ||
            !event.pids.includes(suspendedBreakaway.childPid)
          )
            throw new Error("The suspended breakaway target is absent from the EpoWork Job");
          ownershipProved = true;
          clearTimeout(ownershipTimer);
          log({
            type: "breakaway-membership-proof",
            helperPid: child.pid,
            childPid: suspendedBreakaway.childPid,
            probePid: suspendedBreakaway.probePid,
            event,
          });
          writeFileSync(path.join(path.dirname(journal), "release-breakaway-cleanup"), "owned");
        }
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
    clearTimeout(ownershipTimer);
    ownershipWatcher?.close();
    pending += decoder.end();
    if (pending)
      log({
        type: "helper-protocol-error",
        label,
        message: "Truncated status record",
        line: pending,
      });
    log({ type: "helper-close", label, helperPid: child.pid, code, signal });
    if (executable === probe)
      log({ type: "breakaway-probe", label, result: { code, signal, stdout, stderr } });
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
  const inner = launchHelper(fixtureArgs("tree"), "nested-inner");
  inner.once("close", (code, signal) => {
    if (code !== 0 || signal) {
      process.exitCode = code ?? 97;
      return;
    }
    // Keep the Node tree membership scenario, then test explicit refusal with
    // the native probe as the direct target of its own EpoWork Job. Spawning
    // the probe from Node adds a libuv Job that may itself allow breakaway.
    const refusal = launchHelper(
      ["--breakaway", "--", process.execPath, "-e", "process.exit(0)", "--", marker],
      "nested-breakaway",
      probe,
    );
    refusal.once("close", (probeCode, probeSignal) => {
      process.exitCode = probeSignal ? 97 : (probeCode ?? 97);
    });
  });
} else {
  throw new Error(`Unknown host role ${role}`);
}
