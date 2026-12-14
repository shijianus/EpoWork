import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { test, expect, repositoryRoot } from "./fixtures/desktop";

function independentObserver(pid: number) {
  const records: Array<Record<string, unknown>> = [];
  const child = spawn(
    path.join(repositoryRoot, "apps/desktop/dist/native/epowork-job-probe.exe"),
    ["--process", String(pid), "--watch", "30000"],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      records.push(record);
      if (record.event === "watching" && record.pid === pid && record.heldHandle === true)
        resolveReady();
    } catch (error) {
      rejectReady(error instanceof Error ? error : new Error(String(error)));
    }
  });
  let diagnostic = "";
  child.stderr.on("data", (chunk: Buffer) => (diagnostic += chunk.toString()));
  const result = new Promise<{ code: number | null; records: typeof records; diagnostic: string }>(
    (resolve) => {
      child.once("error", (error) => {
        rejectReady(error);
        resolve({ code: null, records, diagnostic: error.message });
      });
      child.once("close", (code) => {
        rejectReady(new Error(`Observer exited before acquiring process ${pid}: ${diagnostic}`));
        resolve({ code, records, diagnostic });
      });
    },
  );
  return { pid, ready, result };
}

function cleanupMarkedProcess(pid: number, marker: string): void {
  // Keep an OS handle open while checking identity; terminate that handle, never a reused PID.
  const command = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class EpoFixtureCleanup { [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr handle, uint code); }';
$target = Get-Process -Id ${pid} -ErrorAction SilentlyContinue;
if ($target) { try { $handle = $target.Handle; $entry = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($entry -and $entry.CommandLine.Contains('${marker}') -and [Math]::Abs(($target.StartTime.ToUniversalTime() - $entry.CreationDate.ToUniversalTime()).TotalMilliseconds) -lt 1) { if (-not $target.HasExited) { if (-not [EpoFixtureCleanup]::TerminateProcess($handle,137)) { throw 'Fixture handle termination failed' }; if (-not $target.WaitForExit(5000)) { throw 'Fixture remained alive after cleanup' } } } elseif (-not $target.HasExited) { throw 'Fixture identity no longer matches; refusing termination' } } finally { $target.Dispose() } }
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    windowsHide: true,
    timeout: 15_000,
    stdio: "pipe",
  });
}

async function terminateMain(pid: number, executable: string, userData: string) {
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const command = `
$ErrorActionPreference='Stop';
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class EpoMainExit { [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr handle, uint code); }';
$target=Get-Process -Id ${pid} -ErrorAction Stop;
try { $handle=$target.Handle; $entry=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}";
if (-not $entry -or -not [string]::Equals($entry.ExecutablePath,${literal(executable)},[StringComparison]::OrdinalIgnoreCase) -or -not $entry.CommandLine.Contains(${literal(userData)}) -or [Math]::Abs(($target.StartTime.ToUniversalTime()-$entry.CreationDate.ToUniversalTime()).TotalMilliseconds) -ge 1) { throw 'Actual Electron Main identity mismatch; refusing termination' };
if (-not [EpoMainExit]::TerminateProcess($handle,137)) { throw 'Actual Electron Main termination failed' };
if (-not $target.WaitForExit(30000)) { throw 'Actual Electron Main did not exit' };
[pscustomobject]@{pid=${pid};heldHandle=$true;exitCode=$target.ExitCode} | ConvertTo-Json -Compress;
} finally {$target.Dispose()}
`;
  // Keep Playwright's event loop draining during shutdown. The independent observers
  // still enforce their own 30s deadline for Main and each build process.
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", windowsHide: true, timeout: 40_000 },
  );
  return JSON.parse(stdout) as { pid: number; heldHandle: boolean; exitCode: number };
}

