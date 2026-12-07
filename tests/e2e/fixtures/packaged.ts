import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { repositoryRoot } from "./desktop";

interface PowerShellResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

// All scripts run outside Electron. No product dialog, timer, IPC handler or child is replaced.
function powershell(script: string, timeout = 20_000): Promise<PowerShellResult> {
  return new Promise((resolve) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Sta",
        "-EncodedCommand",
        Buffer.from(
          `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);\n${script}`,
          "utf16le",
        ).toString("base64"),
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => {
      stderr += error.message;
    });
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function processId(pid: number): number {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid exact process ID: ${pid}`);
  return pid;
}

function parseResult<T>(result: PowerShellResult): T {
  if (result.code !== 0)
    throw new Error(
      `External PowerShell failed (${result.code}): ${result.stderr}\n${result.stdout}`,
    );
  return JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()) as T;
}

export async function clickNativeExecutionButton(
  pid: number,
  projectRoot: string,
  command: string,
  button = "Run with my account permissions",
): Promise<PowerShellResult> {
  if (!["Run with my account permissions", "Cancel"].includes(button))
    throw new Error("Only the real execution authorization buttons may be invoked");
  return powershell(`
Add-Type -AssemblyName UIAutomationClient;
Add-Type -AssemblyName UIAutomationTypes;
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class EpoNativeButton {
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool IsChild(IntPtr parent, IntPtr child);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr hwnd, uint message, UIntPtr wParam, IntPtr lParam);
}
'@;
$applicationPid = ${processId(pid)};
$projectRoot = ${literal(projectRoot)};
$command = ${literal(command)};
$buttonName = ${literal(button)};
$title = 'Authorize project execution';
$root = [System.Windows.Automation.AutomationElement]::RootElement;
$pidCondition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $applicationPid);
$titleCondition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $title);
$condition = [System.Windows.Automation.AndCondition]::new($pidCondition, $titleCondition);
$clock = [Diagnostics.Stopwatch]::StartNew();
while ($clock.ElapsedMilliseconds -lt 15000) {
  $dialogs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition);
  if ($dialogs.Count -gt 1) { throw 'Multiple exact-PID authorization dialogs; refusing to click' }
  if ($dialogs.Count -eq 1) {
    $dialog = $dialogs.Item(0);
    $elements = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition);
    $names = @();
    foreach ($element in $elements) { $names += $element.Current.Name }
    $text = [string]::Join([Environment]::NewLine, $names);
    if (-not $text.Contains($projectRoot) -or -not $text.Contains("Command: $command")) {
      # Window creation may precede its text controls. Never approve a mismatched request.
      Start-Sleep -Milliseconds 100;
      continue;
    }
    $buttonCondition = [System.Windows.Automation.AndCondition]::new(
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $buttonName),
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $applicationPid));
    $buttons = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCondition);
    if ($buttons.Count -gt 1) { throw 'Ambiguous authorization button; refusing to click' }
    if ($buttons.Count -eq 1 -and $buttons.Item(0).Current.IsEnabled) {
      $target = $buttons.Item(0);
      if ($target.Current.ProcessId -ne $applicationPid) { throw 'Authorization button PID mismatch' }
      if ($target.Current.ClassName -ne 'CCPushButton') { throw 'Control is not the observed native push button' }
      $dialogHandle = [IntPtr]::new($dialog.Current.NativeWindowHandle);
      $buttonHandle = [IntPtr]::new($target.Current.NativeWindowHandle);
      [uint32]$actualPid = 0;
      [void][EpoNativeButton]::GetWindowThreadProcessId($buttonHandle, [ref]$actualPid);
      if ($actualPid -ne $applicationPid -or -not [EpoNativeButton]::IsChild($dialogHandle, $buttonHandle)) { throw 'Native HWND ownership mismatch' }
      $evidence = [pscustomobject]@{ pid=$applicationPid; title=$title; button=$buttonName; projectRoot=$projectRoot; command=$command; action='BM_CLICK'; elapsedMs=$clock.ElapsedMilliseconds };
      [Console]::Error.WriteLine('AUTHORIZATION_VALIDATED=' + ($evidence | ConvertTo-Json -Compress));
      if (-not [EpoNativeButton]::PostMessage($buttonHandle, 0xF5, [UIntPtr]::Zero, [IntPtr]::Zero)) { throw 'Native button click could not be posted' }
      ConvertTo-Json -InputObject $evidence -Compress;
      exit 0;
    }
  }
  # Poll actual dialog/button state; there is no fixed delay before approval.
  Start-Sleep -Milliseconds 100;
}
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCondition);
$diagnostic = @();
foreach ($window in $windows) {
  $controls = @();
  foreach ($control in $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
    $controls += [pscustomobject]@{name=$control.Current.Name; className=$control.Current.ClassName; pid=$control.Current.ProcessId; enabled=$control.Current.IsEnabled; type=$control.Current.ControlType.ProgrammaticName};
  }
  $diagnostic += [pscustomobject]@{name=$window.Current.Name; className=$window.Current.ClassName; pid=$window.Current.ProcessId; controls=$controls};
}
throw ('Native dialog timeout; exactPid=' + $applicationPid + '; windows=' + ($diagnostic | ConvertTo-Json -Depth 6 -Compress));
`);
}

export function nativeButtonEvidence(result: PowerShellResult) {
  return parseResult<{
    pid: number;
    title: string;
    button: string;
    projectRoot: string;
    command: string;
    action: string;
  }>(result);
}

export interface ProcessIdentity {
  pid: number;
  ppid: number;
  executablePath: string;
  commandLine: string;
  creationDate: string;
}

export async function inspectAncestry(
  pid: number,
  applicationPid: number,
): Promise<ProcessIdentity[]> {
  return parseResult<ProcessIdentity[]>(
    await powershell(`
