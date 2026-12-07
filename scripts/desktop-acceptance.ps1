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
. (Join-Path $PSScriptRoot "desktop-acceptance-common.ps1")
$repo = Split-Path -Parent $PSScriptRoot
$outputPath = $OutputDirectory
if (-not [IO.Path]::IsPathRooted($outputPath)) { $outputPath = Join-Path $repo $outputPath }
$output = [IO.Path]::GetFullPath($outputPath)
New-Item -ItemType Directory -Path $output -Force | Out-Null
$evidencePath = Join-Path $output "installed-acceptance.json"
$evidence = [ordered]@{
  schemaVersion = 2
  scenarioSchemaVersion = 2
  kind = "windows-installed-artifact-offline-core"
  status = "BLOCKED"
  timestamp = [DateTime]::UtcNow.ToString("o")
  sourceSha = $ExpectedSourceSha
  platform = [Environment]::OSVersion.VersionString
  architecture = $env:PROCESSOR_ARCHITECTURE
  preflight = "NOT_RUN"
  install = "BLOCKED"
  installedExeTests = "BLOCKED"
  uninstall = "BLOCKED"
  liveProviders = "BLOCKED_NOT_AUTHORIZED"
  liveFlags = [ordered]@{ RUN_LIVE_PROVIDER_TESTS = "0"; RUN_LIVE_OPENAI_TESTS = "0"; RUN_LIVE_ANTHROPIC_TESTS = "0"; RUN_LIVE_GEMINI_TESTS = "0" }
  liveFlagsApplied = $false
  offlineModelInjection = "FORBIDDEN_IN_PACKAGED_APP"
  userDataPreserved = $false
  disposableOptIn = $false
  installerStarted = $false
  uninstallStarted = $false
  scenarios = @(New-DesktopAcceptanceScenarios)
}
function Save-Evidence {
  $evidence.scenarioSummary = Get-DesktopAcceptanceSummary $evidence.scenarios
  $evidence | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $evidencePath -Encoding utf8
}
$environmentBefore = $null
$run = $null
$identityFile = $null
Save-Evidence
try {
  # Installation is never the default. A daily host or existing real install is refused.
  if (-not $AllowInstall -or -not $ConfirmIsolatedWindowsHost -or -not $ConfirmDisposableHost) {
    throw "BLOCKED: No installer was run. Use -AllowInstall -ConfirmIsolatedWindowsHost -ConfirmDisposableHost only on a disposable clean Windows VM."
  }
  $evidence.disposableOptIn = $true
  $hostIdentity = Get-DesktopAcceptanceHost
  $evidence.host = $hostIdentity
  Assert-DesktopAcceptanceHost $hostIdentity
  $footprints = Get-DesktopAcceptanceFootprints $hostIdentity
  $evidence.footprintsBefore = $footprints
  Assert-DesktopAcceptanceCleanHost $footprints
  $evidence.preflight = "PASS_CLEAN_DISPOSABLE_VM_ONLY"

  $environmentBefore = Enter-DesktopAcceptanceEnvironment
  $evidence.liveFlagsApplied = $true
  $evidence.clearedEnvironmentNames = @($environmentBefore.Keys | Sort-Object)
  $evidence.toolchain = Get-DesktopAcceptanceToolchain $repo
  $temporaryRoots = Get-DesktopAcceptanceTemporaryRoots
  $evidence.temporaryRoots = $temporaryRoots
  $artifact = Get-DesktopAcceptanceArtifact -Repository $repo -Installer $Installer -Manifest $Manifest -ExpectedSourceSha $ExpectedSourceSha -ExpectedInstallerSha256 $ExpectedInstallerSha256 -RequireCleanSource:$RequireCleanSource
  $evidence.artifact = $artifact
  $evidence.verifyExitCode = $artifact.verifyExitCode
  $evidence.installerSha256 = $artifact.installer.sha256
  $evidence.sourceDirty = $artifact.sourceDirty
  $evidence.lockfileSha256 = $artifact.lockfileSha256
  $evidence.packageJsonSha256 = $artifact.packageJsonSha256
  $evidence.applicationVersion = $artifact.version

  $run = New-DesktopAcceptanceRun -Kind fresh -HostIdentity $hostIdentity -TemporaryRoot $temporaryRoots.node
  $run.artifact = $artifact
  $identityPath = [IO.Path]::Combine($run.root, "fresh-run.json")
  $run | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $identityPath -Encoding utf8
  $identityFile = Get-DesktopAcceptanceFile $identityPath
  $evidence.runIdentity = $identityFile
  $evidence.runId = $run.runId
  $evidence.installDirectory = $run.installDirectory
  $evidence.userDataDirectory = $run.userDataDirectory
  $env:APPDATA = $run.installerAppData
  $env:LOCALAPPDATA = $run.installerLocalAppData
  Assert-DesktopAcceptancePath $run.installDirectory | Out-Null
  $installDir = $run.installDirectory
  $installerPath = $artifact.installer.path
  # Recheck immediately before mutation. Never terminate or upgrade an existing install.
  Assert-DesktopAcceptanceCleanHost (Get-DesktopAcceptanceFootprints $hostIdentity)
  Assert-DesktopAcceptanceFile $artifact.installer
  Assert-DesktopAcceptanceFile $identityFile
  if (Test-Path -LiteralPath $installDir) { throw "BLOCKED: Fresh isolated install directory already exists." }
  $evidence.installerStarted = $true
  Save-Evidence
  # Keep the NSIS /D parameter LAST and UNQUOTED as NSIS requires, including spaces.
  $setup = Start-Process -FilePath $installerPath -ArgumentList @("/S", "/D=$installDir") -PassThru -Wait
  $evidence.installerExitCode = $setup.ExitCode
  if ($setup.ExitCode -ne 0) { throw "NSIS returned exit code $($setup.ExitCode). Partial side effects are retained for inspection." }
  $installed = Get-DesktopAcceptanceInstalledFiles -InstallDirectory $installDir -Artifact $artifact
  $run.uninstaller = $installed.uninstaller
  $evidence.installedFiles = $installed
  $evidence.installedExeSha256 = $installed.files[0].sha256
  $evidence.installedAsarSha256 = $installed.files[1].sha256
  $evidence.installedHelperSha256 = $installed.files[2].sha256
  $evidence.installedExeBytes = $installed.files[0].bytes
  $evidence.installedAsarBytes = $installed.files[1].bytes
  $evidence.installedHelperBytes = $installed.files[2].bytes
  $evidence.footprintsAfterInstall = Get-DesktopAcceptanceFootprints $hostIdentity
  Assert-DesktopAcceptanceOwnedFootprints $evidence.footprintsAfterInstall $run
  $evidence.install = "PASS"
  Set-DesktopAcceptanceScenario $evidence "fresh-install" "PASS" "Clean-host guards passed; actual NSIS exited 0 and installed EXE/ASAR/helper bytes match the verified artifact." @($identityFile, $installed)
  Set-DesktopAcceptanceScenario $evidence "chinese-space-install-path" "PASS" "Actual source-bound files were installed at the random Chinese/space /D path." @($installDir, $installed)
  Set-DesktopAcceptanceScenario $evidence "non-admin-install" "MANUAL" "NSIS installation completed; ordinary-user launch of the actual installed EXE is awaiting window verification." @($hostIdentity)
  # Shortcut target/registry inventory is safety evidence, not a shortcut launch test.
  $exe = [IO.Path]::Combine($installDir, "EpoCanvas AI Workspace.exe")
  Save-Evidence
  Invoke-DesktopAcceptanceOfflineTests -Repository $repo -Executable $exe -UserDataDirectory $run.userDataDirectory -OutputDirectory (Join-Path $output ("playwright-" + $run.runId)) -Evidence $evidence
  if (-not $hostIdentity.isElevated) {
    Set-DesktopAcceptanceScenario $evidence "non-admin-install" "PASS" "The actual Windows token was non-elevated, NSIS succeeded, and the actual installed EXE launched real windows and passed the installed-artifact offline tests." @($hostIdentity, $evidence.playwrightReport)
  } else {
    Set-DesktopAcceptanceScenario $evidence "non-admin-install" "MANUAL" "The installed EXE window tests passed under an elevated Windows token; ordinary-user launch remains untested." @($hostIdentity, $evidence.playwrightReport)
  }

  Assert-DesktopAcceptanceIdle
  $actualDataFiles = @(Get-DesktopAcceptanceDataFiles $run.userDataDirectory)
  if (-not @($actualDataFiles | Where-Object { [IO.Path]::GetFileName($_.path) -eq "epocanvas.sqlite" }).Count -or -not @($actualDataFiles | Where-Object { [IO.Path]::GetFileName($_.path) -eq "vault.json" }).Count) {
    throw "Tests did not retain actual SQLite and credential files; uninstall retention cannot be verified."
  }
  $evidence.retainedDataFiles = $actualDataFiles
  # Uninstall is independently gated. Never delete application data or broad-kill processes.
  if ($AllowUninstall) {
    Assert-DesktopAcceptanceIdle
    Assert-DesktopAcceptanceOwnedFootprints (Get-DesktopAcceptanceFootprints $hostIdentity) $run
    Assert-DesktopAcceptanceFile $identityFile
    Assert-DesktopAcceptanceFile $run.uninstaller
    foreach ($file in $installed.files) { Assert-DesktopAcceptanceFile $file }
    $evidence.uninstallStarted = $true
    Save-Evidence
    $remove = Start-Process -FilePath $run.uninstaller.path -ArgumentList @("/S", "_?=$installDir") -Wait -PassThru
    $evidence.uninstallerExitCode = $remove.ExitCode
    if ($remove.ExitCode -ne 0 -or (Test-Path -LiteralPath $exe)) { throw "Uninstall did not remove the isolated installed executable." }
    foreach ($file in $actualDataFiles) { Assert-DesktopAcceptanceFile $file }
    $afterUninstall = Get-DesktopAcceptanceFootprints $hostIdentity
    $evidence.footprintsAfterUninstall = $afterUninstall
    if ($afterUninstall.registrations.Count -or $afterUninstall.shortcuts.Count) { throw "Uninstall left EpoCanvas registration or shortcut side effects; inspect the disposable VM." }
    $evidence.userDataPreserved = $true
    $evidence.uninstall = "PASS"
    Set-DesktopAcceptanceScenario $evidence "uninstall-retain" "PASS" "The run-bound uninstaller exited 0, removed the executable/registration/shortcuts, and preserved actual SQLite/vault hashes. Data used explicit isolated overrides." @($actualDataFiles)
  } else {
    Set-DesktopAcceptanceScenario $evidence "uninstall-retain" "BLOCKED" "-AllowUninstall was not supplied; this isolated installation remains for inspection."
  }
  $evidence.status = "PASS_WITH_MANUAL_SCENARIOS"
  $evidence.automatedCoreStatus = "PASS"
  # Preserve the CI interface without promoting any BLOCKED/MANUAL scenario to PASS.
} catch {
  $message = $_.Exception.Message
  $evidence.status = "FAIL"
  if ($message.StartsWith("BLOCKED:") -or -not $evidence.installerStarted) { $evidence.status = "BLOCKED" }
  $evidence.error = $message
  if ($evidence.status -eq "FAIL" -and $evidence.install -ne "PASS") { Set-DesktopAcceptanceScenario $evidence "fresh-install" "FAIL" $message }
  if ($evidence.status -eq "FAIL" -and $evidence.uninstallStarted) { Set-DesktopAcceptanceScenario $evidence "uninstall-retain" "FAIL" $message }
  throw
} finally {
  if ($null -ne $environmentBefore) { Restore-DesktopAcceptanceEnvironment $environmentBefore }
  $evidence.environmentRestored = ($null -ne $environmentBefore)
  $evidence.installSideEffectsRemain = $evidence.installerStarted -and $evidence.uninstall -ne "PASS"
  Save-Evidence
  Write-Host "Acceptance evidence: $evidencePath"
  if ($null -ne $run) { Write-Host "Isolated data retained: $($run.root)" }
}
