# Shared guards only. Dot-sourcing this file performs no installation or host changes.
Set-StrictMode -Version Latest

function New-DesktopAcceptanceScenarios {
  @(
    [ordered]@{ name = "fresh-install"; status = "BLOCKED"; reason = "No fresh installation observed."; evidence = @() }
    [ordered]@{ name = "visible-install-wizard"; status = "MANUAL"; reason = "Silent /S execution does not test the visible NSIS wizard."; evidence = @() }
    [ordered]@{ name = "default-install-directory"; status = "MANUAL"; reason = "An explicit isolated /D path does not test the installer default directory."; evidence = @() }
    [ordered]@{ name = "chinese-space-install-path"; status = "BLOCKED"; reason = "No source-bound installation at the Chinese/space path observed."; evidence = @() }
    [ordered]@{ name = "non-admin-install"; status = "BLOCKED"; reason = "Requires a successful install and the actual non-elevated Windows token."; evidence = @() }
    [ordered]@{ name = "real-shortcuts"; status = "MANUAL"; reason = "Requires launching the actual Desktop and Start Menu .lnk files; a configured target is insufficient."; evidence = @() }
    [ordered]@{ name = "default-appdata-localappdata"; status = "MANUAL"; reason = "Isolated APPDATA/LOCALAPPDATA and --user-data-dir overrides do not test default profile locations."; evidence = @() }
    [ordered]@{ name = "dpapi-restart-rotation"; status = "BLOCKED"; reason = "Requires the installed application's restart/decrypt/rotate/delete assertions."; evidence = @() }
    [ordered]@{ name = "sqlite-integrity"; status = "BLOCKED"; reason = "Requires real installed-app SQLite persistence and integrity assertions."; evidence = @() }
    [ordered]@{ name = "packaged-helper"; status = "BLOCKED"; reason = "A file hash alone does not prove that the production helper executed."; evidence = @() }
    [ordered]@{ name = "authorized-build-cancel"; status = "BLOCKED"; reason = "Requires actual native authorization, build, cancellation and observed descendant exits."; evidence = @() }
    [ordered]@{ name = "interrupted-install-recovery"; status = "MANUAL"; reason = "No real installer interruption and subsequent recovery observed."; evidence = @() }
    [ordered]@{ name = "upgrade-migration"; status = "BLOCKED"; reason = "Requires genuine older/newer artifacts and reopening the older application's real data after upgrade."; evidence = @() }
    [ordered]@{ name = "uninstall-retain"; status = "BLOCKED"; reason = "Requires separate uninstall opt-in and actual retained SQLite/vault hashes."; evidence = @() }
    [ordered]@{ name = "reinstall-recovery"; status = "MANUAL"; reason = "No reinstall followed by reopening the retained application data observed."; evidence = @() }
  )
}

function Set-DesktopAcceptanceScenario {
  param([System.Collections.IDictionary]$Evidence, [string]$Name, [ValidateSet("PASS", "FAIL", "BLOCKED", "MANUAL")][string]$Status, [string]$Reason, [object[]]$References = @())
  $cases = @($Evidence.scenarios | Where-Object { $_.name -eq $Name })
  if ($cases.Count -ne 1) { throw "Unknown or duplicate acceptance scenario: $Name" }
  $cases[0].status = $Status
  $cases[0].reason = $Reason
  $cases[0].evidence = @($References)
}

function Get-DesktopAcceptanceSummary {
  param([object[]]$Scenarios)
  $counts = [ordered]@{ PASS = 0; FAIL = 0; BLOCKED = 0; MANUAL = 0 }
  foreach ($case in $Scenarios) {
    if (-not $counts.Contains($case.status)) { throw "Invalid scenario status: $($case.status)" }
    $counts[$case.status]++
  }
  $status = "PASS"
  if ($counts.FAIL -gt 0) { $status = "FAIL" }
  elseif ($counts.BLOCKED -gt 0) { $status = "BLOCKED" }
  elseif ($counts.MANUAL -gt 0) { $status = "MANUAL" }
  [ordered]@{ status = $status; total = $Scenarios.Count; counts = $counts }
}

function Assert-DesktopAcceptancePath {
  param([string]$Path)
  $absolute = [IO.Path]::GetFullPath($Path)
  if ($absolute -notmatch '^[A-Za-z]:\\') { throw "BLOCKED: Acceptance requires a local absolute Windows path." }
  $cursor = $absolute
  while ($cursor) {
    if (Test-Path -LiteralPath $cursor) {
      $entry = Get-Item -LiteralPath $cursor -Force
      if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "BLOCKED: Reparse points are not accepted: $cursor" }
    }
    $parent = Split-Path -Parent $cursor
    if ($parent -eq $cursor) { break }
    $cursor = $parent
  }
  $absolute
}

