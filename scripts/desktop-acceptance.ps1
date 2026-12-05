[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$Manifest,
  [Parameter(Mandatory = $true)][string]$ExpectedSourceSha,
  [string]$ExpectedInstallerSha256,
  [string]$OutputDirectory = "test-results/installed-acceptance",
  [switch]$AllowInstall,
  [switch]$ConfirmIsolatedWindowsHost,
  [switch]$AllowUninstall,
  [switch]$RequireCleanSource
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$repo = Split-Path -Parent $PSScriptRoot
$output = [IO.Path]::GetFullPath((Join-Path $repo $OutputDirectory))
New-Item -ItemType Directory -Path $output -Force | Out-Null
$evidence = [ordered]@{
  schemaVersion = 1
  kind = "windows-installed-artifact-offline-core"
  timestamp = [DateTime]::UtcNow.ToString("o")
  sourceSha = $ExpectedSourceSha
  platform = [Environment]::OSVersion.VersionString
  architecture = $env:PROCESSOR_ARCHITECTURE
  install = "NOT_RUN"
  installedExeTests = "NOT_RUN"
  uninstall = "NOT_RUN"
  liveProviders = "NOT_RUN"
  offlineModelInjection = "FORBIDDEN_IN_PACKAGED_APP"
  userDataPreserved = $false
}
$evidencePath = Join-Path $output "installed-acceptance.json"
function Save-Evidence { $evidence | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $evidencePath -Encoding utf8 }
Save-Evidence

# Default operation is a preflight only. Both switches are deliberate operator gates.
if (-not $AllowInstall -or -not $ConfirmIsolatedWindowsHost) {
  $evidence.install = "BLOCKED_REQUIRES_AllowInstall_AND_ConfirmIsolatedWindowsHost"
  Save-Evidence
  throw "No installer was run. Use -AllowInstall -ConfirmIsolatedWindowsHost only on a disposable clean Windows host. Per-user NSIS also changes HKCU/shortcuts; a temporary /D alone does not isolate an existing installation."
}
if ($env:OS -ne "Windows_NT") { throw "This acceptance script requires Windows." }
$installerPath = (Resolve-Path -LiteralPath $Installer).Path
$manifestPath = (Resolve-Path -LiteralPath $Manifest).Path
$verifyArguments = @((Join-Path $PSScriptRoot "desktop-acceptance.mjs"), "verify", "--manifest", $manifestPath, "--expect-source-sha", $ExpectedSourceSha, "--installer", $installerPath)
if ($ExpectedInstallerSha256) { $verifyArguments += @("--expect-installer-sha256", $ExpectedInstallerSha256) }
if ($RequireCleanSource) { $verifyArguments += "--require-clean" }
& node @verifyArguments
if ($LASTEXITCODE -ne 0) { throw "Artifact source/hash verification failed." }
$provenance = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$evidence.sourceDirty = $provenance.source.dirty
$evidence.lockfileSha256 = $provenance.source.lockfileSha256
$evidence.installerSha256 = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()

# No existing install may be upgraded, terminated or removed by acceptance.
$uninstallRoots = @(
  "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall",
  "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall",
  "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
)
foreach ($registryRoot in $uninstallRoots) {
  if (Test-Path -LiteralPath $registryRoot) {
    foreach ($key in Get-ChildItem -LiteralPath $registryRoot) {
      $entry = Get-ItemProperty -LiteralPath $key.PSPath
      $displayName = $entry.PSObject.Properties["DisplayName"]
      if ($displayName -and $displayName.Value -like "EpoCanvas*") {
        throw "Existing EpoCanvas uninstall registration found. Refusing installation on this host."
      }
    }
  }
}
foreach ($folder in @("Desktop", "CommonDesktopDirectory", "Programs", "CommonPrograms")) {
  $special = [Environment]::GetFolderPath([Environment+SpecialFolder]::$folder)
  if ($special -and (Test-Path -LiteralPath $special)) {
    if (Get-ChildItem -LiteralPath $special -Filter "*EpoCanvas*" -ErrorAction Stop) {
      throw "Existing EpoCanvas shortcut found. Refusing to modify this host."
    }
  }
}
if (Get-Process -Name "EpoCanvas*" -ErrorAction SilentlyContinue) { throw "Existing EpoCanvas process found; it will not be terminated." }

$runRoot = Join-Path ([IO.Path]::GetTempPath()) ("EpoCanvas 安装 验收 " + [guid]::NewGuid().ToString("N"))
$installDir = Join-Path $runRoot "独立安装 含空格"
$userData = Join-Path $runRoot "独立用户 数据"
New-Item -ItemType Directory -Path $runRoot | Out-Null
New-Item -ItemType Directory -Path $userData | Out-Null
$evidence.installDirectory = $installDir
$evidence.userDataDirectory = $userData
$before = @{}
foreach ($name in @("APPDATA", "LOCALAPPDATA", "EPOCANVAS_ACCEPTANCE_EXE", "EPOCANVAS_ACCEPTANCE_OUTPUT", "EPOCANVAS_ACCEPTANCE_DATA_ROOT", "EPOCANVAS_TEST_PROVIDER_URL")) {
  $before[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$installed = $false
$testFailed = $false
try {
  # Keep the NSIS /D parameter LAST and UNQUOTED as NSIS requires, including spaces.
  $setup = Start-Process -FilePath $installerPath -ArgumentList @("/S", "/D=$installDir") -PassThru -Wait
  $evidence.installerExitCode = $setup.ExitCode
  if ($setup.ExitCode -ne 0) { throw "NSIS returned exit code $($setup.ExitCode)." }
  $installed = $true
  $exe = Join-Path $installDir "EpoCanvas AI Workspace.exe"
  if (-not (Test-Path -LiteralPath $exe)) { throw "Installed executable was not found at the requested isolated /D path." }
  $asar = Join-Path $installDir "resources/app.asar"
  $expectedExe = @($provenance.artifacts | Where-Object { $_.name -eq "win-unpacked/EpoCanvas AI Workspace.exe" })
  $expectedAsar = @($provenance.artifacts | Where-Object { $_.name -eq "win-unpacked/resources/app.asar" })
  if ($expectedExe.Count -ne 1 -or $expectedAsar.Count -ne 1) { throw "Manifest must bind both packaged EXE and app.asar to source." }
  $evidence.installedExeSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
  $evidence.installedAsarSha256 = (Get-FileHash -LiteralPath $asar -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($evidence.installedExeSha256 -ne $expectedExe[0].sha256 -or $evidence.installedAsarSha256 -ne $expectedAsar[0].sha256) { throw "Installed files differ from the source-bound packaged artifact." }
  $evidence.install = "PASS"
  $env:EPOCANVAS_ACCEPTANCE_EXE = $exe
  $env:EPOCANVAS_ACCEPTANCE_OUTPUT = Join-Path $output "playwright"
  $env:EPOCANVAS_ACCEPTANCE_DATA_ROOT = $userData
  Remove-Item Env:EPOCANVAS_TEST_PROVIDER_URL -ErrorAction SilentlyContinue
  Push-Location $repo
  try {
    & pnpm exec playwright test
    $playwrightExitCode = $LASTEXITCODE
  } finally { Pop-Location }
  $evidence.playwrightExitCode = $playwrightExitCode
  if ($playwrightExitCode -ne 0) {
    $evidence.installedExeTests = "FAIL"
    $testFailed = $true
  } else { $evidence.installedExeTests = "PASS" }

  # Bind retention to the actual databases and system ciphertext created by the tests.
  $actualDataFiles = @(Get-ChildItem -LiteralPath $userData -Recurse -File | Where-Object { $_.Name -in @("epocanvas.sqlite", "vault.json") })
  if (-not ($actualDataFiles | Where-Object { $_.Name -eq "epocanvas.sqlite" }) -or -not ($actualDataFiles | Where-Object { $_.Name -eq "vault.json" })) { throw "Tests did not retain actual SQLite and credential files; uninstall retention cannot be verified." }
  $dataBeforeUninstall = @{}
  foreach ($file in $actualDataFiles) { $dataBeforeUninstall[$file.FullName] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash }
  $evidence.retainedDataFiles = @($dataBeforeUninstall.Keys)
  # Uninstall is independently gated. Never delete application user data as cleanup.
  if ($AllowUninstall) {
    $uninstallers = @(Get-ChildItem -LiteralPath $installDir -Filter "Uninstall*.exe" -File)
    if ($uninstallers.Count -ne 1) { throw "Expected one uninstaller inside this fresh installation only." }
    $uninstaller = $uninstallers[0].FullName
    if (-not $uninstaller.StartsWith($runRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw "Uninstaller is outside the isolated directory." }
    $remove = Start-Process -FilePath $uninstaller -ArgumentList @("/S", "_?=$installDir") -Wait -PassThru
    $evidence.uninstallerExitCode = $remove.ExitCode
    if ($remove.ExitCode -ne 0 -or (Test-Path -LiteralPath $exe)) { throw "Uninstall did not remove the isolated installed executable." }
    foreach ($file in $dataBeforeUninstall.Keys) {
      if (-not (Test-Path -LiteralPath $file) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $dataBeforeUninstall[$file]) { throw "Uninstall removed or changed actual SQLite/credential data." }
    }
    $evidence.userDataPreserved = $true
    $evidence.uninstall = "PASS"
  } else { $evidence.uninstall = "BLOCKED_REQUIRES_AllowUninstall" }
  if ($testFailed) { throw "Installed artifact Playwright tests failed. See retained screenshots and diagnostics." }
} catch {
  $evidence.error = $_.Exception.Message
  throw
} finally {
  foreach ($name in $before.Keys) { [Environment]::SetEnvironmentVariable($name, $before[$name], "Process") }
  $evidence.installSideEffectsRemain = $installed -and $evidence.uninstall -ne "PASS"
  Save-Evidence
  Write-Host "Acceptance evidence: $evidencePath"
  Write-Host "Isolated data retained: $runRoot"
}
