[CmdletBinding()]
param(
  [ValidateSet("Create", "Upgrade")][string]$Mode = "Upgrade",
  [string]$Installer,
  [string]$Manifest,
  [string]$ExpectedSourceSha,
  [string]$ExpectedInstallerSha256,
  [string]$Receipt,
  [string]$RunId,
  [string]$OutputDirectory = "test-results/upgrade-acceptance",
  [switch]$AllowInstall,
  [switch]$AllowUpgrade,
  [switch]$ConfirmIsolatedWindowsHost,
  [switch]$ConfirmDisposableHost
)

# Create must run against the current reviewed verifier and a real older source/artifact
# pair. Upgrade must later run against the current reviewed verifier and the genuinely
# newer source/artifact pair. This script never checks out code, changes versions,
# executes an old checkout's scripts, or accepts an arbitrary installation directory.
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot "desktop-acceptance-common.ps1")
$repo = Split-Path -Parent $PSScriptRoot
$outputPath = $OutputDirectory
if (-not [IO.Path]::IsPathRooted($outputPath)) { $outputPath = Join-Path $repo $outputPath }
$output = [IO.Path]::GetFullPath($outputPath)
New-Item -ItemType Directory -Path $output -Force | Out-Null
$evidencePath = Join-Path $output ("upgrade-acceptance-" + $Mode.ToLowerInvariant() + ".json")
$evidence = [ordered]@{
  schemaVersion = 2
  scenarioSchemaVersion = 2
  kind = "windows-isolated-upgrade-acceptance"
  mode = $Mode
  status = "BLOCKED"
  timestamp = [DateTime]::UtcNow.ToString("o")
  sourceSha = $ExpectedSourceSha
  installerStarted = $false
  installedExeTests = "BLOCKED"
  installerTransition = "BLOCKED"
  migration = "BLOCKED"
  uninstall = "MANUAL_NOT_IMPLEMENTED_BY_UPGRADE_SCRIPT"
  liveProviders = "BLOCKED_NOT_AUTHORIZED"
  liveFlags = [ordered]@{ RUN_LIVE_PROVIDER_TESTS = "0"; RUN_LIVE_OPENAI_TESTS = "0"; RUN_LIVE_ANTHROPIC_TESTS = "0"; RUN_LIVE_GEMINI_TESTS = "0" }
  liveFlagsApplied = $false
  scenarios = @(New-DesktopAcceptanceScenarios)
}
function Save-Evidence {
  $evidence.scenarioSummary = Get-DesktopAcceptanceSummary $evidence.scenarios
  $evidence | ConvertTo-Json -Depth 40 | Set-Content -LiteralPath $evidencePath -Encoding utf8
}
$environmentBefore = $null
$run = $null
$receiptConsumed = $false
$operationComplete = $false
Save-Evidence
try {
  if (-not $AllowInstall -or -not $ConfirmIsolatedWindowsHost -or -not $ConfirmDisposableHost) {
    throw "BLOCKED: No installer was run. Explicit -AllowInstall -ConfirmIsolatedWindowsHost -ConfirmDisposableHost is required on a clean disposable Windows VM."
  }
  if ($Mode -eq "Upgrade" -and -not $AllowUpgrade) { throw "BLOCKED: Upgrade additionally requires -AllowUpgrade and this run's Create receipt. No installer was run." }
  if ($Mode -eq "Create" -and ($Receipt -or $RunId -or $AllowUpgrade)) { throw "BLOCKED: Create generates its own random identity; it cannot adopt a supplied receipt or installation." }
  if (-not $Installer -or -not $Manifest -or $ExpectedSourceSha -notmatch '^[a-fA-F0-9]{40}$' -or $ExpectedInstallerSha256 -notmatch '^[a-fA-F0-9]{64}$') {
    throw "BLOCKED: A real source-bound artifact is missing. Create requires the genuine older installer/manifest and explicit source/installer pins; Upgrade requires the genuine newer pair. Versions are never fabricated."
  }
  if ($Mode -eq "Upgrade" -and (-not $Receipt -or $RunId -notmatch '^[a-f0-9]{32}$')) { throw "BLOCKED: Upgrade requires the exact random RunId and DPAPI receipt from a completed Create. Existing real installations cannot be adopted." }
  $hostIdentity = Get-DesktopAcceptanceHost
  $evidence.host = $hostIdentity
  Assert-DesktopAcceptanceHost $hostIdentity
  Assert-DesktopAcceptanceIdle
  $footprints = Get-DesktopAcceptanceFootprints $hostIdentity
  $evidence.footprintsBefore = $footprints
  $environmentBefore = Enter-DesktopAcceptanceEnvironment
  $evidence.liveFlagsApplied = $true
  $evidence.clearedEnvironmentNames = @($environmentBefore.Keys | Sort-Object)
  $evidence.toolchain = Get-DesktopAcceptanceToolchain $repo
  $temporaryRoots = Get-DesktopAcceptanceTemporaryRoots
  $evidence.temporaryRoots = $temporaryRoots
  if ($Mode -eq "Create") {
    Assert-DesktopAcceptanceCleanHost $footprints
  } else {
    $run = Read-DesktopUpgradeReceipt -Receipt $Receipt -RunId $RunId -HostIdentity $hostIdentity -TemporaryRoot $temporaryRoots.node
    Assert-DesktopAcceptanceOwnedFootprints $footprints $run
    if (($footprints | ConvertTo-Json -Depth 20 -Compress) -cne ($run.footprints | ConvertTo-Json -Depth 20 -Compress)) { throw "BLOCKED: Current registration/shortcut identity differs from this run's Create history." }
    $evidence.ownershipReceiptBefore = Get-DesktopAcceptanceFile $Receipt
    $evidence.baseline = $run.baseline
    $evidence.baselineHistory = $run.history
  }

  # Only the current repository's reviewed verifier is executed. Historical artifact
  # binding comes from the DPAPI-protected successful Create history, not relabeling.
  $artifact = Get-DesktopAcceptanceArtifact -Repository $repo -Installer $Installer -Manifest $Manifest -ExpectedSourceSha $ExpectedSourceSha -ExpectedInstallerSha256 $ExpectedInstallerSha256 -RequireCleanSource
  $evidence.artifact = $artifact
  $evidence.applicationVersion = $artifact.version
  if ($Mode -eq "Create") {
    $run = New-DesktopAcceptanceRun -Kind upgrade -HostIdentity $hostIdentity -TemporaryRoot $temporaryRoots.node
    $run.phase = "CREATING"
    # Preserve the genuine verified older bytes before a later build replaces release/.
    $archiveDirectory = [IO.Path]::Combine($run.root, "baseline-artifacts")
    New-Item -ItemType Directory -Path $archiveDirectory -ErrorAction Stop | Out-Null
    Copy-Item -LiteralPath $artifact.installer.path -Destination (Join-Path $archiveDirectory "older-installer.exe") -ErrorAction Stop
    Copy-Item -LiteralPath $artifact.manifest.path -Destination (Join-Path $archiveDirectory "older-manifest.json") -ErrorAction Stop
    $artifact.installerArchive = Get-DesktopAcceptanceFile (Join-Path $archiveDirectory "older-installer.exe")
    $artifact.manifestArchive = Get-DesktopAcceptanceFile (Join-Path $archiveDirectory "older-manifest.json")
    if ($artifact.installerArchive.sha256 -ne $artifact.installer.sha256 -or $artifact.installerArchive.bytes -ne $artifact.installer.bytes -or $artifact.manifestArchive.sha256 -ne $artifact.manifest.sha256 -or $artifact.manifestArchive.bytes -ne $artifact.manifest.bytes) { throw "BLOCKED: Older artifact archive differs from the current verifier's pinned bytes." }
    $run.baseline = $artifact
    $run.candidate = $null
    $run.installedFiles = @()
    $run.uninstaller = $null
    $run.dataFiles = @()
    $run.footprints = $null
    $run.history = @()
    $run.lastError = ""
    $evidence.ownershipReceipt = Write-DesktopUpgradeReceipt -Run $run -Create
  } else {
    # These guards all precede the only installer invocation. No same-version
    # repackaging, old artifact substitute, receipt reuse or arbitrary path is accepted.
    Assert-DesktopAcceptanceVersionStep -Baseline $run.baseline -Candidate $artifact
    $run.candidate = $artifact
    $run.phase = "UPGRADING"
    Assert-DesktopAcceptanceFile $evidence.ownershipReceiptBefore
    $evidence.ownershipReceipt = Write-DesktopUpgradeReceipt -Run $run
    $receiptConsumed = $true
  }
  $evidence.runId = $run.runId
  $evidence.installDirectory = $run.installDirectory
  $evidence.userDataDirectory = $run.userDataDirectory
  $env:APPDATA = $run.installerAppData
  $env:LOCALAPPDATA = $run.installerLocalAppData
  Assert-DesktopAcceptancePath $run.installDirectory | Out-Null
  $installDir = $run.installDirectory
  $installerPath = $artifact.installer.path
  Assert-DesktopAcceptanceIdle
  Assert-DesktopAcceptanceFile $artifact.installer
  Assert-DesktopAcceptanceFile $artifact.manifest
  Assert-DesktopAcceptanceFile $evidence.ownershipReceipt
  if ($Mode -eq "Create") {
    Assert-DesktopAcceptanceCleanHost (Get-DesktopAcceptanceFootprints $hostIdentity)
    if (Test-Path -LiteralPath $installDir) { throw "BLOCKED: Refusing an existing installation directory during Create." }
  } else {
    $currentFootprints = Get-DesktopAcceptanceFootprints $hostIdentity
    Assert-DesktopAcceptanceOwnedFootprints $currentFootprints $run
    if (($currentFootprints | ConvertTo-Json -Depth 20 -Compress) -cne ($run.footprints | ConvertTo-Json -Depth 20 -Compress)) { throw "BLOCKED: Installation ownership changed before upgrade." }
    foreach ($file in @($run.installedFiles) + @($run.uninstaller) + @($run.dataFiles)) { Assert-DesktopAcceptanceFile $file }
  }
  $evidence.installerStarted = $true
  Save-Evidence
  $startedAt = [DateTime]::UtcNow.ToString("o")
  # NSIS /D is LAST and UNQUOTED, including Chinese characters and spaces.
  $setup = Start-Process -FilePath $installerPath -ArgumentList @("/S", "/D=$installDir") -Wait -PassThru
  $evidence.installerExitCode = $setup.ExitCode
  if ($setup.ExitCode -ne 0) { throw "NSIS $Mode returned exit code $($setup.ExitCode); inspect the retained isolated installation." }
  $installed = Get-DesktopAcceptanceInstalledFiles -InstallDirectory $installDir -Artifact $artifact
  $run.uninstaller = $installed.uninstaller
  $evidence.installedFiles = $installed
  $afterFootprints = Get-DesktopAcceptanceFootprints $hostIdentity
  Assert-DesktopAcceptanceOwnedFootprints $afterFootprints $run
  $evidence.footprintsAfterInstall = $afterFootprints
  if ($Mode -eq "Upgrade") {
    foreach ($file in $run.dataFiles) { Assert-DesktopAcceptanceFile $file }
    $evidence.preLaunchDataRetention = [ordered]@{ status = "PASS"; files = $run.dataFiles; limit = "Old SQLite/vault bytes survived the installer. The older user-data directories have not been reopened; this is not migration acceptance." }
  }
  Set-DesktopAcceptanceScenario $evidence "non-admin-install" "MANUAL" "NSIS installation completed; ordinary-user launch of the actual installed EXE is awaiting window verification." @($hostIdentity)
  Save-Evidence
  Invoke-DesktopAcceptanceOfflineTests -Repository $repo -Executable ([IO.Path]::Combine($installDir, "EpoCanvas AI Workspace.exe")) -UserDataDirectory $run.userDataDirectory -OutputDirectory (Join-Path $output ("playwright-" + $run.runId + "-" + $Mode.ToLowerInvariant())) -Evidence $evidence
  Assert-DesktopAcceptanceIdle
  if ($Mode -eq "Create") {
    $run.dataFiles = @(Get-DesktopAcceptanceDataFiles $run.userDataDirectory)
    if (-not @($run.dataFiles | Where-Object { [IO.Path]::GetFileName($_.path) -eq "epocanvas.sqlite" }).Count -or -not @($run.dataFiles | Where-Object { [IO.Path]::GetFileName($_.path) -eq "vault.json" }).Count) { throw "Real application-created SQLite/vault data is missing; this baseline cannot be used for upgrade." }
    $run.phase = "CREATED"
    Set-DesktopAcceptanceScenario $evidence "fresh-install" "PASS" "This script created the isolated older installation from a real, source-verified artifact." @($artifact, $installed)
    Set-DesktopAcceptanceScenario $evidence "upgrade-migration" "BLOCKED" "Create only establishes genuine older installation/data history. A strictly newer artifact and reopening older data are still required."
  } else {
    foreach ($file in $run.dataFiles) { Assert-DesktopAcceptanceFile $file }
    $evidence.installerTransition = "PASS"
    $run.phase = "UPGRADED"
    Set-DesktopAcceptanceScenario $evidence "fresh-install" "PASS" "The protected Create history binds this run's real older installation; no external installation was adopted." @($run.history)
    Set-DesktopAcceptanceScenario $evidence "upgrade-migration" "BLOCKED" "Real version-increasing NSIS transition and pre-launch retention passed. The packaged suite uses new isolated sessions; old-data reopen, schema migration and credential recovery remain untested." @($run.baseline, $artifact, $evidence.preLaunchDataRetention)
  }
  Set-DesktopAcceptanceScenario $evidence "chinese-space-install-path" "PASS" "Actual installed files match the verified artifact at this run's fixed Chinese/space path." @($installDir, $installed)
  if (-not $hostIdentity.isElevated) {
    Set-DesktopAcceptanceScenario $evidence "non-admin-install" "PASS" "The actual Windows token was non-elevated, NSIS succeeded, and the actual installed EXE launched real windows and passed the installed-artifact offline tests." @($hostIdentity, $evidence.playwrightReport)
  } else {
    Set-DesktopAcceptanceScenario $evidence "non-admin-install" "MANUAL" "The installed EXE window tests passed under an elevated Windows token; ordinary-user launch remains untested." @($hostIdentity, $evidence.playwrightReport)
  }
  $run.installedFiles = $installed.files
  $run.footprints = $afterFootprints
  $run.history = @($run.history) + @([ordered]@{ stage = $Mode.ToUpperInvariant(); startedAt = $startedAt; finishedAt = [DateTime]::UtcNow.ToString("o"); installerExitCode = $setup.ExitCode; sourceSha = $artifact.sourceSha; version = $artifact.version; installer = $artifact.installer; manifest = $artifact.manifest; installedFiles = $installed.files; dataFiles = $run.dataFiles; playwrightReport = $evidence.playwrightReport })
  $evidence.ownershipReceipt = Write-DesktopUpgradeReceipt -Run $run
  $evidence.history = $run.history
  $evidence.status = (Get-DesktopAcceptanceSummary $evidence.scenarios).status
  $evidence.automatedCoreStatus = "PASS"
  $operationComplete = $true
} catch {
  $message = $_.Exception.Message
  $evidence.status = "FAIL"
  if ($message.StartsWith("BLOCKED:") -or -not $evidence.installerStarted) { $evidence.status = "BLOCKED" }
  $evidence.error = $message
  if ($evidence.installerStarted -and $Mode -eq "Upgrade") { $evidence.installerTransition = "FAIL" }
  throw
} finally {
  if ($null -ne $environmentBefore) { Restore-DesktopAcceptanceEnvironment $environmentBefore }
  $evidence.environmentRestored = ($null -ne $environmentBefore)
  # An interrupted/failed run is never silently resumed or adopted. Keep it for inspection.
  if (-not $operationComplete -and $null -ne $run -and ($evidence.installerStarted -or $receiptConsumed)) {
    $run.phase = "FAILED_REQUIRES_MANUAL_INSPECTION"
    $run.lastError = [string]$evidence.error
    try { $evidence.ownershipReceipt = Write-DesktopUpgradeReceipt -Run $run }
    catch { $evidence.receiptWriteError = $_.Exception.Message }
  }
  $evidence.installSideEffectsRemain = $evidence.installerStarted -or $receiptConsumed
  Save-Evidence
  Write-Host "Upgrade evidence: $evidencePath"
  if ($null -ne $run) { Write-Host "Isolated installation/data retained: $($run.root)" }
}