function Import-DesktopAcceptanceInterop {
  if ("EpoCanvas.Acceptance.NativeMethods" -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace EpoCanvas.Acceptance {
  public static class NativeMethods {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint buffer);
    [DllImport("kernel32.dll")]
    public static extern uint GetACP();
  }
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
  public class CShellLink { }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
  public interface IShellLinkW {
    void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cchMaxPath, IntPtr pfd, uint fFlags);
    void GetIDList(out IntPtr ppidl);
    void SetIDList(IntPtr pidl);
    void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cchMaxName);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cchMaxPath);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
    void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cchMaxPath);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
    void GetHotkey(out short pwHotkey);
    void SetHotkey(short wHotkey);
    void GetShowCmd(out int piShowCmd);
    void SetShowCmd(int iShowCmd);
    void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cchIconPath, out int piIcon);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
    void Resolve(IntPtr hwnd, uint fFlags);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
  }
  public static class ShellLinks {
    // Reads the resolved target through the shell's own Unicode interface.
    public static string ReadTarget(string shortcutPath) {
      var link = (IShellLinkW)new CShellLink();
      ((IPersistFile)link).Load(shortcutPath, 0);
      var buffer = new StringBuilder(32768);
      link.GetPath(buffer, buffer.Capacity, IntPtr.Zero, 0);
      return buffer.ToString();
    }
  }
}
'@
}

function Get-DesktopAcceptanceFileIdentity {
  param([string]$Path)
  if (-not $Path) { throw "BLOCKED: A path is required for identity comparison." }
  # The shell reports a shortcut target in its long spelling while a temporary root can be an
  # 8.3 alias (C:\Users\RUNNER~1), and .NET Core does not expand aliases in GetFullPath. Identity
  # is the canonical long path of an existing file, for comparison only. It is never an operation path.
  $absolute = Assert-DesktopAcceptancePath $Path
  if (-not (Test-Path -LiteralPath $absolute -PathType Leaf)) { throw "BLOCKED: Expected an existing file for identity comparison: $Path" }
  Import-DesktopAcceptanceInterop
  $buffer = [Text.StringBuilder]::new(4096)
  $length = [EpoCanvas.Acceptance.NativeMethods]::GetLongPathName($absolute, $buffer, [uint32]$buffer.Capacity)
  if ($length -le 0 -or $length -ge $buffer.Capacity) { throw "BLOCKED: Could not resolve the canonical path: $Path" }
  $buffer.ToString()
}

function Get-DesktopAcceptanceFile {
  param([string]$Path)
  $absolute = Assert-DesktopAcceptancePath $Path
  $file = Get-Item -LiteralPath $absolute -Force
  if ($file.PSIsContainer) { throw "BLOCKED: Expected a regular artifact file." }
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $stream = [IO.File]::Open($absolute, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
      $bytes = $stream.Length
      $digest = ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace("-", "").ToLowerInvariant()
    } finally { $stream.Dispose() }
  } finally { $sha.Dispose() }
  [ordered]@{ path = $absolute; bytes = $bytes; sha256 = $digest }
}

function Assert-DesktopAcceptanceFile {
  param($Binding)
  $actual = Get-DesktopAcceptanceFile $Binding.path
  if ($actual.bytes -ne $Binding.bytes -or $actual.sha256 -ne $Binding.sha256) { throw "BLOCKED: Registered file bytes or hash changed: $($Binding.path)" }
}

function Get-DesktopAcceptanceHost {
  if ($env:OS -ne "Windows_NT") { throw "BLOCKED: Windows is required." }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  try {
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    $computer = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
    $system = Get-CimInstance -ClassName Win32_ComputerSystemProduct -ErrorAction Stop
    $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
    if (-not $system.UUID) { throw "BLOCKED: Host UUID was not available." }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hostHash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$system.UUID)))).Replace("-", "").ToLowerInvariant() }
    finally { $sha.Dispose() }
    [ordered]@{
      computerName = [Environment]::MachineName
      machineIdentitySha256 = $hostHash
      userName = $identity.Name
      userSid = $identity.User.Value
      isElevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      manufacturer = $computer.Manufacturer
      model = $computer.Model
      virtualMachineDetected = ($computer.Model -match "Virtual Machine|VirtualBox|VMware|KVM|QEMU|HVM domU|Parallels|Bochs|Xen")
      windowsCaption = $os.Caption
      windowsVersion = $os.Version
      buildNumber = $os.BuildNumber
      productType = [int]$os.ProductType
      architecture = $os.OSArchitecture
      appData = [Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData)
      localAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
      powershellVersion = $PSVersionTable.PSVersion.ToString()
    }
  } finally { $identity.Dispose() }
}

