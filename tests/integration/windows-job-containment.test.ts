import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildSafeChildEnv,
  ProcessSupervisor,
} from "../../packages/local-executor/src/process-utils.js";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const nativeDirectory = path.join(repositoryRoot, "apps/desktop/dist/native");
const helperPath = path.join(nativeDirectory, "epowork-job.exe");
const testHelperPath = path.join(nativeDirectory, "epowork-job-test.exe");
const probePath = path.join(nativeDirectory, "epowork-job-probe.exe");
const fixturePath = path.join(repositoryRoot, "tests/fixtures/windows-job/worker.mjs");
const hostPath = path.join(repositoryRoot, "tests/fixtures/windows-job/host.mjs");
const reportDirectory = path.join(repositoryRoot, "test-results/windows-job");
const contexts: ScenarioContext[] = [];
let initialized = false;

type JobEvent = { event?: string; [key: string]: unknown };
type FixtureEvent = Record<string, unknown> & { type?: string; pid?: number; phase?: string };
type ProcessProbe = {
  event?: string;
  pid?: number;
  exists?: boolean;
  ppid?: number;
  inJob?: boolean;
  alive?: boolean;
  exitCode?: number | null;
  error?: number;
};
type MarkerProcess = {
  ProcessId: number;
  ParentProcessId?: number;
  Name?: string;
  CommandLine?: string;
};

type ScenarioContext = {
  name: string;
  marker: string;
  startedAt: string;
  workDirectory: string;
  journalPath: string;
  reportPath: string;
  helperEvents: JobEvent[];
  observerEvents: JobEvent[];
  directChildren: ChildProcess[];
  cleanupErrors: string[];
  status: "running" | "passed" | "failed";
  failure?: string;
  finalized: boolean;
};

const isWindows = process.platform === "win32";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function executableEnvironment() {
  return buildSafeChildEnv();
}

function spawnFixtureArgs(
  context: ScenarioContext,
  options: {
    mode?: "single" | "tree";
    role?: string;
    depth?: number;
    holdMs?: number;
    exitCode?: number;
    exitEarly?: boolean;
    detached?: boolean;
    breakaway?: boolean;
    releaseFile?: string;
  } = {},
): string[] {
  const args = [
    fixturePath,
    "--marker",
    context.marker,
    "--journal",
    context.journalPath,
    "--role",
    options.role ?? context.name,
    "--mode",
    options.mode ?? "single",
    "--depth",
    String(options.depth ?? 0),
    "--hold-ms",
    String(options.holdMs ?? 250),
    "--exit-code",
    String(options.exitCode ?? 0),
    "--probe",
    probePath,
  ];
  if (options.exitEarly) args.push("--exit-early");
  if (options.detached) args.push("--detached");
  if (options.breakaway) args.push("--breakaway-probe");
  if (options.releaseFile) args.push("--release-file", options.releaseFile);
  return args;
}

async function createScenario(name: string): Promise<ScenarioContext> {
  await fsp.mkdir(reportDirectory, { recursive: true });
  const marker = `EPOJOB_${name.replace(/[^a-z0-9]/gi, "_")}_${randomUUID().replaceAll("-", "")}`;
  const workDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), `${marker}_`));
  const safeName = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const context: ScenarioContext = {
    name,
    marker,
    startedAt: new Date().toISOString(),
    workDirectory,
    journalPath: path.join(workDirectory, "events.jsonl"),
    reportPath: path.join(reportDirectory, `${safeName}.json`),
    helperEvents: [],
    observerEvents: [],
    directChildren: [],
    cleanupErrors: [],
    status: "running",
    finalized: false,
  };
  contexts.push(context);
  return context;
}

async function readJournal(context: ScenarioContext): Promise<FixtureEvent[]> {
  try {
    const text = await fsp.readFile(context.journalPath, "utf8");
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FixtureEvent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function waitFor(
  context: ScenarioContext,
  condition: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(40);
  }
  throw new Error(
    `Timed out waiting for ${label}; journal=${JSON.stringify(await readJournal(context))}; helperEvents=${JSON.stringify(context.helperEvents)}`,
  );
}

function startSupervisor(
  context: ScenarioContext,
  options: { timeoutMs?: number; signal?: AbortSignal },
  fixture: string[],
): {
  supervisor: ProcessSupervisor;
  done: Promise<{ stdout: string; stderr: string; exitCode: number }>;
} {
  const supervisor = new ProcessSupervisor({
    helperPath,
    onEvent: (event) => context.helperEvents.push(event),
  });
  return {
    supervisor,
    done: supervisor.run(process.execPath, fixture, repositoryRoot, {
      ...options,
      env: executableEnvironment(),
    }),
  };
}

function parseHelperProtocol(status: string, token: string): JobEvent[] {
  const prefix = `\x1eEPOJOB:${token}:`;
  return status
    .split(/\r?\n/)
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)) as JobEvent);
}

function waitForChildClose(child: ChildProcess): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  status: string;
}> {
  let stdout = "";
  let stderr = "";
  let status = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  child.stdio[3]?.on("data", (chunk: Buffer) => (status += chunk.toString("utf8")));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr, status }));
  });
}

