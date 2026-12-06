[CmdletBinding()]
param(
  [string]$OutputDirectory = "test-results/windows-sandbox-preflight"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$repo = Split-Path -Parent $PSScriptRoot
$output = [IO.Path]::GetFullPath((Join-Path $repo $OutputDirectory))
New-Item -ItemType Directory -Path $output -Force | Out-Null
$evidencePath = Join-Path $output "preflight.json"

$evidence = [ordered]@{
  schemaVersion = 1
  kind = "windows-sandbox-read-only-preflight"
  generatedAt = [DateTime]::UtcNow.ToString("o")
  status = "BLOCKED"
  changesMade = $false
  startedSandbox = $false
  elevationRequested = $false
  disposableOptInRequired = $true
  installHost = "NOT_RUN"
  sandbox = [ordered]@{}
  vm = [ordered]@{}
  scenarios = @(
    [ordered]@{ name = "fresh-install"; status = "MANUAL"; requirement = "Disposable clean Windows 10/11 host; explicit opt-in" }
    [ordered]@{ name = "chinese-space-install-path"; status = "MANUAL"; requirement = "NSIS /D path with Chinese characters and spaces" }
    [ordered]@{ name = "first-launch"; status = "MANUAL"; requirement = "Launch installed EXE and record exit/diagnostics" }
    [ordered]@{ name = "dpapi-restart"; status = "MANUAL"; requirement = "Persist, restart app, decrypt through Windows DPAPI/safeStorage" }
    [ordered]@{ name = "sqlite"; status = "MANUAL"; requirement = "Create and reopen actual SQLite data; integrity check" }
    [ordered]@{ name = "project"; status = "MANUAL"; requirement = "Create/edit/build a project under the isolated user-data root" }
    [ordered]@{ name = "upgrade-retain"; status = "MANUAL"; requirement = "Install a newer candidate in the same disposable root and prove data retention" }
    [ordered]@{ name = "uninstall-retain"; status = "MANUAL"; requirement = "Uninstall only the isolated installation; prove SQLite and vault retention" }
    [ordered]@{ name = "failure-recovery"; status = "MANUAL"; requirement = "Abort/fail install and prove no daily-host mutation and clean retry" }
  )
}

function Save-Evidence {
  $evidence | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $evidencePath -Encoding utf8
}

try {
  if ($env:OS -ne "Windows_NT") {
    $evidence.status = "BLOCKED_NOT_WINDOWS"
    $evidence.installHost = "NOT_WINDOWS"
    Save-Evidence
    Write-Host "Windows sandbox preflight: BLOCKED_NOT_WINDOWS"
    exit 0
  }

  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  $elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $computer = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
  $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
  $evidence.installHost = [ordered]@{
    computerName = $env:COMPUTERNAME
    manufacturer = $computer.Manufacturer
    model = $computer.Model
    systemType = $computer.SystemType
    windowsCaption = $os.Caption
    windowsVersion = $os.Version
    buildNumber = $os.BuildNumber
    architecture = $os.OSArchitecture
    isElevated = $elevated
  }

  $evidence.vm = [ordered]@{
    hypervisorPresent = $null
    vmLikely = ($computer.Model -match "Virtual|VMware|VirtualBox|KVM|Hyper-V" -or $computer.Manufacturer -match "Microsoft Corporation")
    check = "READ_ONLY"
  }
  if ($computer.PSObject.Properties.Name -contains "HypervisorPresent") {
    $evidence.vm.hypervisorPresent = [bool]$computer.HypervisorPresent
  }

  try {
    $feature = Get-CimInstance -ClassName Win32_OptionalFeature -ErrorAction Stop | Where-Object Name -eq "Containers-DisposableClientVM"
    if (-not $feature) { throw "Sandbox optional-feature status was not reported." }
    $state = switch ($feature.InstallState) { 1 { "Enabled" } 2 { "Disabled" } 3 { "Absent" } default { "Unknown" } }
    $evidence.sandbox = [ordered]@{
      feature = "Containers-DisposableClientVM"
      state = $state
      available = ($feature.InstallState -eq 1)
      source = "Win32_OptionalFeature"
      check = "READ_ONLY"
    }
  } catch {
    $evidence.sandbox = [ordered]@{
      feature = "Containers-DisposableClientVM"
      state = "NOT_READABLE"
      available = $false
      check = "READ_ONLY"
      error = $_.Exception.Message
    }
  }

  if ($evidence.sandbox.available -and $evidence.vm.hypervisorPresent -eq $true) {
    $evidence.status = "READY_FOR_EXPLICIT_DISPOSABLE_RUN_ONLY"
  } else {
    $evidence.status = "BLOCKED_OR_UNKNOWN"
  }
  Save-Evidence
  Write-Host "Windows sandbox preflight: $($evidence.status)"
  Write-Host "Evidence: $evidencePath"
  exit 0
} catch {
  $evidence.status = "BLOCKED_PREFLIGHT_ERROR"
  $evidence.error = $_.Exception.Message
  Save-Evidence
  Write-Host "Windows sandbox preflight: BLOCKED_PREFLIGHT_ERROR"
  Write-Host "Evidence: $evidencePath"
  exit 0
}