function Assert-DesktopAcceptanceHost {
  param($HostIdentity)
  if ($HostIdentity.windowsVersion -notmatch '^10\.') { throw "BLOCKED: Requires a disposable Windows 10/11 or corresponding Windows Server VM; client/server coverage is recorded separately." }
  if (-not $HostIdentity.virtualMachineDetected) { throw "BLOCKED: No virtual-machine identity was detected; daily physical hosts are refused even with opt-in flags." }
}

function Assert-DesktopAcceptanceIdle {
  $active = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop | Where-Object { $_.Name -like "EpoCanvas*" -or $_.Name -eq "epowork-job.exe" })
  if ($active.Count) { throw "BLOCKED: An EpoCanvas/application-helper process is running. No process will be terminated." }
}

function Get-DesktopAcceptanceFootprints {
  param($HostIdentity)
  $registrations = @()
  foreach ($root in @("HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall", "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall", "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall")) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    foreach ($key in Get-ChildItem -LiteralPath $root -ErrorAction Stop) {
      $entry = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction Stop
      $displayName = $entry.PSObject.Properties["DisplayName"]
      if (-not $displayName -or $displayName.Value -notlike "EpoCanvas*") { continue }
      $record = [ordered]@{ key = $key.PSPath; displayName = [string]$displayName.Value; installLocation = ""; uninstallString = ""; displayVersion = "" }
      foreach ($pair in @(@("InstallLocation", "installLocation"), @("UninstallString", "uninstallString"), @("DisplayVersion", "displayVersion"))) {
        $property = $entry.PSObject.Properties[$pair[0]]
        if ($property) { $record[$pair[1]] = [string]$property.Value }
      }
      $registrations += $record
    }
  }
  $shortcuts = @()
  foreach ($folder in @("Desktop", "CommonDesktopDirectory", "Programs", "CommonPrograms")) {
    $special = [Environment]::GetFolderPath([Environment+SpecialFolder]::$folder)
    if ($special -and (Test-Path -LiteralPath $special)) {
      foreach ($file in Get-ChildItem -LiteralPath $special -Filter "*EpoCanvas*" -Depth 2 -Recurse -File -ErrorAction Stop) { $shortcuts += Get-DesktopAcceptanceFile $file.FullName }
    }
  }
  $defaultDirectories = @()
  foreach ($profileRoot in @($HostIdentity.appData, $HostIdentity.localAppData, (Join-Path $HostIdentity.localAppData "Programs"))) {
    if (Test-Path -LiteralPath $profileRoot) {
      $defaultDirectories += @(Get-ChildItem -LiteralPath $profileRoot -Filter "*EpoCanvas*" -Directory -Force -ErrorAction Stop | Select-Object -ExpandProperty FullName)
    }
  }
  [ordered]@{ registrations = @($registrations | Sort-Object key); shortcuts = @($shortcuts | Sort-Object path -Unique); defaultDirectories = @($defaultDirectories | Sort-Object -Unique) }
}

function Assert-DesktopAcceptanceCleanHost {
  param($Footprints)
  if ($Footprints.registrations.Count -or $Footprints.shortcuts.Count -or $Footprints.defaultDirectories.Count) { throw "BLOCKED: Existing EpoCanvas registration, shortcut or default-profile installation/data found. Real user installations must never be modified." }
  Assert-DesktopAcceptanceIdle
}