function startDirectHelper(
  context: ScenarioContext,
  targetExecutable: string,
  targetArgs: string[],
  opts: {
    testBinary?: boolean;
    failPostCreateAssignment?: boolean;
    failInitialJobListAssignment?: boolean;
    flags?: string[];
    autoGo?: boolean;
  } = {},
): { child: ChildProcess; done: ReturnType<typeof waitForChildClose>; token: string } {
  const token = randomBytes(16).toString("hex");
  const selectedHelper = opts.testBinary ? testHelperPath : helperPath;
  const args = [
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
  ];
  if (opts.failPostCreateAssignment) args.push("--fail-post-create-assignment");
  if (opts.failInitialJobListAssignment) args.push("--fail-initial-job-list-assignment");
  args.push(...(opts.flags ?? []));
  args.push("--", targetExecutable, ...targetArgs);
  const child = spawn(selectedHelper, args, {
    cwd: repositoryRoot,
    env: executableEnvironment(),
    windowsHide: true,
    stdio: ["pipe", "ignore", "pipe", "pipe"],
  });
  child.stdin.on("error", () => undefined);
  context.directChildren.push(child);
  let pending = "";
  child.stdio[3]!.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      const events = parseHelperProtocol(line, token);
      context.helperEvents.push(...events);
      if (opts.autoGo && events.some((event) => event.event === "ready"))
        child.stdin!.write("go\n");
    }
  });
  return { child, done: waitForChildClose(child), token };
}

function startHost(context: ScenarioContext, role: "executor" | "main", depth = 2): ChildProcess {
  const child = spawn(
    process.execPath,
    [
      hostPath,
      "--role",
      role,
      "--marker",
      context.marker,
      "--journal",
      context.journalPath,
      "--helper",
      helperPath,
      "--fixture",
      fixturePath,
      "--probe",
      probePath,
      "--depth",
      String(depth),
      "--hold-ms",
      "30000",
    ],
    { cwd: repositoryRoot, env: executableEnvironment(), windowsHide: true, stdio: "ignore" },
  );
  context.directChildren.push(child);
  return child;
}