interface ProcessEvidence {
  pid: number;
  ppid: number;
  jobMember: boolean | null;
  present: boolean;
}
function snapshot(pids: number[]): ProcessEvidence[] {
  const command = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class EpoJobEvidence { [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle); }';
$result = @(); foreach ($number in @(${pids.join(",")})) { $entry = Get-CimInstance Win32_Process -Filter "ProcessId=$number"; $member = $null; if ($entry) { $handle = [EpoJobEvidence]::OpenProcess(4096,$false,$number); if ($handle -ne [IntPtr]::Zero) { $inside = $false; if ([EpoJobEvidence]::IsProcessInJob($handle,[IntPtr]::Zero,[ref]$inside)) { $member = $inside }; [void][EpoJobEvidence]::CloseHandle($handle) } }; $result += [pscustomobject]@{pid=$number;ppid=$(if ($entry) {$entry.ParentProcessId} else {0});jobMember=$member;present=[bool]$entry} }; ConvertTo-Json -InputObject $result -Compress`;
  return JSON.parse(
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    }),
  ) as ProcessEvidence[];
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

for (const mode of ["graceful", "abrupt"] as const) {
  test(`Windows Job: actual Electron ${mode} exit removes detached build descendants`, async ({
    desktop,
  }, info) => {
    test.skip(process.platform !== "win32", "Requires real Windows Job Objects");
    const marker = `epowork-lifecycle-${randomUUID()}`;
    fs.mkdirSync(desktop.projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(desktop.projectDir, "package.json"),
      '{"name":"job-exit-fixture","private":true}',
    );
    fs.writeFileSync(
      path.join(desktop.projectDir, "descendant.mjs"),
      `import fs from 'node:fs';
fs.writeFileSync('descendant.json', JSON.stringify({pid:process.pid,ppid:process.ppid,marker:${JSON.stringify(marker)}}));
setInterval(() => {}, 1000);
`,
    );
    fs.writeFileSync(
      path.join(desktop.projectDir, "parent.mjs"),
      `import fs from 'node:fs'; import {spawn} from 'node:child_process'; import path from 'node:path';
fs.writeFileSync('parent.json', JSON.stringify({pid:process.pid,ppid:process.ppid,marker:${JSON.stringify(marker)}}));
spawn(process.execPath,[path.resolve('descendant.mjs'),${JSON.stringify(marker)}],{detached:true,stdio:'ignore'}).unref();
setInterval(() => {}, 1000);
`,
    );
    const fixturePids = new Set<number>();
    const observers: Array<ReturnType<typeof independentObserver>> = [];
    let observations: Array<Awaited<ReturnType<typeof independentObserver>["result"]>> = [];
    const cleanupErrors: unknown[] = [];
    const pids: number[] = [];
    let before: ProcessEvidence[] = [];
    let after: ProcessEvidence[] = [];
    let electronProcess: ReturnType<typeof desktop.app.process> | undefined;
    let mainIdentity: { pid: number; executable: string } | undefined;
    let forcedExit: Awaited<ReturnType<typeof terminateMain>> | undefined;
    try {
      await desktop.start();
      electronProcess = desktop.app.process();
      mainIdentity = await desktop.app.evaluate(() => ({
        pid: process.pid,
        executable: process.execPath,
      }));
      pids.push(mainIdentity.pid);
      const { project } = await desktop.page.evaluate(
        async (rootPath) => window.epocanvas.projects.open({ rootPath }),
        desktop.projectDir,
      );
      await desktop.setNativeBuildDecision(0);
      await desktop.page.evaluate(
        async ({ id, command }) => window.epocanvas.projects.startBuild(id, command),
        { id: project.id, command: `node parent.mjs ${marker}` },
      );
      const descendantFile = path.join(desktop.projectDir, "descendant.json");
      await expect.poll(() => fs.existsSync(descendantFile)).toBe(true);
      const parent = JSON.parse(
        fs.readFileSync(path.join(desktop.projectDir, "parent.json"), "utf8"),
      ) as { pid: number; ppid: number };
      fixturePids.add(parent.pid);
      pids.push(parent.pid);
      const descendant = JSON.parse(fs.readFileSync(descendantFile, "utf8")) as {
        pid: number;
        ppid: number;
      };
      fixturePids.add(descendant.pid);
      pids.push(descendant.pid);
      const executorPid = await desktop.app.evaluate(() => {
        const children = (
          process as unknown as {
            _getActiveHandles(): Array<{ pid?: number; spawnargs?: string[] }>;
          }
        )._getActiveHandles();
        const executor = children.find((handle) =>
          handle.spawnargs?.some((arg) => arg.includes("executor-host.cjs")),
        );
        if (!executor?.pid) throw new Error("Missing actual executor process");
        return executor.pid;
      });
      pids.push(executorPid);
      before = snapshot(pids);
      expect(before.find((entry) => entry.pid === parent.pid)?.jobMember).toBe(true);
      expect(before.find((entry) => entry.pid === descendant.pid)?.jobMember).toBe(true);
      expect(descendant.ppid).toBe(parent.pid);
      observers.push(...pids.map(independentObserver));
      await Promise.all(observers.map((observer) => observer.ready));
      await desktop.capture(`before-${mode}-exit`);
      if (mode === "graceful") await desktop.stop();
      else {
        forcedExit = await terminateMain(
          mainIdentity.pid,
          mainIdentity.executable,
          desktop.userData,
        );
        expect(forcedExit).toEqual({ pid: mainIdentity.pid, heldHandle: true, exitCode: 137 });
      }
      observations = await Promise.all(observers.map((observer) => observer.result));
      for (const [index, observation] of observations.entries()) {
        expect(observation.code).toBe(0);
        expect(observation.records).toContainEqual(
          expect.objectContaining({
            event: "observed-exit",
            pid: observers[index]!.pid,
            alive: false,
            heldHandle: true,
            exitCode: expect.any(Number),
          }),
        );
      }
      await expect.poll(() => pids.filter(alive), { timeout: 15_000 }).toEqual([]);
      after = snapshot(pids);
      expect(after.every((entry) => !entry.present)).toBe(true);
    } finally {
      const discoveryErrors: string[] = [];
      for (const name of ["parent.json", "descendant.json"]) {
        const file = path.join(desktop.projectDir, name);
        try {
          if (!fs.existsSync(file)) continue;
          const { pid, marker: recordedMarker } = JSON.parse(fs.readFileSync(file, "utf8")) as {
            pid: number;
            marker: string;
          };
          if (!Number.isSafeInteger(pid) || pid <= 0 || recordedMarker !== marker) {
            discoveryErrors.push(`Invalid fixture identity in ${name}`);
            continue;
          }
          fixturePids.add(pid);
          if (!pids.includes(pid)) pids.push(pid);
        } catch (error) {
          discoveryErrors.push(String(error));
        }
      }
      try {
        const evidence = {
          scenario: `electron-${mode}-exit`,
          platform: process.platform,
          before,
          after,
          observers: observations,
          discoveryErrors,
          exitStatus: {
            mainIdentity,
            forcedExit,
            launcherPid: electronProcess?.pid ?? null,
            launcherExit: electronProcess?.exitCode ?? null,
            launcherSignal: electronProcess?.signalCode ?? null,
          },
          descendants:
            after.length > 0 && after.every((entry) => !entry.present)
              ? "Observed absent before emergency fixture cleanup"
              : "Absence not confirmed before emergency fixture cleanup",
          residualPids: pids.filter(alive),
        };
        const output = info.outputPath("windows-job-processes.json");
        fs.writeFileSync(output, JSON.stringify(evidence, null, 2));
        await info.attach("windows-job-processes", {
          path: output,
          contentType: "application/json",
        });
      } finally {
        // Failure cleanup is limited to the exact fixture PIDs retained by this test.
        for (const pid of fixturePids) {
          try {
            if (alive(pid)) cleanupMarkedProcess(pid, marker);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") cleanupErrors.push(error);
          }
        }
      }
    }
    if (cleanupErrors.length)
      throw new AggregateError(cleanupErrors, "Fixture process cleanup failed");
  });
}