function Assert-DesktopAcceptanceOwnedFootprints {
  param($Footprints, $Run)
  if ($Footprints.defaultDirectories.Count) { throw "BLOCKED: EpoCanvas data or installation exists outside this isolated run." }
  if ($Footprints.registrations.Count -ne 1) { throw "BLOCKED: Expected exactly one registration created by this isolated installation." }
  $registeredUninstaller = $Footprints.registrations[0].uninstallString
  if ($registeredUninstaller -notmatch '^"([^"]+\.exe)"(?:\s.*)?$') { throw "BLOCKED: Cannot bind the registered uninstaller to this run." }
  $registeredUninstallerIdentity = Assert-DesktopAcceptancePath $Matches[1]
  $runUninstallerIdentity = Assert-DesktopAcceptancePath $Run.uninstaller.path
  if (-not [string]::Equals($registeredUninstallerIdentity, $runUninstallerIdentity, [StringComparison]::OrdinalIgnoreCase)) { throw "BLOCKED: Registration belongs to a different installation." }
  $runInstallIdentity = (Assert-DesktopAcceptancePath $Run.installDirectory).TrimEnd('\')
  if ($Footprints.registrations[0].installLocation) {
    $registeredInstallIdentity = (Assert-DesktopAcceptancePath $Footprints.registrations[0].installLocation).TrimEnd('\')
    if (-not [string]::Equals($registeredInstallIdentity, $runInstallIdentity, [StringComparison]::OrdinalIgnoreCase)) { throw "BLOCKED: Registration install location differs from the isolated directory." }
  }
  $expectedExeIdentity = Get-DesktopAcceptanceFileIdentity ([IO.Path]::Combine($Run.installDirectory, "EpoCanvas AI Workspace.exe"))
  foreach ($file in $Footprints.shortcuts) {
    if ([IO.Path]::GetExtension($file.path) -ne ".lnk") { throw "BLOCKED: Unknown EpoCanvas shortcut footprint." }
    # WScript.Shell returns the target through the system ANSI code page and turns every other character into "?".
    try { $shortcutTarget = [EpoCanvas.Acceptance.ShellLinks]::ReadTarget($file.path) } catch { throw "BLOCKED: Shortcut target could not be read: $($file.path)" }
    $shortcutTargetIdentity = Get-DesktopAcceptanceFileIdentity $shortcutTarget
    if (-not [string]::Equals($shortcutTargetIdentity, $expectedExeIdentity, [StringComparison]::OrdinalIgnoreCase)) { throw "BLOCKED: Shortcut target is outside the isolated installation: '$shortcutTarget' is not '$expectedExeIdentity'." }
  }
}

function Enter-DesktopAcceptanceEnvironment {
  $flags = @("RUN_LIVE_PROVIDER_TESTS", "RUN_LIVE_OPENAI_TESTS", "RUN_LIVE_ANTHROPIC_TESTS", "RUN_LIVE_GEMINI_TESTS")
  $names = @("APPDATA", "LOCALAPPDATA", "COREPACK_ENABLE_NETWORK", "npm_config_offline", "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "EPOCANVAS_ACCEPTANCE_EXE", "EPOCANVAS_ACCEPTANCE_OUTPUT", "EPOCANVAS_ACCEPTANCE_DATA_ROOT", "EPOCANVAS_TEST_PROVIDER_URL") + $flags
  $names += @(Get-ChildItem Env: | Where-Object { $_.Name -match 'KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|^EPOCANVAS_|^VITE_|^NODE_OPTIONS$|^NODE_PATH$|^ELECTRON_|(?:PROVIDER|OPENAI|ANTHROPIC|GEMINI|GOOGLE).*?(?:URL|ENDPOINT)' } | Select-Object -ExpandProperty Name)
  $snapshot = @{}
  foreach ($name in @($names | Sort-Object -Unique)) {
    $snapshot[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
    [Environment]::SetEnvironmentVariable($name, $null, "Process")
  }
  foreach ($name in $flags) { [Environment]::SetEnvironmentVariable($name, "0", "Process") }
  $env:COREPACK_ENABLE_NETWORK = "0"
  $env:npm_config_offline = "true"
  $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1"
  $snapshot
}

function Restore-DesktopAcceptanceEnvironment {
  param([hashtable]$Snapshot)
  foreach ($name in $Snapshot.Keys) { [Environment]::SetEnvironmentVariable($name, $Snapshot[$name], "Process") }
}

function Get-DesktopAcceptanceToolchain {
  param([string]$Repository)
  Push-Location $Repository
  try {
    $nodeCommands = @(Get-Command node -CommandType Application -ErrorAction Stop)
    $pnpmCommands = @(Get-Command pnpm.cmd -CommandType Application -ErrorAction Stop)
    $nodePath = [string]$nodeCommands[0].Source
    $pnpmPath = [string]$pnpmCommands[0].Source
    $nodeVersion = (& $nodePath --version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $nodeVersion) { throw "BLOCKED: Installed Node version probe failed." }
    $pnpmVersion = (& $pnpmPath --version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $pnpmVersion) { throw "BLOCKED: Installed pnpm version probe failed; no download is allowed." }
    [ordered]@{ node = [ordered]@{ path = $nodePath; version = $nodeVersion }; pnpm = [ordered]@{ path = $pnpmPath; version = $pnpmVersion }; powershell = $PSVersionTable.PSVersion.ToString() }
  } finally { Pop-Location }
}

function Assert-DesktopAcceptanceProductVersion {
  param([string]$ProductVersion, [string]$Version)
  if ($Version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') { throw "BLOCKED: A stable major.minor.patch source version is required." }
  # electron-builder stores the Windows ProductVersion as major.minor.patch.build. The three
  # source-bound fields must match exactly; a fourth field may only be a plain build number.
  if ($ProductVersion -cnotmatch ('^' + [regex]::Escape($Version) + '(?:\.(0|[1-9]\d*))?$')) { throw "BLOCKED: Actual packaged EXE product version '$ProductVersion' differs from the source package version '$Version'." }
  $ProductVersion
}

function Get-DesktopAcceptanceArtifact {
  param([string]$Repository, [string]$Installer, [string]$Manifest, [string]$ExpectedSourceSha, [string]$ExpectedInstallerSha256, [switch]$RequireCleanSource)
  if (-not $Installer -or -not $Manifest -or $ExpectedSourceSha -notmatch '^[a-fA-F0-9]{40}$') { throw "BLOCKED: A real installer, artifact manifest and full expected source SHA are required." }
  if ($ExpectedInstallerSha256 -and $ExpectedInstallerSha256 -notmatch '^[a-fA-F0-9]{64}$') { throw "BLOCKED: Expected installer SHA256 is invalid." }
  $installerFile = Get-DesktopAcceptanceFile $Installer
  $manifestFile = Get-DesktopAcceptanceFile $Manifest
  $arguments = @((Join-Path $Repository "scripts/desktop-acceptance.mjs"), "verify", "--manifest", $manifestFile.path, "--expect-source-sha", $ExpectedSourceSha, "--installer", $installerFile.path)
  if ($ExpectedInstallerSha256) { $arguments += @("--expect-installer-sha256", $ExpectedInstallerSha256) }
  if ($RequireCleanSource) { $arguments += "--require-clean" }
  & node @arguments | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "BLOCKED: Current reviewed artifact/source/hash verifier failed. No installer was run." }
  $provenance = Get-Content -LiteralPath $manifestFile.path -Raw | ConvertFrom-Json
  $version = [string](Get-Content -LiteralPath (Join-Path $Repository "apps/desktop/package.json") -Raw | ConvertFrom-Json).version
  if ($version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') { throw "BLOCKED: Only a real stable major.minor.patch source version is accepted; prerelease ordering requires a separate gate." }
  $files = @()
  foreach ($type in @("packaged-main-exe", "packaged-asar", "production-native-job-helper")) {
    $artifact = @($provenance.artifacts | Where-Object { $_.type -eq $type })
    if ($artifact.Count -ne 1) { throw "BLOCKED: Missing unique packaged artifact: $type" }
    $files += [ordered]@{ type = $type; sha256 = $artifact[0].sha256; bytes = $artifact[0].bytes }
  }
  $main = @($provenance.artifacts | Where-Object { $_.type -eq "packaged-main-exe" })[0]
  $peProductVersion = [string][Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $Repository $main.name)).ProductVersion
  $productVersion = Assert-DesktopAcceptanceProductVersion -ProductVersion $peProductVersion -Version $version
  [ordered]@{ installer = $installerFile; manifest = $manifestFile; sourceSha = $ExpectedSourceSha; sourceTreeSha256 = $provenance.source.after.sourceTreeSha256; sourceDirty = $provenance.source.after.dirty; lockfileSha256 = $provenance.source.after.lockfile.sha256; packageJsonSha256 = $provenance.source.after.packageJson.sha256; version = $version; peProductVersion = $productVersion; artifacts = $files; buildToolchain = $provenance.toolchain; verifyExitCode = 0 }
}

function Get-DesktopAcceptanceTemporaryRoots {
  # Keep Node's spelling, including 8.3 aliases, for the fixture's lexical boundary.
  # Assert-DesktopAcceptancePath may expand aliases on .NET Framework; its result
  # is for identity/reparse checks only and must not replace an operation path.
  $nodeRootJson = & node --input-type=module -e "import os from 'node:os'; process.stdout.write(JSON.stringify(os.tmpdir()));"
  if ($LASTEXITCODE -ne 0) { throw "BLOCKED: Current Node could not report its temporary root." }
  $nodeRoot = [string]($nodeRootJson | ConvertFrom-Json)
  if ($nodeRoot -notmatch '^[A-Za-z]:[\\/]') { throw "BLOCKED: Node temporary root must be a local absolute Windows path." }
  Assert-DesktopAcceptancePath $nodeRoot | Out-Null
  $dotNetRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  [ordered]@{ node = $nodeRoot; dotNet = $dotNetRoot; sameLexicalPath = [string]::Equals($nodeRoot.TrimEnd('\'), $dotNetRoot.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase); selectedSource = "node:os.tmpdir()" }
}

function Get-DesktopAcceptanceRunRoot {
  param([ValidateSet("fresh", "upgrade")][string]$Kind, [string]$RunId, [string]$TemporaryRoot)
  if ($RunId -notmatch '^[a-f0-9]{32}$') { throw "BLOCKED: Invalid random run ID." }
  if ($TemporaryRoot -notmatch '^[A-Za-z]:[\\/]') { throw "BLOCKED: Node temporary root must be a local absolute Windows path." }
  # Path.Combine only combines text. Provider Join-Path/GetFullPath/DirectoryInfo
  # must never supply the root passed to Node's path.relative(os.tmpdir(), ...).
  $root = [IO.Path]::Combine($TemporaryRoot, "EpoCanvas $Kind 验收 $RunId")
  Assert-DesktopAcceptancePath $root | Out-Null
  $root
}

function New-DesktopAcceptanceRun {
  param([ValidateSet("fresh", "upgrade")][string]$Kind, $HostIdentity, [string]$TemporaryRoot)
  $runId = [guid]::NewGuid().ToString("N")
  $root = Get-DesktopAcceptanceRunRoot -Kind $Kind -RunId $runId -TemporaryRoot $TemporaryRoot
  if (Test-Path -LiteralPath $root) { throw "BLOCKED: Random run directory already exists." }
  New-Item -ItemType Directory -Path $root -ErrorAction Stop | Out-Null
  $run = [ordered]@{ schemaVersion = 1; kind = "epocanvas-isolated-$Kind-run"; runId = $runId; createdAt = [DateTime]::UtcNow.ToString("o"); host = $HostIdentity; root = $root; installDirectory = [IO.Path]::Combine($root, "独立安装 含空格"); userDataDirectory = [IO.Path]::Combine($root, "独立用户 数据"); installerAppData = [IO.Path]::Combine($root, "安装 AppData 漫游"); installerLocalAppData = [IO.Path]::Combine($root, "安装 AppData 本地") }
  foreach ($path in @($run.userDataDirectory, $run.installerAppData, $run.installerLocalAppData)) { New-Item -ItemType Directory -Path $path -ErrorAction Stop | Out-Null }
  $run
}

function Get-DesktopAcceptanceInstalledFiles {
  param([string]$InstallDirectory, $Artifact)
  $paths = [ordered]@{ "packaged-main-exe" = "EpoCanvas AI Workspace.exe"; "packaged-asar" = "resources/app.asar"; "production-native-job-helper" = "resources/app.asar.unpacked/dist/native/epowork-job.exe" }
  $files = @()
  foreach ($type in $paths.Keys) {
    $actual = Get-DesktopAcceptanceFile (Join-Path $InstallDirectory $paths[$type])
    $expected = @($Artifact.artifacts | Where-Object { $_.type -eq $type })
    if ($expected.Count -ne 1 -or $expected[0].sha256 -ne $actual.sha256 -or $expected[0].bytes -ne $actual.bytes) { throw "Installed file differs from the source-bound artifact: $type" }
    $files += $actual
  }
  $uninstallers = @(Get-ChildItem -LiteralPath $InstallDirectory -File -Filter "Uninstall*.exe" -ErrorAction Stop)
  if ($uninstallers.Count -ne 1) { throw "Expected exactly one isolated uninstaller." }
  [ordered]@{ files = $files; uninstaller = (Get-DesktopAcceptanceFile $uninstallers[0].FullName) }
}

function Get-DesktopAcceptanceDataFiles {
  param([string]$UserDataDirectory)
  $root = Assert-DesktopAcceptancePath $UserDataDirectory
  $files = @()
  foreach ($file in Get-ChildItem -LiteralPath $root -Recurse -File -ErrorAction Stop | Where-Object { $_.Name -in @("epocanvas.sqlite", "vault.json") }) { $files += Get-DesktopAcceptanceFile $file.FullName }
  $files
}

function Get-DesktopAcceptancePlaywrightCases {
  param([object[]]$Suites)
  foreach ($suite in $Suites) {
    $specsProperty = $suite.PSObject.Properties["specs"]
    if ($null -ne $specsProperty) { foreach ($spec in @($specsProperty.Value)) { if ($null -ne $spec) { $spec } } }
    $suitesProperty = $suite.PSObject.Properties["suites"]
    if ($null -ne $suitesProperty) { Get-DesktopAcceptancePlaywrightCases -Suites @($suitesProperty.Value) }
  }
}

function Invoke-DesktopAcceptanceOfflineTests {
  param([string]$Repository, [string]$Executable, [string]$UserDataDirectory, [string]$OutputDirectory, [System.Collections.IDictionary]$Evidence)
  $env:EPOCANVAS_ACCEPTANCE_EXE = $Executable
  $env:EPOCANVAS_ACCEPTANCE_OUTPUT = $OutputDirectory
  $env:EPOCANVAS_ACCEPTANCE_DATA_ROOT = $UserDataDirectory
  $resultPath = Join-Path $OutputDirectory "results.json"
  if (Test-Path -LiteralPath $resultPath) { throw "BLOCKED: Refusing an existing Playwright result file." }
  Push-Location $Repository
  try { & pnpm.cmd exec playwright test --workers=1 --retries=0; $testExit = $LASTEXITCODE }
  finally { Pop-Location }
  $Evidence.playwrightExitCode = $testExit
  if ($testExit -ne 0) { $Evidence.installedExeTests = "FAIL"; throw "Installed artifact Playwright tests failed; inspect retained diagnostics." }
  $reportFile = Get-DesktopAcceptanceFile $resultPath
  $report = Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
  $specs = @(Get-DesktopAcceptancePlaywrightCases -Suites @($report.suites))
  $requirements = @(
    @{ prefix = "CLOSE-R2-D/G1/G2:"; attachments = @("packaged-runtime-read-only", "packaged-sqlite-integrity", "packaged-system-vault"); cases = @("dpapi-restart-rotation", "sqlite-integrity") }
    @{ prefix = "CLOSE-R2-D/G4/G8:"; attachments = @("native-execution-authorization", "packaged-project-persistence"); cases = @() }
    @{ prefix = "CLOSE-R2-D/G7:"; attachments = @("native-execution-authorization", "packaged-running-helper-identity", "packaged-cancellation-process-evidence"); cases = @("packaged-helper") }
  )
  $titles = @()
  foreach ($requirement in $requirements) {
    $matched = @($specs | Where-Object { $_.title.StartsWith($requirement.prefix, [StringComparison]::Ordinal) })
    if ($matched.Count -ne 1 -or @($matched[0].tests).Count -ne 1) { throw "BLOCKED: Required packaged test was absent or ambiguous: $($requirement.prefix)" }
    $testResult = $matched[0].tests[0]
    if (@($testResult.results).Count -ne 1 -or $testResult.expectedStatus -ne "passed" -or $testResult.results[0].status -ne "passed") { throw "BLOCKED: Required packaged test did not pass exactly once: $($requirement.prefix)" }
    $attachmentNames = @($testResult.results[0].attachments | Select-Object -ExpandProperty name)
    foreach ($attachment in $requirement.attachments) { if ($attachmentNames -notcontains $attachment) { throw "BLOCKED: Packaged test evidence attachment is missing: $attachment" } }
    $titles += $matched[0].title
  }
  # Only after all three concrete tests pass do their jointly covered cases pass.
  foreach ($name in @("dpapi-restart-rotation", "sqlite-integrity", "packaged-helper", "authorized-build-cancel")) { Set-DesktopAcceptanceScenario $Evidence $name "PASS" "Observed specific installed-artifact tests and their evidence attachments; real-provider acceptance remains separate." @($reportFile) }
  $Evidence.playwrightReport = $reportFile
  $Evidence.offlineTestTitles = $titles
  $Evidence.installedExeTests = "PASS"
}

function Assert-DesktopAcceptanceVersionStep {
  param($Baseline, $Candidate)
  foreach ($artifact in @($Baseline, $Candidate)) {
    if ($artifact.version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$' -or $artifact.sourceDirty -ne $false) { throw "BLOCKED: Upgrade requires real stable versions and clean source-bound artifacts." }
  }
  try { $increasing = ([version]$Candidate.version -gt [version]$Baseline.version) }
  catch { throw "BLOCKED: Version cannot be compared safely." }
  if (-not $increasing) { throw "BLOCKED: Candidate must have a strictly higher real version. Same-version repackaging is not an upgrade." }
  if ($Baseline.sourceSha -eq $Candidate.sourceSha -or $Baseline.sourceTreeSha256 -eq $Candidate.sourceTreeSha256 -or $Baseline.installer.sha256 -eq $Candidate.installer.sha256) { throw "BLOCKED: Upgrade requires distinct source and installer history, not a relabeled artifact." }
  foreach ($type in @("packaged-main-exe", "packaged-asar")) {
    $old = @($Baseline.artifacts | Where-Object { $_.type -eq $type })
    $new = @($Candidate.artifacts | Where-Object { $_.type -eq $type })
    if ($old.Count -ne 1 -or $new.Count -ne 1 -or $old[0].sha256 -eq $new[0].sha256) { throw "BLOCKED: Upgrade EXE and ASAR must have genuinely distinct verified bytes." }
  }
}

function Write-DesktopUpgradeReceipt {
  param($Run, [switch]$Create)
  $path = [IO.Path]::Combine($Run.root, "upgrade-owner.dpapi")
  Assert-DesktopAcceptancePath $path | Out-Null
  if ($Create -and (Test-Path -LiteralPath $path)) { throw "BLOCKED: Refusing an existing upgrade ownership receipt." }
  if (-not $Create -and -not (Test-Path -LiteralPath $path)) { throw "BLOCKED: Upgrade ownership receipt disappeared." }
  Add-Type -AssemblyName System.Security
  $bytes = [Text.Encoding]::UTF8.GetBytes(($Run | ConvertTo-Json -Depth 40 -Compress))
  $entropy = [Text.Encoding]::UTF8.GetBytes("EpoCanvas CLOSE-R3A isolated upgrade receipt v1")
  $protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [IO.File]::WriteAllBytes($path, $protected)
  Get-DesktopAcceptanceFile $path
}

function Read-DesktopUpgradeReceipt {
  param([string]$Receipt, [string]$RunId, $HostIdentity, [string]$TemporaryRoot)
  try {
    if ($RunId -notmatch '^[a-f0-9]{32}$' -or -not $Receipt) { throw "Receipt and exact random run ID are required." }
    $expectedRoot = Get-DesktopAcceptanceRunRoot -Kind upgrade -RunId $RunId -TemporaryRoot $TemporaryRoot
    $expectedReceipt = [IO.Path]::Combine($expectedRoot, "upgrade-owner.dpapi")
    $receiptIdentity = Assert-DesktopAcceptancePath $Receipt
    $expectedReceiptIdentity = Assert-DesktopAcceptancePath $expectedReceipt
    if (-not [string]::Equals($receiptIdentity, $expectedReceiptIdentity, [StringComparison]::OrdinalIgnoreCase)) { throw "Receipt is not at this run's fixed temporary path." }
    $binding = Get-DesktopAcceptanceFile $Receipt
    if ($binding.bytes -gt 1MB) { throw "Receipt exceeds the bounded size limit." }
    Add-Type -AssemblyName System.Security
    $entropy = [Text.Encoding]::UTF8.GetBytes("EpoCanvas CLOSE-R3A isolated upgrade receipt v1")
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Receipt), $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    $run = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
    if ($run.schemaVersion -ne 1 -or $run.kind -ne "epocanvas-isolated-upgrade-run" -or $run.runId -cne $RunId -or $run.phase -ne "CREATED") { throw "Receipt was not produced by a completed Create in this run, or was already consumed/interrupted." }
    foreach ($pair in @(@("root", $expectedRoot), @("installDirectory", [IO.Path]::Combine($expectedRoot, "独立安装 含空格")), @("userDataDirectory", [IO.Path]::Combine($expectedRoot, "独立用户 数据")), @("installerAppData", [IO.Path]::Combine($expectedRoot, "安装 AppData 漫游")), @("installerLocalAppData", [IO.Path]::Combine($expectedRoot, "安装 AppData 本地")))) {
      $actual = [string]$run.($pair[0])
      $actualIdentity = Assert-DesktopAcceptancePath $actual
      $expectedIdentity = Assert-DesktopAcceptancePath $pair[1]
      if (-not [string]::Equals($actualIdentity, $expectedIdentity, [StringComparison]::OrdinalIgnoreCase)) { throw "Receipt contains a path outside its fixed isolated layout." }
      if (-not [string]::Equals($actual, $pair[1], [StringComparison]::OrdinalIgnoreCase)) { throw "Receipt layout no longer preserves the current Node temporary-root spelling." }
    }
    if ($run.host.userSid -ne $HostIdentity.userSid -or $run.host.machineIdentitySha256 -ne $HostIdentity.machineIdentitySha256 -or $run.host.computerName -ne $HostIdentity.computerName) { throw "Receipt belongs to another host or Windows user." }
    $age = [DateTimeOffset]::UtcNow - [DateTimeOffset]::Parse($run.createdAt)
    if ($age.TotalMinutes -lt 0 -or $age.TotalHours -gt 8) { throw "Receipt is not from the current bounded eight-hour run." }
    if ($run.history.Count -ne 1 -or $run.history[0].stage -ne "CREATE" -or $run.history[0].installerExitCode -ne 0 -or $run.history[0].sourceSha -ne $run.baseline.sourceSha) { throw "Receipt lacks successful, source-bound old-install history." }
    $expectedIdentityRoot = (Assert-DesktopAcceptancePath $expectedRoot).TrimEnd('\')
    $archiveIdentityRoot = (Assert-DesktopAcceptancePath ([IO.Path]::Combine($expectedRoot, "baseline-artifacts"))).TrimEnd('\')
    foreach ($file in @($run.installedFiles) + @($run.uninstaller) + @($run.dataFiles)) {
      if (-not (Assert-DesktopAcceptancePath $file.path).StartsWith($expectedIdentityRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw "Registered installed/data file escapes this run." }
      Assert-DesktopAcceptanceFile $file
    }
    foreach ($pair in @(@($run.baseline.installerArchive, $run.baseline.installer), @($run.baseline.manifestArchive, $run.baseline.manifest))) {
      $archive = $pair[0]
      $original = $pair[1]
      if (-not (Assert-DesktopAcceptancePath $archive.path).StartsWith($archiveIdentityRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw "Archived older artifact escapes this run." }
      if ($archive.sha256 -ne $original.sha256 -or $archive.bytes -ne $original.bytes) { throw "Archived older artifact differs from verified Create history." }
      Assert-DesktopAcceptanceFile $archive
    }
    $run
  } catch { throw "BLOCKED: Invalid isolated upgrade ownership: $($_.Exception.Message)" }
}
