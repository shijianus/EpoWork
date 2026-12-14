import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Pin one process by handle before checking the executable, isolated launch marker and creation time.
export async function terminateMain(pid: number, executable: string, marker: string) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !executable || !marker)
    throw new Error("Missing Electron process identity");
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const command = `
$ErrorActionPreference='Stop';
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class EpoMainExit { [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr handle, uint code); }';
$target=Get-Process -Id ${pid} -ErrorAction SilentlyContinue;
if (-not $target) {
  [pscustomobject]@{pid=${pid};heldHandle=$false;exitCode=$null;alreadyExited=$true} | ConvertTo-Json -Compress;
  exit 0;
}
try { $handle=$target.Handle; $entry=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}";
if (-not $entry -or -not [string]::Equals($entry.ExecutablePath,${literal(executable)},[StringComparison]::OrdinalIgnoreCase) -or -not $entry.CommandLine.Contains(${literal(marker)}) -or [Math]::Abs(($target.StartTime.ToUniversalTime()-$entry.CreationDate.ToUniversalTime()).TotalMilliseconds) -ge 1) { throw 'Actual Electron Main identity mismatch; refusing termination' };
if (-not [EpoMainExit]::TerminateProcess($handle,137)) { throw 'Actual Electron Main termination failed' };
if (-not $target.WaitForExit(30000)) { throw 'Actual Electron Main did not exit' };
[pscustomobject]@{pid=${pid};heldHandle=$true;exitCode=$target.ExitCode} | ConvertTo-Json -Compress;
} finally {$target.Dispose()}
`;
  // Let Playwright keep draining Main and observer pipes during shutdown.
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", windowsHide: true, timeout: 40_000 },
  );
  return JSON.parse(stdout) as {
    pid: number;
    heldHandle: boolean;
    exitCode: number | null;
    alreadyExited: boolean;
  };
}
