[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$Manifest,
  [Parameter(Mandatory = $true)][string]$ExpectedSourceSha,
  [string]$ExpectedInstallerSha256,
  [string]$OutputDirectory = "test-results/installed-acceptance",
  [switch]$AllowInstall,
  [switch]$ConfirmIsolatedWindowsHost,
  [switch]$ConfirmDisposableHost,
  [switch]$AllowUninstall,
  [switch]$RequireCleanSource
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$repo = Split-Path -Parent $PSScriptRoot
$output = [IO.Path]::GetFullPath((Join-Path $repo $OutputDirectory))
New-Item -ItemType Directory -Path $output -Force | Out-Null
$evidencePath = Join-Path $output "installed-acceptance.json"
$evidence = [ordered]@{
  schemaVersion = 2
  kind = "windows-installed-artifact-offline-core"
  status = "NOT_RUN"
  timestamp = [DateTime]::UtcNow.ToString("o")
  sourceSha = $ExpectedSourceSha
  platform = [Environment]::OSVersion.VersionString
  architecture = $env:PROCESSOR_ARCHITECTURE
  preflight = "NOT_RUN_USE_windows-sandbox-preflight.ps1"
  install = "NOT_RUN"
  installedExeTests = "NOT_RUN"
  uninstall = "NOT_RUN"
  liveProviders = "NOT_RUN"
  offlineModelInjection = "FORBIDDEN_IN_PACKAGED_APP"
  userDataPreserved = $false
  disposableOptIn = $false
  scenarios = @(
    [ordered]@{ name = "fresh-install"; status = "NOT_RUN" }
    [ordered]@{ name = "chinese-space-install-path"; status = "NOT_RUN" }
    [ordered]@{ name = "first-launch"; status = "NOT_SEPARATELY_ASSERTED" }
    [ordered]@{ name = "dpapi-restart"; status = "NOT_SEPARATELY_ASSERTED" }
    [ordered]@{ name = "sqlite"; status = "NOT_SEPARATELY_ASSERTED" }
    [ordered]@{ name = "project"; status = "NOT_SEPARATELY_ASSERTED" }
    [ordered]@{ name = "upgrade-retain"; status = "MANUAL_REQUIRED" }
    [ordered]@{ name = "uninstall-retain"; status = "NOT_RUN" }
    [ordered]@{ name = "failure-recovery"; status = "MANUAL_REQUIRED" }
  )
}
function Save-Evidence {
  $evidence | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $evidencePath -Encoding utf8
}
function Stop-Blocked([string]$Message) {
  $evidence.status = "BLOCKED"
  $evidence.error = $Message
  Save-Evidence
  throw $Message
}
Save-Evidence

# Installation is never the default. All three explicit gates are required.
if (-not $AllowInstall -or -not $ConfirmIsolatedWindowsHost -or -not $ConfirmDisposableHost) {
  Stop-Blocked "No installer was run. Use -AllowInstall -ConfirmIsolatedWindowsHost -ConfirmDisposableHost only on a disposable clean Windows host."
}
$evidence.disposableOptIn = $true
if ($env:OS -ne "Windows_NT") { Stop-Blocked "This acceptance script requires Windows." }

$installerPath = (Resolve-Path -LiteralPath $Installer).Path
$manifestPath = (Resolve-Path -LiteralPath $Manifest).Path
$verifyArguments = @((Join-Path $PSScriptRoot "desktop-acceptance.mjs"), "verify", "--manifest", $manifestPath, "--expect-source-sha", $ExpectedSourceSha, "--installer", $installerPath)
if ($ExpectedInstallerSha256) { $verifyArguments += @("--expect-installer-sha256", $ExpectedInstallerSha256) }
if ($RequireCleanSource) { $verifyArguments += "--require-clean" }
& node @verifyArguments
$verifyExitCode = $LASTEXITCODE
$evidence.verifyExitCode = $verifyExitCode
if ($verifyExitCode -ne 0) { Stop-Blocked "Artifact source/hash verification failed; no installer was run." }
$provenance = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$evidence.sourceDirty = $provenance.source.after.dirty
$evidence.lockfileSha256 = $provenance.source.after.lockfile.sha256
$evidence.packageJsonSha256 = $provenance.source.after.packageJson.sha256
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
        Stop-Blocked "Existing EpoCanvas uninstall registration found. Refusing installation on this host."
      }
    }
  }
}
foreach ($folder in @("Desktop", "CommonDesktopDirectory", "Programs", "CommonPrograms")) {
  $special = [Environment]::GetFolderPath([Environment+SpecialFolder]::$folder)
  if ($special -and (Test-Path -LiteralPath $special)) {
    if (Get-ChildItem -LiteralPath $special -Filter "*EpoCanvas*" -ErrorAction Stop) {
      Stop-Blocked "Existing EpoCanvas shortcut found. Refusing to modify this host."
    }
  }
}
if (Get-Process -Name "EpoCanvas*" -ErrorAction SilentlyContinue) { Stop-Blocked "Existing EpoCanvas process found; it will not be terminated." }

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
  $evidence.install = "PASS"
  $evidence.scenarios[0].status = "PASS"
  $evidence.scenarios[1].status = "PASS"
  $exe = Join-Path $installDir "EpoCanvas AI Workspace.exe"
  if (-not (Test-Path -LiteralPath $exe)) { throw "Installed executable was not found at the requested isolated /D path." }
  $asar = Join-Path $installDir "resources/app.asar"
  $helper = Join-Path $installDir "resources/app.asar.unpacked/dist/native/epowork-job.exe"
  $expectedExe = @($provenance.artifacts | Where-Object { $_.type -eq "packaged-main-exe" })
  $expectedAsar = @($provenance.artifacts | Where-Object { $_.type -eq "packaged-asar" })
  $expectedHelper = @($provenance.artifacts | Where-Object { $_.type -eq "production-native-job-helper" })
  if ($expectedExe.Count -ne 1 -or $expectedAsar.Count -ne 1 -or $expectedHelper.Count -ne 1) { throw "Manifest must bind packaged EXE, app.asar and production helper." }
  $installedExeHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
  $installedAsarHash = (Get-FileHash -LiteralPath $asar -Algorithm SHA256).Hash.ToLowerInvariant()
  $installedHelperHash = (Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash.ToLowerInvariant()
  $installedExeBytes = (Get-Item -LiteralPath $exe).Length
  $installedAsarBytes = (Get-Item -LiteralPath $asar).Length
  $installedHelperBytes = (Get-Item -LiteralPath $helper).Length
  $evidence.installedExeSha256 = $installedExeHash
  $evidence.installedAsarSha256 = $installedAsarHash
  $evidence.installedHelperSha256 = $installedHelperHash
  $evidence.installedExeBytes = $installedExeBytes
  $evidence.installedAsarBytes = $installedAsarBytes
  $evidence.installedHelperBytes = $installedHelperBytes
  if ($installedExeHash -ne $expectedExe[0].sha256 -or $installedExeBytes -ne $expectedExe[0].bytes -or $installedAsarHash -ne $expectedAsar[0].sha256 -or $installedAsarBytes -ne $expectedAsar[0].bytes -or $installedHelperHash -ne $expectedHelper[0].sha256 -or $installedHelperBytes -ne $expectedHelper[0].bytes) {
    throw "Installed files differ from the source-bound packaged artifacts."
  }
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
  } else {
    $evidence.installedExeTests = "PASS"
    $evidence.scenarios[2].status = "PASS_AS_PLAYWRIGHT_SUITE"
    $evidence.scenarios[3].status = "PASS_AS_PLAYWRIGHT_SUITE"
    $evidence.scenarios[4].status = "PASS_AS_PLAYWRIGHT_SUITE"
    $evidence.scenarios[5].status = "PASS_AS_PLAYWRIGHT_SUITE"
  }

  # Bind retention to the actual databases and system ciphertext created by the tests.
  $actualDataFiles = @(Get-ChildItem -LiteralPath $userData -Recurse -File | Where-Object { $_.Name -in @("epocanvas.sqlite", "vault.json") })
  if (-not ($actualDataFiles | Where-Object { $_.Name -eq "epocanvas.sqlite" }) -or -not ($actualDataFiles | Where-Object { $_.Name -eq "vault.json" })) { throw "Tests did not retain actual SQLite and credential files; uninstall retention cannot be verified." }
  $dataBeforeUninstall = @{}
  foreach ($file in $actualDataFiles) { $dataBeforeUninstall[$file.FullName] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash }
  $evidence.retainedDataFiles = @($dataBeforeUninstall.Keys)
  # Upgrade and failure recovery are intentionally not inferred from a single install.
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
    $evidence.scenarios[7].status = "PASS"
  } else {
    $evidence.uninstall = "BLOCKED_REQUIRES_AllowUninstall"
    $evidence.scenarios[7].status = "BLOCKED_REQUIRES_AllowUninstall"
  }
  if ($testFailed) { throw "Installed artifact Playwright tests failed. See retained screenshots and diagnostics." }
  $evidence.status = "PASS_WITH_MANUAL_SCENARIOS"
} catch {
  $evidence.status = "FAIL"
  $evidence.error = $_.Exception.Message
  throw
} finally {
  foreach ($name in $before.Keys) { [Environment]::SetEnvironmentVariable($name, $before[$name], "Process") }
  $evidence.installSideEffectsRemain = $installed -and $evidence.uninstall -ne "PASS"
  Save-Evidence
  Write-Host "Acceptance evidence: $evidencePath"
  Write-Host "Isolated data retained: $runRoot"
}
