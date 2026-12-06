import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures/desktop";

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
    fs.mkdirSync(desktop.projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(desktop.projectDir, "package.json"),
      '{"name":"job-exit-fixture","private":true}',
    );
    fs.writeFileSync(
      path.join(desktop.projectDir, "descendant.mjs"),
      `import fs from 'node:fs';
fs.writeFileSync('descendant.json', JSON.stringify({pid:process.pid,ppid:process.ppid}));
setInterval(() => {}, 1000);
`,
    );
    fs.writeFileSync(
      path.join(desktop.projectDir, "parent.mjs"),
      `import fs from 'node:fs'; import {spawn} from 'node:child_process'; import path from 'node:path';
fs.writeFileSync('parent.json', JSON.stringify({pid:process.pid,ppid:process.ppid}));
spawn(process.execPath,[path.resolve('descendant.mjs')],{detached:true,stdio:'ignore'}).unref();
setInterval(() => {}, 1000);
`,
    );
    const fixturePids = new Set<number>();
    const cleanupErrors: unknown[] = [];
    const pids: number[] = [];
    let before: ProcessEvidence[] = [];
    let after: ProcessEvidence[] = [];
    let electronProcess: ReturnType<typeof desktop.app.process> | undefined;
    try {
      await desktop.start();
      electronProcess = desktop.app.process();
      pids.push(electronProcess.pid!);
      const { project } = await desktop.page.evaluate(
        async (rootPath) => window.epocanvas.projects.open({ rootPath }),
        desktop.projectDir,
      );
      await desktop.setNativeBuildDecision(0);
      await desktop.page.evaluate(
        async (id) => window.epocanvas.projects.startBuild(id, "node parent.mjs"),
        project.id,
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
      await desktop.capture(`before-${mode}-exit`);
      if (mode === "graceful") await desktop.stop();
      else {
        const exited = new Promise<void>((resolve) =>
          desktop.app.process().once("exit", () => resolve()),
        );
        expect(desktop.app.process().kill("SIGKILL")).toBe(true);
        await exited;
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
          const { pid } = JSON.parse(fs.readFileSync(file, "utf8")) as { pid: number };
          if (!Number.isSafeInteger(pid) || pid <= 0) {
            discoveryErrors.push(`Invalid fixture PID in ${name}`);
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
          discoveryErrors,
          exitStatus: {
            electron: electronProcess?.exitCode ?? null,
            signal: electronProcess?.signalCode ?? null,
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
            if (alive(pid)) process.kill(pid, "SIGKILL");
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