function nativeProbe(pid: number, waitMs = 0): ProcessProbe {
  const result = spawnSync(probePath, ["--process", String(pid), "--wait", String(waitMs)], {
    cwd: repositoryRoot,
    windowsHide: true,
    encoding: "utf8",
    timeout: 20_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `Native process probe failed (${result.status}): ${result.stdout}\n${result.stderr}`,
    );
  return JSON.parse(result.stdout.trim()) as ProcessProbe;
}

async function independentObserver(context: ScenarioContext, pid: number) {
  const child = spawn(probePath, ["--process", String(pid), "--watch", "15000"], {
    cwd: repositoryRoot,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.directChildren.push(child);
  const done = waitForChildClose(child);
  let pending = "";
  child.stdout!.on("data", (chunk: string) => {
    pending += chunk;
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      context.observerEvents.push({ ...JSON.parse(line), observerPid: child.pid });
    }
  });
  await waitFor(
    context,
    () => context.observerEvents.some((event) => event.event === "watching" && event.pid === pid),
    `independent held process handle for ${pid}`,
  );
  expect(
    context.observerEvents.find((event) => event.event === "watching" && event.pid === pid),
  ).toMatchObject({
    alive: true,
    inJob: true,
    heldHandle: true,
  });
  return async () => {
    const closed = await done;
    expect(closed.code, closed.stdout + closed.stderr).toBe(0);
    expect(
      context.observerEvents.find((event) => event.event === "observed-exit" && event.pid === pid),
    ).toMatchObject({ alive: false, heldHandle: true });
  };
}

function markerScan(context: ScenarioContext): MarkerProcess[] {
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
  const powershell = path.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const command = `$ErrorActionPreference='Stop'; $m='${context.marker}'; $self=$PID; $rows=@(Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%$m%'" | Where-Object { $_.ProcessId -ne $self }); if ($rows.Count -eq 0) { '[]' } else { $rows | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress }`;
  const result = spawnSync(
    powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    {
      cwd: repositoryRoot,
      windowsHide: true,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`Read-only marker scan failed (${result.status}): ${result.stderr}`);
  const output = result.stdout.trim();
  if (!output || output === "[]") return [];
  const parsed = JSON.parse(output) as MarkerProcess | MarkerProcess[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

function knownOwnedPids(context: ScenarioContext, journal: FixtureEvent[]): number[] {
  const pids = new Set<number>();
  for (const child of context.directChildren) if (child.pid) pids.add(child.pid);
  for (const event of journal) {
    for (const candidate of [event.pid, event.childPid, event.helperPid])
      if (typeof candidate === "number" && Number.isInteger(candidate) && candidate > 0)
        pids.add(candidate);
    const inner = event.event;
    if (inner && typeof inner === "object") {
      const helperPid = (inner as Record<string, unknown>).helperPid;
      if (typeof helperPid === "number" && helperPid > 0) pids.add(helperPid);
      const eventPid = (inner as Record<string, unknown>).pid;
      if (typeof eventPid === "number" && eventPid > 0) pids.add(eventPid);
    }
  }
  for (const event of context.helperEvents)
    for (const key of ["helperPid", "pid"])
      if (typeof event[key] === "number" && (event[key] as number) > 0)
        pids.add(event[key] as number);
  return [...pids];
}

async function cleanupOwned(context: ScenarioContext): Promise<void> {
  let markers: MarkerProcess[];
  try {
    markers = markerScan(context);
  } catch (error) {
    context.cleanupErrors.push(`marker scan before cleanup: ${String(error)}`);
    return;
  }
  const markerPids = new Set(markers.map((row) => Number(row.ProcessId)));
  const pids = knownOwnedPids(context, await readJournal(context)).reverse();
  for (const pid of pids) {
    if (!markerPids.has(pid)) continue;
    const row = markers.find((item) => Number(item.ProcessId) === pid);
    if (!row?.CommandLine?.includes(context.marker)) continue;
    try {
      const state = nativeProbe(pid, 0);
      if (state.exists && state.alive) process.kill(pid, "SIGKILL");
    } catch (error) {
      context.cleanupErrors.push(`kill owned PID ${pid}: ${String(error)}`);
    }
  }
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      const residual = markerScan(context);
      if (residual.length === 0) return;
    } catch (error) {
      context.cleanupErrors.push(`marker scan while cleaning: ${String(error)}`);
      return;
    }
    await sleep(100);
  }
}

async function processSnapshots(context: ScenarioContext, journal: FixtureEvent[]) {
  const pids = knownOwnedPids(context, journal);
  const snapshots: Array<{ pid: number; probe: ProcessProbe | { error: string }; source: string }> =
    [];
  for (const pid of pids) {
    try {
      snapshots.push({ pid, probe: nativeProbe(pid, 0), source: "known-owned-pid" });
    } catch (error) {
      snapshots.push({ pid, probe: { error: String(error) }, source: "known-owned-pid" });
    }
  }
  return snapshots;
}

async function finalizeScenario(context: ScenarioContext): Promise<void> {
  if (context.finalized) return;
  context.finalized = true;
  const beforeCleanupJournal = await readJournal(context);
  const beforeCleanupSnapshots = await processSnapshots(context, beforeCleanupJournal);
  let beforeCleanupResiduals: MarkerProcess[] = [];
  try {
    beforeCleanupResiduals = markerScan(context);
  } catch (error) {
    context.cleanupErrors.push(`pre-emergency marker scan: ${String(error)}`);
  }
  await cleanupOwned(context);
  const journal = await readJournal(context);
  let residuals: MarkerProcess[] = [];
  try {
    residuals = markerScan(context);
  } catch (error) {
    context.cleanupErrors.push(`final marker scan: ${String(error)}`);
  }
  const report = {
    scenario: context.name,
    status: context.status,
    marker: context.marker,
    startedAt: context.startedAt,
    finishedAt: new Date().toISOString(),
    failure: context.failure,
    ownerPid: process.pid,
    ancestorPid: process.ppid,
    helperPath,
    testHelperPath,
    probePath,
    helperEvents: context.helperEvents,
    independentObserverEvents: context.observerEvents,
    beforeEmergencyCleanup: {
      fixtureAndHostEvents: beforeCleanupJournal,
      processSnapshots: beforeCleanupSnapshots,
      residualMarkerProcesses: beforeCleanupResiduals,
    },
    fixtureAndHostEvents: journal,
    processSnapshots: await processSnapshots(context, journal),
    residualMarkerProcesses: residuals,
    cleanupErrors: context.cleanupErrors,
  };
  await fsp.writeFile(context.reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await fsp.rm(context.workDirectory, { recursive: true, force: true });
}

async function scenario(
  name: string,
  run: (context: ScenarioContext) => Promise<void>,
): Promise<void> {
  const context = await createScenario(name);
  try {
    await run(context);
    context.status = "passed";
  } catch (error) {
    context.status = "failed";
    context.failure =
      error instanceof Error
        ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
        : String(error);
    throw error;
  } finally {
    await finalizeScenario(context);
  }
}

async function waitForStartedCount(
  context: ScenarioContext,
  count: number,
): Promise<FixtureEvent[]> {
  await waitFor(
    context,
    async () =>
      (await readJournal(context)).filter(
        (event) => event.type === "process" && event.phase === "start",
      ).length >= count,
    `${count} fixture processes`,
  );
  return readJournal(context);
}

async function assertReady(context: ScenarioContext) {
  await waitFor(
    context,
    () => context.helperEvents.some((event) => event.event === "ready"),
    "native ready event",
  );
  const ready = context.helperEvents.find((event) => event.event === "ready")!;
  expect(ready.jobAssigned).toBe(true);
  expect(ready.limitFlags).toBe(0x2000);
  expect(Number(ready.helperPid)).toBeGreaterThan(0);
  expect(ready.ownerPid).toBe(process.pid);
  expect(ready.ancestorPid).toBe(process.ppid);
  expect(typeof ready.ownerInJob).toBe("boolean");
  expect(typeof ready.ancestorInJob).toBe("boolean");
  return ready;
}

async function assertNoMarkerResiduals(context: ScenarioContext): Promise<void> {
  // Observe containment before the finally block performs emergency cleanup.
  await waitFor(context, () => markerScan(context).length === 0, "no residual marker processes");
  const residuals = markerScan(context);
  expect(
    residuals,
    `processes with unique test marker remain: ${JSON.stringify(residuals)}`,
  ).toEqual([]);
}

async function awaitKnownProcessesGone(
  context: ScenarioContext,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = await readJournal(context);
    const pids = knownOwnedPids(context, events);
    const markers = markerScan(context);
    const aliveOwned = pids.filter((pid) => markers.some((row) => Number(row.ProcessId) === pid));
    if (aliveOwned.length === 0) return;
    await sleep(80);
  }
  throw new Error(
    `owned marker processes survived containment cleanup: ${JSON.stringify(markerScan(context))}`,
  );
}

beforeAll(async () => {
  if (!isWindows) return;
  await fsp.mkdir(reportDirectory, { recursive: true });
  for (const file of [helperPath, testHelperPath, probePath, fixturePath, hostPath])
    expect(fs.existsSync(file), `required Windows Job test input missing: ${file}`).toBe(true);
  initialized = true;
});

afterAll(async () => {
  if (!isWindows || !initialized) return;
  for (const context of contexts) await finalizeScenario(context);
});

describe.skipIf(!isWindows)("real Windows Job containment", () => {
  vi.setConfig({ testTimeout: 60_000 });

  it.sequential("assigns an ordinary Node child and observes real Job membership", async () =>
    scenario("ordinary-child", async (context) => {
      const { done } = startSupervisor(
        context,
        {},
        spawnFixtureArgs(context, { holdMs: 1800, exitCode: 23 }),
      );
      const ready = await assertReady(context);
      const journal = await waitForStartedCount(context, 1);
      const processStart = journal.find(
        (event) => event.type === "process" && event.phase === "start",
      )!;
      const pid = Number(processStart.pid);
      const snapshot = nativeProbe(pid, 0);
      expect(snapshot.exists).toBe(true);
      expect(snapshot.alive).toBe(true);
      expect(snapshot.inJob).toBe(true);
      expect(processStart.ppid).toBe(ready.helperPid);
      const result = await done;
      expect(result.exitCode).toBe(23);
      const exit = (await readJournal(context)).find(
        (event) => event.type === "process" && event.phase === "exit",
      );
      expect(exit?.exitCode).toBe(23);
      const complete = context.helperEvents.find((event) => event.event === "complete");
      expect(complete?.activeProcesses).toBe(0);
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("contains an ordinary parent-child tree", async () =>
    scenario("parent-child", async (context) => {
      const releaseFile = path.join(context.workDirectory, "release-membership");
      const { done } = startSupervisor(
        context,
        {},
        spawnFixtureArgs(context, { mode: "tree", depth: 1, releaseFile }),
      );
      await assertReady(context);
      const journal = await waitForStartedCount(context, 2);
      const starts = journal.filter((event) => event.type === "process" && event.phase === "start");
      const parent = starts.find((event) => event.depth === 1)!;
      const child = starts.find((event) => event.depth === 0)!;
      expect(child.ppid).toBe(parent.pid);
      expect(nativeProbe(Number(parent.pid)).inJob).toBe(true);
      expect(nativeProbe(Number(child.pid)).inJob).toBe(true);
      await fsp.writeFile(releaseFile, "release");
      expect((await done).exitCode).toBe(0);
      expect(
        context.helperEvents.find((event) => event.event === "complete")?.activeProcesses,
      ).toBe(0);
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("contains a multi-level grandchild tree", async () =>
    scenario("grandchild-tree", async (context) => {
      const releaseFile = path.join(context.workDirectory, "release-membership");
      const direct = startDirectHelper(
        context,
        process.execPath,
        spawnFixtureArgs(context, { mode: "tree", depth: 2, releaseFile }),
        { autoGo: true },
      );
      await assertReady(context);
      const journal = await waitForStartedCount(context, 3);
      const starts = journal.filter((event) => event.type === "process" && event.phase === "start");
      expect(starts).toHaveLength(3);
      for (const entry of starts) expect(nativeProbe(Number(entry.pid)).inJob).toBe(true);
      const observers = await Promise.all(
        starts.map((entry) => independentObserver(context, Number(entry.pid))),
      );
      direct.child.stdin!.write("inspect\n");
      await waitFor(
        context,
        () => context.helperEvents.some((event) => event.event === "inspect"),
        "actual multi-level Job membership",
      );
      const inspection = context.helperEvents.find((event) => event.event === "inspect")!;
      expect(inspection.pids).toEqual(expect.arrayContaining(starts.map((entry) => entry.pid)));
      expect(inspection.activeProcesses).toBe((inspection.pids as number[]).length);
      const byPid = new Map(starts.map((entry) => [Number(entry.pid), entry]));
      for (const event of journal.filter(
        (entry) => entry.type === "process" && entry.phase === "spawned",
      ))
        expect(byPid.get(Number(event.childPid))?.ppid).toBe(event.pid);
      await fsp.writeFile(releaseFile, "release");
      expect((await direct.done).code).toBe(0);
      await Promise.all(observers.map((observeExit) => observeExit()));
      expect(context.helperEvents.find((event) => event.event === "complete")).toMatchObject({
        reason: "exited",
        activeProcesses: 0,
        pids: [],
        emptyObservations: 3,
      });
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("keeps descendants contained after the root exits first", async () =>
    scenario("parent-exits-first", async (context) => {
      const { done } = startSupervisor(
        context,
        {},
        spawnFixtureArgs(context, {
          mode: "tree",
          depth: 1,
          holdMs: 900,
          exitCode: 19,
          exitEarly: true,
        }),
      );
      await assertReady(context);
      await waitFor(
        context,
        async () => {
          const events = await readJournal(context);
          const rootEvent = events.find(
            (event) => event.type === "process" && event.phase === "start" && event.depth === 1,
          );
          return (
            !!rootEvent &&
            events.some(
              (event) =>
                event.type === "process" &&
                event.phase === "exit" &&
                event.pid === rootEvent.pid &&
                event.exitCode === 19,
            )
          );
        },
        "early root exit record",
      );
      const journal = await readJournal(context);
      const root = journal.find(
        (event) => event.type === "process" && event.phase === "start" && event.depth === 1,
      )!;
      expect(
        journal.some(
          (event) =>
            event.type === "process" &&
            event.phase === "exit" &&
            event.pid === root.pid &&
            event.exitCode === 19,
        ),
      ).toBe(true);
      const result = await done;
      expect(result.exitCode).toBe(19);
      const complete = context.helperEvents.find((event) => event.event === "complete");
      expect(complete?.activeProcesses).toBe(0);
      const finalJournal = await readJournal(context);
      const child = finalJournal.find(
        (event) => event.type === "process" && event.phase === "start" && event.depth === 0,
      )!;
      const finalState = nativeProbe(Number(child.pid));
      expect(finalState.exists).toBe(false);
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("terminates detached descendants on timeout", async () =>
    scenario("detached-timeout", async (context) => {
      const { done } = startSupervisor(
        context,
        { timeoutMs: 1800 },
        spawnFixtureArgs(context, {
          mode: "tree",
          depth: 2,
          holdMs: 30_000,
          exitCode: 0,
          detached: true,
        }),
      );
      await assertReady(context);
      await waitForStartedCount(context, 3);
      const result = await done;
      expect(result.exitCode).toBe(124);
      expect(result.stderr).toContain("Timed out");
      expect(
        context.helperEvents.find((event) => event.event === "complete")?.activeProcesses,
      ).toBe(0);
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("closes the Job after executor-host crash", async () =>
    scenario("executor-crash", async (context) => {
      const executor = startHost(context, "executor", 2);
      const journal = await waitForStartedCount(context, 3);
      await waitFor(
        context,
        async () =>
          (await readJournal(context)).some(
            (event) =>
              event.type === "helper-event" &&
              (event.event as JobEvent | undefined)?.event === "ready",
          ),
        "executor native ready event",
      );
      const helperReady = (await readJournal(context)).find(
        (event) =>
          event.type === "helper-event" && (event.event as JobEvent | undefined)?.event === "ready",
      )!;
      const helperPid = Number(helperReady.helperPid);
      expect(helperPid).toBeGreaterThan(0);
      if (!executor.pid) throw new Error("Executor host did not receive a PID");
      process.kill(executor.pid, "SIGKILL");
      await awaitKnownProcessesGone(context);
      const final = await readJournal(context);
      const pids = knownOwnedPids(context, final);
      for (const pid of pids) expect(nativeProbe(pid).exists).toBe(false);
      expect(journal.some((event) => event.type === "process" && event.phase === "start")).toBe(
        true,
      );
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("closes the Job when its simulated main ancestor exits", async () =>
    scenario("ancestor-exit", async (context) => {
      const main = startHost(context, "main", 2);
      await waitForStartedCount(context, 3);
      await waitFor(
        context,
        async () =>
          (await readJournal(context)).some(
            (event) =>
              event.type === "helper-event" &&
              (event.event as JobEvent | undefined)?.event === "ready",
          ),
        "main-child helper ready event",
      );
      const journal = await readJournal(context);
      const executor = journal.find(
        (event) => event.type === "host" && event.role === "executor" && event.phase === "start",
      );
      const helperReady = journal.find(
        (event) =>
          event.type === "helper-event" && (event.event as JobEvent | undefined)?.event === "ready",
      )!;
      expect((helperReady.event as JobEvent).ownerPid).toBe(executor?.pid);
      expect((helperReady.event as JobEvent).ancestorPid).toBe(main.pid);
      if (!main.pid) throw new Error("Simulated main host did not receive a PID");
      process.kill(main.pid, "SIGKILL");
      await awaitKnownProcessesGone(context);
      const final = await readJournal(context);
      for (const pid of knownOwnedPids(context, final)) expect(nativeProbe(pid).exists).toBe(false);
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("honors user cancellation and waits for Job cleanup", async () =>
    scenario("user-cancel", async (context) => {
      const controller = new AbortController();
      const { supervisor, done } = startSupervisor(
        context,
        { signal: controller.signal },
        spawnFixtureArgs(context, { mode: "tree", depth: 2, holdMs: 30_000 }),
      );
      await assertReady(context);
      await waitForStartedCount(context, 3);
      controller.abort();
      await expect(done).rejects.toMatchObject({ name: "AbortError" });
      expect(
        context.helperEvents.find((event) => event.event === "complete")?.activeProcesses,
      ).toBe(0);
      await supervisor.cleanup();
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("makes repeated cancel and cleanup idempotent", async () =>
    scenario("repeated-cancel", async (context) => {
      const controller = new AbortController();
      const { supervisor, done } = startSupervisor(
        context,
        { signal: controller.signal },
        spawnFixtureArgs(context, { mode: "tree", depth: 1, holdMs: 30_000 }),
      );
      await assertReady(context);
      await waitForStartedCount(context, 2);
      controller.abort();
      controller.abort();
      await expect(done).rejects.toMatchObject({ name: "AbortError" });
      await Promise.all([supervisor.cleanup(), supervisor.cleanup()]);
      expect(
        context.helperEvents.find((event) => event.event === "complete")?.activeProcesses,
      ).toBe(0);
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("handles cancellation before the native target starts", async () =>
    scenario("immediate-cancel", async (context) => {
      const controller = new AbortController();
      const sentinel = path.join(context.workDirectory, "must-not-start.txt");
      const { supervisor, done } = startSupervisor(context, { signal: controller.signal }, [
        "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(sentinel)},'started')`,
      ]);
      controller.abort();
      await expect(done).rejects.toMatchObject({ name: "AbortError" });
      await supervisor.cleanup();
      expect(fs.existsSync(sentinel)).toBe(false);
      const completion = context.helperEvents.find((event) => event.event === "complete");
      expect(completion).toMatchObject({ reason: "cancel", activeProcesses: 0, pids: [] });
      expect(
        (await readJournal(context)).some(
          (event) => event.type === "process" && event.phase === "start",
        ),
      ).toBe(false);
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential("fails closed when the native helper is missing or incompatible", async () => {
    // run() spawns synchronously: a missing helper throws from statSync and an incompatible
    // executable makes spawn itself throw (Windows loader rejects the image, reported as
    // spawn UNKNOWN). The microtask wrapper turns that synchronous throw into the same
    // rejection as an asynchronous spawn error/close event, so neither form is swallowed.
    await scenario("missing-job-helper", async (context) => {
      const sentinel = path.join(context.workDirectory, "missing-helper-sentinel.txt");
      const supervisor = new ProcessSupervisor({
        helperPath: path.join(context.workDirectory, "missing-epowork-job.exe"),
      });
      await expect(
        Promise.resolve().then(() =>
          supervisor.run(
            process.execPath,
            ["-e", `require('node:fs').writeFileSync(${JSON.stringify(sentinel)},'started')`],
            context.workDirectory,
            { env: executableEnvironment() },
          ),
        ),
      ).rejects.toMatchObject({ code: "ENOENT", syscall: "stat" });
      expect(fs.existsSync(sentinel)).toBe(false);
      // No helper or target was ever created; confirm the failure left nothing behind.
      await assertNoMarkerResiduals(context);
    });
    await scenario("incompatible-job-helper", async (context) => {
      const sentinel = path.join(context.workDirectory, "incompatible-helper-sentinel.txt");
      const incompatible = path.join(context.workDirectory, "incompatible-epowork-job.exe");
      await fsp.writeFile(incompatible, "not a Windows executable", "utf8");
      const supervisor = new ProcessSupervisor({ helperPath: incompatible });
      await expect(
        Promise.resolve().then(() =>
          supervisor.run(
            process.execPath,
            ["-e", `require('node:fs').writeFileSync(${JSON.stringify(sentinel)},'started')`],
            context.workDirectory,
            { env: executableEnvironment() },
          ),
        ),
        // The original spawn error reaches the caller unchanged; it is not replaced or hidden.
      ).rejects.toMatchObject({ syscall: "spawn" });
      expect(fs.existsSync(sentinel)).toBe(false);
      await assertNoMarkerResiduals(context);
    });
  });

  it.sequential("keeps concurrent Tasks isolated when one Job is cancelled", async () => {
    const first = await createScenario("parallel-job-a");
    const second = await createScenario("parallel-job-b");
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    try {
      const firstRun = startSupervisor(
        first,
        { signal: firstAbort.signal },
        spawnFixtureArgs(first, { holdMs: 30_000 }),
      );
      const secondRun = startSupervisor(
        second,
        { signal: secondAbort.signal },
        spawnFixtureArgs(second, { holdMs: 30_000 }),
      );
      await assertReady(first);
      await assertReady(second);
      const [firstProcesses, secondProcesses] = await Promise.all([
        waitForStartedCount(first, 1),
        waitForStartedCount(second, 1),
      ]);
      const firstPid = Number(
        firstProcesses.find((event) => event.type === "process" && event.phase === "start")!.pid,
      );
      const secondPid = Number(
        secondProcesses.find((event) => event.type === "process" && event.phase === "start")!.pid,
      );
      expect(firstPid).not.toBe(secondPid);
      expect(nativeProbe(firstPid).inJob).toBe(true);
      expect(nativeProbe(secondPid).inJob).toBe(true);

      firstAbort.abort();
      await expect(firstRun.done).rejects.toMatchObject({ name: "AbortError" });
      expect(nativeProbe(secondPid).alive).toBe(true);
      expect(nativeProbe(secondPid).inJob).toBe(true);
      secondAbort.abort();
      await expect(secondRun.done).rejects.toMatchObject({ name: "AbortError" });
      await Promise.all([firstRun.supervisor.cleanup(), secondRun.supervisor.cleanup()]);
      for (const context of [first, second]) {
        expect(context.helperEvents.find((event) => event.event === "complete")).toMatchObject({
          reason: "cancel",
          activeProcesses: 0,
          pids: [],
        });
        await assertNoMarkerResiduals(context);
        context.status = "passed";
      }
    } catch (error) {
      for (const context of [first, second]) {
        context.status = "failed";
        context.failure =
          error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
      throw error;
    } finally {
      await finalizeScenario(first);
      await finalizeScenario(second);
    }
  });

  it.sequential("closes the Job handle when the native helper is killed", async () =>
    scenario("helper-killed", async (context) => {
      const controller = new AbortController();
      const { supervisor, done } = startSupervisor(
        context,
        { signal: controller.signal },
        spawnFixtureArgs(context, { mode: "tree", depth: 2, holdMs: 30_000 }),
      );
      const ready = await assertReady(context);
      const journal = await waitForStartedCount(context, 3);
      const observers = await Promise.all(
        journal
          .filter((event) => event.type === "process" && event.phase === "start")
          .map((event) => independentObserver(context, Number(event.pid))),
      );
      const helperPid = Number(ready.helperPid);
      process.kill(helperPid, "SIGKILL");
      controller.abort();
      await expect(done).rejects.toThrow(/cleanup|interrupted|acknowledgement/i);
      await expect(supervisor.cleanup()).rejects.toThrow(/cleanup|interrupted|acknowledgement/i);
      expect(context.helperEvents.some((event) => event.event === "complete")).toBe(false);
      await Promise.all(observers.map((observeExit) => observeExit()));
      await awaitKnownProcessesGone(context);
      await assertNoMarkerResiduals(context);
    }),
  );

  it.sequential(
    "R1-A rejects a real SECOND post-create Job assignment without resuming the root",
    async () =>
      scenario("post-create-assignment-failure", async (context) => {
        const sentinel = path.join(context.workDirectory, "must-not-execute.txt");
        const direct = startDirectHelper(
          context,
          process.execPath,
          [...spawnFixtureArgs(context, { mode: "single", holdMs: 50 }), "--sentinel", sentinel],
          { testBinary: true, failPostCreateAssignment: true },
        );
        const closed = await direct.done;
        expect(closed.code).toBe(125);
        const protocol = parseHelperProtocol(closed.status, direct.token);
        expect(protocol).toContainEqual({
          protocolVersion: 1,
          event: "error",
          operation: "AssignProcessToJobObject(post-create)",
          win32Error: 5,
        });
        expect(
          protocol.some((event) => event.event === "ready" || event.event === "complete"),
        ).toBe(false);
        expect(await readJournal(context)).toEqual([]);
        expect(fs.existsSync(sentinel)).toBe(false);
        await assertNoMarkerResiduals(context);
      }),
  );

  it.sequential(
    "R1-A fails initial JOB_LIST CreateProcessW before any target PID or code exists",
    async () =>
      scenario("initial-job-list-assignment-failure", async (context) => {
        const sentinel = path.join(context.workDirectory, "must-not-execute.txt");
        const direct = startDirectHelper(
          context,
          process.execPath,
          [...spawnFixtureArgs(context, { holdMs: 30_000 }), "--sentinel", sentinel],
          { testBinary: true, failInitialJobListAssignment: true },
        );
        const closed = await direct.done;
        const protocol = parseHelperProtocol(closed.status, direct.token);
        expect(closed.code).toBe(125);
        expect(protocol).toEqual([
          {
            protocolVersion: 1,
            event: "test-initial-create-failed",
            created: false,
            pid: 0,
            threadId: 0,
            processHandle: false,
            threadHandle: false,
            activeProcesses: 0,
            pids: [],
            jobClosed: true,
          },
          {
            protocolVersion: 1,
            event: "error",
            operation: "CreateProcessW(initial-job-list-assignment)",
            win32Error: 5,
          },
        ]);
        expect(await readJournal(context)).toEqual([]);
        expect(fs.existsSync(sentinel)).toBe(false);
        expect(nativeProbe(direct.child.pid!).alive ?? false).toBe(false);
        await assertNoMarkerResiduals(context);
      }),
  );

  it.sequential(
    "R1-A production rejects both assignment injection switches before creation",
    async () => {
      for (const injection of [
        "failInitialJobListAssignment",
        "failPostCreateAssignment",
      ] as const) {
        await scenario(`production-rejects-${injection}`, async (context) => {
          const sentinel = path.join(context.workDirectory, "must-not-execute.txt");
          const direct = startDirectHelper(
            context,
            process.execPath,
            [...spawnFixtureArgs(context), "--sentinel", sentinel],
            { [injection]: true },
          );
          const closed = await direct.done;
          const protocol = parseHelperProtocol(closed.status, direct.token);
          expect(closed.code).toBe(125);
          expect(protocol).toEqual([
            {
              protocolVersion: 1,
              event: "error",
              operation: "Arguments",
              win32Error: 87,
            },
          ]);
          expect(await readJournal(context)).toEqual([]);
          expect(fs.existsSync(sentinel)).toBe(false);
          await assertNoMarkerResiduals(context);
        });
      }
    },
  );

  it.sequential(
    "confirms stable suspended accounting then three empty Job observations",
    async () =>
      scenario("stable-accounting-before-go", async (context) => {
        const sentinel = path.join(context.workDirectory, "must-not-execute.txt");
        const direct = startDirectHelper(context, process.execPath, [
          ...spawnFixtureArgs(context),
          "--sentinel",
          sentinel,
        ]);
        const ready = await assertReady(context);
        for (let index = 1; index <= 5; index++) {
          direct.child.stdin!.write("inspect\n");
          await waitFor(
            context,
            () =>
              context.helperEvents.filter((event) => event.event === "inspect").length === index,
            `stable Job inspection ${index}`,
          );
          expect(
            context.helperEvents.filter((event) => event.event === "inspect").at(-1),
          ).toMatchObject({
            pid: ready.pid,
            activeProcesses: 1,
            pids: [ready.pid],
          });
        }
        expect(fs.existsSync(sentinel)).toBe(false);
        direct.child.stdin!.end("cancel\n");
        expect((await direct.done).code).toBe(130);
        expect(context.helperEvents.find((event) => event.event === "complete")).toMatchObject({
          reason: "cancel",
          activeProcesses: 0,
          pids: [],
          emptyObservations: 3,
        });
        expect(await readJournal(context)).toEqual([]);
        expect(fs.existsSync(sentinel)).toBe(false);
        await assertNoMarkerResiduals(context);
      }),
  );

  for (const [flag, operation] of [
    ["--fail-job-query", "QueryInformationJobObject(accounting)"],
    ["--fail-job-terminate", "TerminateJobObject"],
  ]) {
    it.sequential(`fails closed after real ${operation} failure and closes its Job`, async () =>
      scenario(`fail-closed-${flag.slice(2)}`, async (context) => {
        const direct = startDirectHelper(
          context,
          process.execPath,
          spawnFixtureArgs(context, { mode: "tree", depth: 2, holdMs: 30_000, detached: true }),
          { testBinary: true, flags: [flag], autoGo: true },
        );
        await assertReady(context);
        const journal = await waitForStartedCount(context, 3);
        const observers = await Promise.all(
          journal
            .filter((event) => event.type === "process" && event.phase === "start")
            .map((event) => independentObserver(context, Number(event.pid))),
        );
        direct.child.stdin!.end("cleanup\n");
        expect((await direct.done).code).toBe(125);
        expect(context.helperEvents).toContainEqual({
          protocolVersion: 1,
          event: "error",
          operation,
          win32Error: 5,
        });
        expect(context.helperEvents.some((event) => event.event === "complete")).toBe(false);
        await Promise.all(observers.map((observeExit) => observeExit()));
        await assertNoMarkerResiduals(context);
      }),
    );
  }

  it.sequential("supports nested external Jobs and rejects breakaway", async () =>
    scenario("nested-job-no-breakaway", async (context) => {
      const child = spawn(
        probePath,
        [
          "--launch-in-job",
          "--",
          process.execPath,
          hostPath,
          "--role",
          "nested",
          "--marker",
          context.marker,
          "--journal",
          context.journalPath,
          "--helper",
          helperPath,
          "--fixture",
          fixturePath,
          "--probe",
          probePath,
          "--depth",
          "0",
          "--hold-ms",
          "250",
        ],
        {
          cwd: repositoryRoot,
          env: executableEnvironment(),
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      context.directChildren.push(child);
      const closedPromise = waitForChildClose(child);
      await waitFor(
        context,
        async () =>
          (await readJournal(context)).some(
            (event) =>
              event.type === "helper-event" &&
              event.label === "nested-inner" &&
              (event.event as JobEvent | undefined)?.event === "ready",
          ),
        "inner nested-Job ready event",
      );
      const journal = await waitForStartedCount(context, 1);
      const root = journal.find((event) => event.type === "process" && event.phase === "start")!;
      const innerReadyRecord = journal.find(
        (event) =>
          event.type === "helper-event" &&
          event.label === "nested-inner" &&
          (event.event as JobEvent | undefined)?.event === "ready",
      )!;
      const innerReady = innerReadyRecord.event as JobEvent;
      expect(innerReady.jobAssigned).toBe(true);
      expect(innerReady.ownerInJob).toBe(true);
      expect(innerReady.ancestorInJob).toBe(true);
      expect(nativeProbe(Number(root.pid)).inJob).toBe(true);
      await waitFor(
        context,
        async () => (await readJournal(context)).some((event) => event.type === "breakaway-probe"),
        "breakaway refusal",
      );
      const breakawayEvent = (await readJournal(context)).find(
        (event) => event.type === "breakaway-probe",
      )!;
      const probeResult = breakawayEvent.result as { code: number; stdout: string };
      expect(probeResult.code).toBe(0);
      const refusal = JSON.parse(probeResult.stdout.trim()) as {
        event: string;
        inJob: boolean;
        denied: boolean;
        win32Error: number;
        targetResumed: boolean;
      };
      expect(refusal).toMatchObject({
        event: "breakaway",
        inJob: true,
        denied: true,
        win32Error: 5,
        targetResumed: false,
      });
      const closed = await closedPromise;
      expect(closed.code).toBe(0);
      expect(JSON.parse(closed.stdout.trim())).toMatchObject({
        event: "external-job-owner",
        exitCode: 0,
        activeProcesses: 0,
      });
      const finalJournal = await readJournal(context);
      expect(
        finalJournal.filter((event) =>
          ["breakaway-membership-error", "helper-protocol-error", "helper-error"].includes(
            String(event.type),
          ),
        ),
      ).toEqual([]);
      // A libuv Job may allow an inner breakaway. The held, never-resumed
      // child must still occur in the owning EpoWork Job's actual PID list.
      const created = finalJournal.find((event) => event.type === "breakaway-created")!;
      expect(created).toMatchObject({
        pid: root.pid,
        event: { targetResumed: false, heldHandle: true },
      });
      const proof = finalJournal.find((event) => event.type === "breakaway-membership-proof")!;
      expect(proof).toMatchObject({
        helperPid: innerReady.helperPid,
        childPid: created.childPid,
        probePid: created.probePid,
        event: { event: "inspect", pid: root.pid },
      });
      const accounting = proof.event as JobEvent;
      expect(accounting.pids).toEqual(
        expect.arrayContaining([root.pid, created.probePid, created.childPid]),
      );
      expect(accounting.activeProcesses).toBe((accounting.pids as number[]).length);
      const layer = finalJournal.find((event) => event.type === "breakaway-layer-probe")!;
      const layerResult = layer.result as { code: number; signal: string | null; stdout: string };
      expect(layerResult).toMatchObject({ code: 1, signal: null });
      expect(JSON.parse(layerResult.stdout.trim().split(/\r?\n/).at(-1)!)).toMatchObject({
        event: "breakaway",
        pid: created.childPid,
        denied: false,
        targetResumed: false,
        terminated: true,
      });
      for (const label of ["nested-inner", "nested-breakaway"]) {
        const completed = finalJournal.find(
          (event) =>
            event.type === "helper-event" &&
            event.label === label &&
            (event.event as JobEvent | undefined)?.event === "complete",
        );
        expect(completed?.event).toMatchObject({
          reason: "exited",
          activeProcesses: 0,
          pids: [],
          emptyObservations: 3,
        });
      }
      await assertNoMarkerResiduals(context);
    }),
  );
});