$number = ${processId(pid)};
$applicationPid = ${processId(applicationPid)};
$entries = @();
$seen = @{};
while ($number -gt 0 -and $entries.Count -lt 16) {
  if ($seen.ContainsKey($number)) { throw 'Process ancestry loop' }
  $seen[$number] = $true;
  $entry = Get-CimInstance Win32_Process -Filter "ProcessId=$number";
  if (-not $entry) { throw "Fixture ancestor $number exited before identity inspection" }
  $entries += [pscustomobject]@{ pid=[int]$entry.ProcessId; ppid=[int]$entry.ParentProcessId; executablePath=$entry.ExecutablePath; commandLine=$entry.CommandLine; creationDate=$entry.CreationDate.ToUniversalTime().ToString('O') };
  if ($number -eq $applicationPid) { ConvertTo-Json -InputObject $entries -Compress; exit 0 }
  $number = [int]$entry.ParentProcessId;
}
throw 'Fixture process ancestry did not reach the exact application PID';
`),
  );
}

export interface MarkedProcess {
  pid: number;
  ppid: number;
  marker: string;
  scriptPath: string;
  executablePath: string;
}

export async function cleanupMarkedProcess(identity: MarkedProcess): Promise<PowerShellResult> {
  if (!/^epocanvas-packaged-[a-f0-9-]{36}$/.test(identity.marker))
    throw new Error("Refusing cleanup without this suite's UUID marker");
  if (!path.isAbsolute(identity.scriptPath) || !path.isAbsolute(identity.executablePath))
    throw new Error("Refusing cleanup without absolute fixture and executable paths");
  // Hold a handle before querying identity, compare creation times, then terminate that handle.
  // Never enumerate by image name, terminate a PID alone, or kill an unverified process tree.
  return powershell(`
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class EpoPackagedCleanup { [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr handle, uint code); }';
$number = ${processId(identity.pid)};
$marker = ${literal(identity.marker)};
$scriptPath = ${literal(identity.scriptPath)};
$executablePath = ${literal(identity.executablePath)};
$target = Get-Process -Id $number -ErrorAction SilentlyContinue;
if (-not $target) { ConvertTo-Json -InputObject @{pid=$number; action='already-absent'} -Compress; exit 0 }
try {
  $handle = $target.Handle;
  $entry = Get-CimInstance Win32_Process -Filter "ProcessId=$number";
  if ($target.HasExited) { ConvertTo-Json -InputObject @{pid=$number; action='already-exited'; heldHandle=$true} -Compress; exit 0 }
  if (-not $entry -or -not $entry.CommandLine -or
      -not $entry.CommandLine.Contains($marker) -or -not $entry.CommandLine.Contains($scriptPath) -or
      -not [string]::Equals($entry.ExecutablePath, $executablePath, [StringComparison]::OrdinalIgnoreCase) -or
      [Math]::Abs(($target.StartTime.ToUniversalTime() - $entry.CreationDate.ToUniversalTime()).TotalMilliseconds) -ge 1) {
    throw 'Fixture process identity mismatch; refusing termination'
  }
  if (-not $target.HasExited) {
    if (-not [EpoPackagedCleanup]::TerminateProcess($handle, 137)) { throw 'Fixture handle termination failed' }
    if (-not $target.WaitForExit(5000)) { throw 'Fixture process did not exit after emergency cleanup' }
  }
  ConvertTo-Json -InputObject @{pid=$number; action='emergency-fixture-cleanup'; heldHandle=$true; marker=$marker; scriptPath=$scriptPath; executablePath=$executablePath} -Compress;
} finally { $target.Dispose() }
`);
}

export function watchProcess(pid: number) {
  processId(pid);
  const probePath = path.join(repositoryRoot, "apps/desktop/dist/native/epowork-job-probe.exe");
  const records: Array<Record<string, unknown>> = [];
  const child = spawn(probePath, ["--process", String(pid), "--watch", "30000"], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 35_000,
  });
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let diagnostic = "";
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      records.push(record);
      if (record.event === "watching" && record.pid === pid && record.heldHandle === true)
        resolveReady();
    } catch (error) {
      diagnostic += `Invalid observer record: ${String(error)}\n`;
      rejectReady(error instanceof Error ? error : new Error(String(error)));
    }
  });
  child.stderr.on("data", (chunk: Buffer) => (diagnostic += chunk.toString()));
  const result = new Promise<{
    code: number | null;
    records: typeof records;
    diagnostic: string;
  }>((resolve) => {
    child.once("error", (error) => {
      diagnostic += error.message;
      rejectReady(error);
    });
    child.once("close", (code) => {
      lines.close();
      rejectReady(new Error(`Observer closed before holding process ${pid}: ${diagnostic}`));
      resolve({ code, records: [...records], diagnostic });
    });
  });
  return { pid, probePath, records, ready, result };
}
