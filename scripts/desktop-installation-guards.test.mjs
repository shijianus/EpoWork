import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const fresh = path.join(scripts, "desktop-acceptance.ps1");
const upgrade = path.join(scripts, "desktop-upgrade-acceptance.ps1");
const common = path.join(scripts, "desktop-acceptance-common.ps1");
const windows = { skip: process.platform !== "win32" };
const flags = [
  "RUN_LIVE_PROVIDER_TESTS",
  "RUN_LIVE_OPENAI_TESTS",
  "RUN_LIVE_ANTHROPIC_TESTS",
  "RUN_LIVE_GEMINI_TESTS",
];
const scenarioNames = [
  "fresh-install",
  "visible-install-wizard",
  "default-install-directory",
  "chinese-space-install-path",
  "non-admin-install",
  "real-shortcuts",
  "default-appdata-localappdata",
  "dpapi-restart-rotation",
  "sqlite-integrity",
  "packaged-helper",
  "authorized-build-cancel",
  "interrupted-install-recovery",
  "upgrade-migration",
  "uninstall-retain",
  "reinstall-recovery",
];
const literal = (text) => `'${text.replaceAll("'", "''")}'`;

function temporary(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "epocanvas-installation-guards-"));
  try {
    return run(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function powershell(body, env = process.env, executable = "powershell.exe") {
  // Guard tests never launch an installer, an uninstaller, Electron, or a build.
  // Start from an inert Node environment before invoking any version/temp-root probe.
  const childEnv = { ...env };
  for (const name of Object.keys(childEnv)) {
    if (/^NODE_OPTIONS$|^NODE_PATH$|KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i.test(name))
      delete childEnv[name];
  }
  return spawnSync(
    executable,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(
        `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);\n${body}`,
        "utf16le",
      ).toString("base64"),
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
      env: childEnv,
    },
  );
}

function json(result) {
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim());
}

function assertBlocked(file) {
  const evidence = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  assert.equal(evidence.schemaVersion, 2);
  assert.equal(evidence.scenarioSchemaVersion, 2);
  assert.equal(evidence.status, "BLOCKED");
  assert.equal(evidence.installerStarted, false);
  assert.equal(evidence.liveFlagsApplied, false);
  assert.deepEqual(evidence.liveFlags, Object.fromEntries(flags.map((name) => [name, "0"])));
  assert.deepEqual(
    evidence.scenarios.map((scenario) => scenario.name),
    scenarioNames,
  );
  assert.ok(
    evidence.scenarios.every((scenario) => ["BLOCKED", "MANUAL"].includes(scenario.status)),
  );
  return evidence;
}

test(
  "all installation scripts parse; no process killing or arbitrary installation path interface",
  windows,
  () => {
    const parsed = json(
      powershell(`
$results = @();
foreach ($path in @(${[fresh, upgrade, common].map(literal).join(", ")})) {
  $tokens = $null; $errors = $null;
  $ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors);
  if ($errors.Count) { throw ($errors | Out-String) }
  $commands = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] }, $true) | ForEach-Object { $_.GetCommandName() } | Where-Object { $_ });
  $parameters = @();
  if ($ast.ParamBlock) { $parameters = @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath }) }
  $results += @{ path = $path; commands = $commands; parameters = $parameters };
}
ConvertTo-Json -InputObject $results -Depth 5 -Compress;
`),
    );
    assert.equal(parsed.length, 3);
    for (const entry of parsed) {
      assert.ok(
        !entry.commands.some((name) =>
          /^(?:Stop-Process|taskkill(?:\.exe)?|Invoke-Expression|Restart-Computer)$/i.test(name),
        ),
      );
    }
    assert.ok(
      !parsed[1].parameters.some((name) =>
        /^(?:InstallDirectory|InstallPath|Force|SourceRepository)$/i.test(name),
      ),
    );
    assert.equal(parsed[2].commands.filter((name) => name === "Start-Process").length, 0);
  },
);

for (const [label, executable] of [
  ["Windows PowerShell 5.1", "powershell.exe"],
  ["PowerShell 7", "pwsh.exe"],
]) {
  test(
    `file bindings hash real bytes and fail closed without Get-FileHash (${label})`,
    windows,
    (t) => {
      if (executable === "pwsh.exe") {
        const probe = powershell("$PSVersionTable.PSVersion.Major", process.env, executable);
        if (probe.error?.code === "ENOENT") {
          t.skip("PowerShell 7 is not installed");
          return;
        }
        assert.equal(probe.status, 0, probe.error?.message || probe.stderr);
        assert.ok(Number(probe.stdout.trim()) >= 7);
      }
      temporary((directory) => {
        const fixtures = [
          ["empty.txt", Buffer.alloc(0)],
          ["binary [literal] 空格.bin", Buffer.from([0, 255, 128, 13, 10, 0, 195, 169])],
          ["stream.bin", Buffer.from(Array.from({ length: 1024 * 1024 + 17 }, (_, i) => i % 256))],
        ].map(([name, bytes]) => {
          const file = path.join(directory, name);
          fs.writeFileSync(file, bytes);
          return {
            path: file,
            bytes: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          };
        });
        const target = path.join(directory, "real-directory");
        const junction = path.join(directory, "junction");
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, "owned.txt"), "junction fixture");
        fs.symlinkSync(target, junction, "junction");
        const result = json(
          powershell(
            `
Import-Module Microsoft.PowerShell.Management;
Remove-Module Microsoft.PowerShell.Utility -ErrorAction SilentlyContinue;
Import-Module Microsoft.PowerShell.Utility -Cmdlet ConvertTo-Json;
Remove-Item Function:\\Get-FileHash -ErrorAction SilentlyContinue;
$PSModuleAutoLoadingPreference = 'None';
$env:PSModulePath = ${literal(path.join(directory, "missing-modules"))};
if (Get-Command Get-FileHash -ErrorAction SilentlyContinue) { throw 'Hash command is unexpectedly available' }
. ${literal(common)};
$bindings = @();
foreach ($file in @(${fixtures.map((fixture) => literal(fixture.path)).join(", ")})) {
  $binding = Get-DesktopAcceptanceFile $file;
  Assert-DesktopAcceptanceFile $binding;
  $bindings += $binding;
  $exclusive = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None);
  $exclusive.Dispose();
}
$script:denied = @();
function Assert-Refused([string]$Name, [scriptblock]$Operation) {
  $refused = $false;
  try { & $Operation | Out-Null } catch { $refused = $true }
  if (-not $refused) { throw "Expected refusal: $Name" }
  $script:denied += $Name;
}
Assert-Refused 'missing' { Get-DesktopAcceptanceFile ${literal(path.join(directory, "missing.bin"))} };
Assert-Refused 'directory' { Get-DesktopAcceptanceFile ${literal(directory)} };
Assert-Refused 'reparse-parent' { Get-DesktopAcceptanceFile ${literal(path.join(junction, "owned.txt"))} };
$locked = [IO.File]::Open($bindings[1].path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None);
try { Assert-Refused 'unreadable' { Get-DesktopAcceptanceFile $bindings[1].path } }
finally { $locked.Dispose() }
$exclusive = [IO.File]::Open($bindings[1].path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None);
$exclusive.Dispose();
$changed = [IO.File]::ReadAllBytes($bindings[1].path);
$changed[0] = $changed[0] -bxor 255;
[IO.File]::WriteAllBytes($bindings[1].path, $changed);
Assert-Refused 'same-size-hash-change' { Assert-DesktopAcceptanceFile $bindings[1] };
$wrongSize = @{ path = $bindings[0].path; bytes = 1; sha256 = $bindings[0].sha256 };
Assert-Refused 'size-change' { Assert-DesktopAcceptanceFile $wrongSize };
ConvertTo-Json -InputObject @{ bindings = $bindings; denied = $denied; hashCommandUnavailable = $true; version = $PSVersionTable.PSVersion.ToString() } -Depth 5 -Compress;
`,
            process.env,
            executable,
          ),
        );
        assert.equal(result.hashCommandUnavailable, true);
        assert.deepEqual(
          result.bindings.map((binding) => ({
            ...binding,
            path: fs.realpathSync.native(binding.path),
          })),
          fixtures.map((fixture) => ({ ...fixture, path: fs.realpathSync.native(fixture.path) })),
        );
        for (const binding of result.bindings) assert.match(binding.sha256, /^[a-f0-9]{64}$/);
        assert.deepEqual(result.denied, [
          "missing",
          "directory",
          "reparse-parent",
          "unreadable",
          "same-size-hash-change",
          "size-change",
        ]);
      });
    },
  );
}

test(
  "Playwright leaf and nested JSON suites are traversed with StrictMode enabled",
  windows,
  () => {
    const result = json(
      powershell(`
. ${literal(common)};
Set-StrictMode -Version Latest;
$report = '{"suites":[{"title":"leaf","specs":[{"title":"direct"}]},{"title":"nested","suites":[{"title":"child","specs":[{"title":"inside"}]}]},{"title":"empty"}]}' | ConvertFrom-Json;
$specs = @(Get-DesktopAcceptancePlaywrightCases -Suites @($report.suites));
ConvertTo-Json -InputObject @($specs | ForEach-Object { $_.title }) -Compress;
`),
    );
    assert.deepEqual(result, ["direct", "inside"]);
  },
);

test(
  "fresh requires every explicit install gate and never resolves the nonexistent executable",
  windows,
  () => {
    temporary((directory) => {
      for (const gates of [
        [],
        ["AllowInstall", "ConfirmIsolatedWindowsHost"],
        ["AllowInstall", "ConfirmDisposableHost"],
        ["ConfirmIsolatedWindowsHost", "ConfirmDisposableHost"],
      ]) {
        const output = path.join(directory, `case-${gates.join("-") || "none"}`);
        const result = powershell(`
try {
  & ${literal(fresh)} -Installer ${literal(path.join(directory, "never-run.exe"))} -Manifest ${literal(path.join(directory, "missing.json"))} -ExpectedSourceSha ${literal("a".repeat(40))} -OutputDirectory ${literal(output)} ${gates.map((gate) => `-${gate}`).join(" ")};
  throw 'Expected an explicit-gate refusal';
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 19 }
`);
        assert.equal(result.status, 19);
        const evidence = assertBlocked(path.join(output, "installed-acceptance.json"));
        assert.match(evidence.error, /No installer was run/);
        assert.equal(evidence.uninstallStarted, false);
        assert.equal(evidence.runId, undefined);
      }
    });
  },
);

test(
  "upgrade defaults to refusal and cannot Create without a genuine older artifact",
  windows,
  () => {
    temporary((directory) => {
      for (const [mode, extra] of [
        ["Upgrade", ""],
        ["Create", ""],
        ["Create", "-AllowInstall -ConfirmIsolatedWindowsHost -ConfirmDisposableHost"],
      ]) {
        const output = path.join(directory, `${mode}-${extra ? "missing-baseline" : "no-opt-in"}`);
        const result = powershell(`
try { & ${literal(upgrade)} -Mode ${mode} -OutputDirectory ${literal(output)} ${extra}; throw 'Expected refusal' }
catch { [Console]::Error.WriteLine($_.Exception.Message); exit 19 }
`);
        assert.equal(result.status, 19);
        const evidence = assertBlocked(
          path.join(output, `upgrade-acceptance-${mode.toLowerCase()}.json`),
        );
        assert.match(
          evidence.error,
          extra ? /genuine older installer\/manifest/ : /No installer was run/,
        );
        assert.equal(evidence.ownershipReceipt, undefined);
      }
    });
  },
);

test(
  "offline environment sets all four flags to zero, clears provider inputs, and restores after failure",
  windows,
  () => {
    const result = json(
      powershell(`
. ${literal(common)};
$names = @(${flags.map(literal).join(", ")}, 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'EPOCANVAS_TEST_PROVIDER_URL', 'EPOCANVAS_ACCEPTANCE_EXE');
foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, 'fixture-only-not-real', 'Process') }
$before = Enter-DesktopAcceptanceEnvironment;
try {
  foreach ($name in @(${flags.map(literal).join(", ")})) {
    if ([Environment]::GetEnvironmentVariable($name, 'Process') -ne '0') { throw 'Live flag was not zero' }
  }
  foreach ($name in @('OPENAI_API_KEY', 'OPENAI_BASE_URL', 'EPOCANVAS_TEST_PROVIDER_URL', 'EPOCANVAS_ACCEPTANCE_EXE')) {
    if ([Environment]::GetEnvironmentVariable($name, 'Process')) { throw 'Provider or inherited acceptance input survived' }
  }
  $env:EPOCANVAS_ACCEPTANCE_EXE = 'new-fixture-path';
  try { throw 'intentional-guard-test-failure' } catch { }
} finally { Restore-DesktopAcceptanceEnvironment $before }
foreach ($name in $names) {
  if ([Environment]::GetEnvironmentVariable($name, 'Process') -ne 'fixture-only-not-real') { throw 'Original process environment was not restored' }
}
ConvertTo-Json -InputObject @{ restored = $true; realProviderCalls = 0 } -Compress;
`),
    );
    assert.equal(result.restored, true);
  },
);

test(
  "Node temp spelling survives directory creation and DPAPI receipt round trip with different TEMP/TMP",
  windows,
  () => {
    temporary((directory) => {
      const temp = path.join(directory, "TEMP selection 空格");
      const tmp = path.join(directory, "TMP selection 空格");
      fs.mkdirSync(temp);
      fs.mkdirSync(tmp);
      const env = { ...process.env, TEMP: temp, TMP: tmp };
      delete env.NODE_OPTIONS;
      delete env.NODE_PATH;
      const expected = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          "import os from 'node:os'; process.stdout.write(JSON.stringify(os.tmpdir()));",
        ],
        { encoding: "utf8", windowsHide: true, env },
      );
      assert.equal(expected.status, 0, expected.stderr);
      const nodeTempRoot = JSON.parse(expected.stdout);
      const result = json(
        powershell(
          `
. ${literal(common)};
$roots = Get-DesktopAcceptanceTemporaryRoots;
$pathStages = @{ getFullPath = [IO.Path]::GetFullPath($roots.node); joinPath = (Join-Path $roots.node 'path-probe'); combine = [IO.Path]::Combine($roots.node, 'path-probe') };
# Simulate a distinct .NET root without allowing it to select the operation path.
$roots.dotNet = ${literal(tmp === nodeTempRoot ? temp : tmp)};
$fixtureHost = @{ userSid = 'guard-unit-user'; machineIdentitySha256 = 'guard-unit-host'; computerName = 'guard-unit-computer' };
$freshRun = New-DesktopAcceptanceRun -Kind fresh -HostIdentity $fixtureHost -TemporaryRoot $roots.node;
$upgradeRun = New-DesktopAcceptanceRun -Kind upgrade -HostIdentity $fixtureHost -TemporaryRoot $roots.node;
$probePath = [IO.Path]::Combine($roots.node, ('path-probe-' + [guid]::NewGuid().ToString('N')));
$probeInfo = New-Item -ItemType Directory -Path $probePath -ErrorAction Stop;
$pathStages.newItemFullName = $probeInfo.FullName;
# Inert text files exercise real DPAPI ownership serialization and identity checks.
# This unit fixture is not installer or migration evidence, and runs no executable.
$ownedPath = [IO.Path]::Combine($upgradeRun.root, 'guard-owned.txt');
$dataPath = [IO.Path]::Combine($upgradeRun.userDataDirectory, 'guard-data.txt');
$archiveDirectory = [IO.Path]::Combine($upgradeRun.root, 'baseline-artifacts');
New-Item -ItemType Directory -Path $archiveDirectory -ErrorAction Stop | Out-Null;
$installerFixturePath = [IO.Path]::Combine($archiveDirectory, 'installer-fixture.txt');
$manifestFixturePath = [IO.Path]::Combine($archiveDirectory, 'manifest-fixture.txt');
foreach ($fixturePath in @($ownedPath, $dataPath, $installerFixturePath, $manifestFixturePath)) { [IO.File]::WriteAllText($fixturePath, 'inert guard fixture; no installer ran') }
$owned = Get-DesktopAcceptanceFile $ownedPath;
$data = Get-DesktopAcceptanceFile $dataPath;
$installerFixture = Get-DesktopAcceptanceFile $installerFixturePath;
$manifestFixture = Get-DesktopAcceptanceFile $manifestFixturePath;
$upgradeRun.phase = 'CREATED';
$upgradeRun.installedFiles = @($owned);
$upgradeRun.uninstaller = $owned;
$upgradeRun.dataFiles = @($data);
$upgradeRun.baseline = @{ sourceSha = ('a' * 40); installer = $installerFixture; manifest = $manifestFixture; installerArchive = $installerFixture; manifestArchive = $manifestFixture };
$upgradeRun.history = @(@{ stage = 'CREATE'; installerExitCode = 0; sourceSha = $upgradeRun.baseline.sourceSha; scope = 'UNIT_FIXTURE_ONLY_NO_INSTALLER_RAN' });
$receiptBinding = Write-DesktopUpgradeReceipt -Run $upgradeRun -Create;
$restored = Read-DesktopUpgradeReceipt -Receipt $receiptBinding.path -RunId $upgradeRun.runId -HostIdentity $fixtureHost -TemporaryRoot $roots.node;
ConvertTo-Json -InputObject @{ roots = $roots; pathStages = $pathStages; freshRoot = $freshRun.root; freshDataRoot = $freshRun.userDataDirectory; upgradeRoot = $upgradeRun.root; upgradeDataRoot = $upgradeRun.userDataDirectory; receiptRoot = $restored.root; receiptDataRoot = $restored.userDataDirectory } -Depth 5 -Compress;
`,
          env,
        ),
      );
      const diagnostics = JSON.stringify(result.pathStages);
      assert.equal(result.roots.node, nodeTempRoot, diagnostics);
      assert.equal(result.roots.selectedSource, "node:os.tmpdir()");
      for (const root of [result.freshRoot, result.upgradeRoot, result.receiptRoot]) {
        assert.equal(path.dirname(root), path.resolve(nodeTempRoot), diagnostics);
        assert.equal(path.relative(nodeTempRoot, root).startsWith(".."), false, diagnostics);
      }
      assert.equal(result.receiptRoot, result.upgradeRoot);
      assert.equal(result.receiptDataRoot, result.upgradeDataRoot);
      const containment = json(
        spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dataRoots = JSON.parse(process.argv[1]);
const temporaryRoot = os.tmpdir();
for (const dataRoot of dataRoots) {
  // Match sessionRoot()'s lexical boundary exactly, then create a real session.
  const relative = path.relative(temporaryRoot, dataRoot);
  assert.equal(path.isAbsolute(dataRoot), true);
  assert.equal(relative.startsWith('..') || path.isAbsolute(relative), false, relative);
  assert.equal(fs.statSync(dataRoot).isDirectory(), true);
  const session = fs.mkdtempSync(path.join(dataRoot, '验收 session '));
  assert.equal(path.relative(temporaryRoot, session).startsWith('..'), false);
}
process.stdout.write(JSON.stringify({ temporaryRoot, checked: dataRoots.length }));`,
            JSON.stringify([result.freshDataRoot, result.upgradeDataRoot, result.receiptDataRoot]),
          ],
          { encoding: "utf8", windowsHide: true, env },
        ),
      );
      assert.equal(containment.temporaryRoot, nodeTempRoot);
      assert.equal(containment.checked, 3);
    });
  },
);

test(
  "upgrade guards reject same/lower versions, relabeling, external paths and unsealed ownership",
  windows,
  () => {
    temporary((directory) => {
      const result = json(
        powershell(`
. ${literal(common)};
$old = @{ version = '1.2.3'; sourceDirty = $false; sourceSha = 'old'; sourceTreeSha256 = 'old-tree'; installer = @{ sha256 = 'old-installer' }; artifacts = @(@{ type = 'packaged-main-exe'; sha256 = 'old-exe' }, @{ type = 'packaged-asar'; sha256 = 'old-asar' }) };
$denied = 0;
foreach ($version in @('1.2.3', '1.2.2', '1.2.4-rc.1')) {
  $candidate = @{ version = $version; sourceDirty = $false; sourceSha = 'new'; sourceTreeSha256 = 'new-tree'; installer = @{ sha256 = 'new-installer' }; artifacts = @(@{ type = 'packaged-main-exe'; sha256 = 'new-exe' }, @{ type = 'packaged-asar'; sha256 = 'new-asar' }) };
  try { Assert-DesktopAcceptanceVersionStep $old $candidate } catch { if ($_.Exception.Message -notlike 'BLOCKED:*') { throw }; $denied++ }
}
$candidate.version = '1.2.4'; $candidate.sourceSha = 'old';
try { Assert-DesktopAcceptanceVersionStep $old $candidate } catch { if ($_.Exception.Message -notlike 'BLOCKED:*') { throw }; $denied++ }
$runId = '0123456789abcdef0123456789abcdef';
try { Read-DesktopUpgradeReceipt -Receipt ${literal(path.join(directory, "external.dpapi"))} -RunId $runId -HostIdentity @{} -TemporaryRoot ${literal(directory)} | Out-Null }
catch { if ($_.Exception.Message -notlike 'BLOCKED:*') { throw }; $denied++ }
$isolated = New-DesktopAcceptanceRun -Kind upgrade -HostIdentity @{} -TemporaryRoot ${literal(directory)};
$receipt = Join-Path $isolated.root 'upgrade-owner.dpapi';
[IO.File]::WriteAllBytes($receipt, [byte[]]@(1, 2, 3));
try { Read-DesktopUpgradeReceipt -Receipt $receipt -RunId $isolated.runId -HostIdentity @{} -TemporaryRoot ${literal(directory)} | Out-Null }
catch { if ($_.Exception.Message -notlike 'BLOCKED:*') { throw }; $denied++ }
ConvertTo-Json -InputObject @{ denied = $denied; installerExecutions = 0 } -Compress;
`),
      );
      assert.equal(result.denied, 6);
    });
  },
);

test(
  "Get-DesktopAcceptanceToolchain selects the leading PATH node and pnpm.cmd when multiple installations exist",
  windows,
  () => {
    temporary((directory) => {
      const firstBin = path.join(directory, "first toolcache 空格");
      const secondBin = path.join(directory, "second system bin");
      fs.mkdirSync(firstBin);
      fs.mkdirSync(secondBin);
      const realNode = process.execPath;
      // Copy node.exe or wrap via cmd? Get-Command -CommandType Application matches .exe/.cmd/.bat.
      // Create two distinct node.cmd / pnpm.cmd pairs plus verify node resolution when two directories provide matching executables.
      const realNodeDir = path.dirname(realNode);
      fs.copyFileSync(realNode, path.join(firstBin, "node.exe"));
      fs.writeFileSync(
        path.join(firstBin, "pnpm.cmd"),
        "@echo off\r\necho 10.34.5\r\nexit /b 0\r\n",
        "ascii",
      );
      fs.writeFileSync(
        path.join(secondBin, "pnpm.cmd"),
        "@echo off\r\necho 9.0.0-shadowed\r\nexit /b 1\r\n",
        "ascii",
      );
      const env = {
        ...process.env,
        PATH: [firstBin, realNodeDir, secondBin, process.env.PATH ?? ""].filter(Boolean).join(";"),
      };
      const result = json(
        powershell(
          `
. ${literal(common)};
$nodeHits = @(Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -ExpandProperty Source);
$pnpmHits = @(Get-Command pnpm.cmd -CommandType Application -ErrorAction Stop | Select-Object -ExpandProperty Source);
$toolchain = Get-DesktopAcceptanceToolchain ${literal(path.resolve(scripts, ".."))};
ConvertTo-Json -InputObject @{ nodeHits = $nodeHits; pnpmHits = $pnpmHits; toolchain = $toolchain } -Depth 5 -Compress;
`,
          env,
        ),
      );
      assert.ok(
        result.nodeHits.length >= 2,
        `Expected >=2 node PATH hits, got ${result.nodeHits.length}`,
      );
      assert.ok(
        result.pnpmHits.length >= 2,
        `Expected >=2 pnpm.cmd PATH hits, got ${result.pnpmHits.length}`,
      );
      assert.equal(
        fs.realpathSync.native(result.toolchain.node.path),
        fs.realpathSync.native(path.join(firstBin, "node.exe")),
      );
      assert.equal(result.toolchain.node.version, process.version);
      assert.equal(
        fs.realpathSync.native(result.toolchain.pnpm.path),
        fs.realpathSync.native(path.join(firstBin, "pnpm.cmd")),
      );
      assert.equal(result.toolchain.pnpm.version, "10.34.5");
    });
  },
);

test(
  "packaged EXE ProductVersion binds major.minor.patch and allows only a numeric build field",
  windows,
  () => {
    // A Windows system file carries the same four-field form electron-builder writes for the
    // packaged EXE (major.minor.patch.build). No build, installer or Electron is run.
    const systemFile = ["notepad.exe", "whoami.exe", "cmd.exe", "winver.exe"]
      .map((name) => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", name))
      .find((file) => fs.existsSync(file));
    assert.ok(systemFile, "No Windows system executable is available as a version fixture");
    const result = json(
      powershell(`
. ${literal(common)};
$observed = [string][Diagnostics.FileVersionInfo]::GetVersionInfo(${literal(systemFile)}).ProductVersion
if ($observed -cnotmatch '^(\\d+)\\.(\\d+)\\.(\\d+)\\.(\\d+)$') { throw "Unexpected system ProductVersion: $observed" }
$major = $Matches[1]; $minor = $Matches[2]; $patch = $Matches[3]; $build = $Matches[4]
$systemSource = '{0}.{1}.{2}' -f $major, $minor, $patch
$accepted = 0; $denied = 0
if ((Assert-DesktopAcceptanceProductVersion -ProductVersion $observed -Version $systemSource) -cne $observed) { throw 'Observed ProductVersion was not returned' }
$accepted++
foreach ($productVersion in @('0.1.0', '0.1.0.0', '0.1.0.7')) {
  if ((Assert-DesktopAcceptanceProductVersion -ProductVersion $productVersion -Version '0.1.0') -cne $productVersion) { throw 'Matching ProductVersion was not returned' }
  $accepted++
}
foreach ($productVersion in @('', '0.1', '0.1.1', '0.2.0', '1.0.0', '00.1.0', '0.1.00', '0.1.0.0.0', '0.1.0.00', '0.1.0.01', '0.1.0.-1', '0.1.0+1', '0.1.0-beta', '0.1.0.0-beta', '0.1.0rc1', '0.1.0 ', ' 0.1.0', '0.1.0.0 ')) {
  try { $null = Assert-DesktopAcceptanceProductVersion -ProductVersion $productVersion -Version '0.1.0' } catch { if ($_.Exception.Message -notlike 'BLOCKED:*') { throw }; $denied++ }
}
foreach ($source in @('0.1', '0.1.0-rc.1', 'v0.1.0', '00.1.0', '0.1.0.0', '')) {
  try { $null = Assert-DesktopAcceptanceProductVersion -ProductVersion $source -Version $source } catch { if ($_.Exception.Message -notlike 'BLOCKED:*') { throw }; $denied++ }
}
$nextPatch = '{0}.{1}.{2}' -f $major, $minor, ([int]$patch + 1)
$nextMajor = '{0}.{1}.{2}' -f ([int]$major + 1), $minor, $patch
$fullVersion = '{0}.{1}.{2}.{3}' -f $major, $minor, $patch, $build
foreach ($other in @($nextPatch, $nextMajor, $fullVersion)) {
  try { $null = Assert-DesktopAcceptanceProductVersion -ProductVersion $observed -Version $other } catch { if ($_.Exception.Message -notlike 'BLOCKED:*') { throw }; $denied++ }
}
ConvertTo-Json -InputObject @{ observed = $observed; systemSource = $systemSource; accepted = $accepted; denied = $denied } -Compress;
`),
    );
    assert.match(result.observed, /^\d+\.\d+\.\d+\.\d+$/);
    assert.equal(result.systemSource, result.observed.split(".").slice(0, 3).join("."));
    assert.equal(result.accepted, 4);
    assert.equal(result.denied, 27);
  },
);

for (const [label, executable] of [
  ["Windows PowerShell 5.1", "powershell.exe"],
  ["PowerShell 7", "pwsh.exe"],
]) {
  test(
    `owned shortcut identity survives 8.3 aliases and non-ANSI paths and still rejects foreign targets (${label})`,
    windows,
    (t) => {
      if (executable === "pwsh.exe") {
        const probe = powershell("$PSVersionTable.PSVersion.Major", process.env, executable);
        if (probe.error?.code === "ENOENT") {
          t.skip("PowerShell 7 is not installed");
          return;
        }
        assert.equal(probe.status, 0, probe.error?.message || probe.stderr);
        assert.ok(Number(probe.stdout.trim()) >= 7);
      }
      temporary((directory) => {
        const result = json(
          powershell(
            `
. ${literal(common)};
$install = Join-Path ${literal(directory)} 'isolated install 独立安装 含空格 हिन्दी'
$other = Join-Path ${literal(directory)} 'another installation'
foreach ($created in @($install, $other)) { New-Item -ItemType Directory -Path $created -Force | Out-Null }
$exe = Join-Path $install 'EpoCanvas AI Workspace.exe'
[IO.File]::WriteAllBytes($exe, [byte[]]@(1, 2, 3))
[IO.File]::WriteAllBytes((Join-Path $install 'Uninstall EpoCanvas AI Workspace.exe'), [byte[]]@(4, 5, 6))
$foreignExe = Join-Path $other 'EpoCanvas AI Workspace.exe'
[IO.File]::WriteAllBytes($foreignExe, [byte[]]@(1, 2, 3))
$fso = New-Object -ComObject Scripting.FileSystemObject
# The run and its registration keep the short spelling of the temporary root, as on a hosted runner.
$shortInstall = $fso.GetFolder($install).ShortPath
$shell = New-Object -ComObject WScript.Shell
$ownedLink = Join-Path ${literal(directory)} 'EpoCanvas AI Workspace.lnk'
$foreignLink = Join-Path ${literal(directory)} 'EpoCanvas AI Workspace (foreign).lnk'
$shortcut = $shell.CreateShortcut($ownedLink); $shortcut.TargetPath = $fso.GetFile($exe).ShortPath; $shortcut.Save()
$shortcut = $shell.CreateShortcut($foreignLink); $shortcut.TargetPath = $foreignExe; $shortcut.Save()
$shortUninstaller = Join-Path $shortInstall 'Uninstall EpoCanvas AI Workspace.exe'
$run = @{ installDirectory = $shortInstall; uninstaller = @{ path = $shortUninstaller } }
$registration = @{ uninstallString = '"' + $shortUninstaller + '" /currentuser'; installLocation = $shortInstall }
$footprints = @{ defaultDirectories = @(); registrations = @($registration); shortcuts = @(@{ path = $ownedLink }) }
Assert-DesktopAcceptanceOwnedFootprints $footprints $run
$readBack = $shell.CreateShortcut($ownedLink).TargetPath
$identity = Get-DesktopAcceptanceFileIdentity $exe
$denied = 0
$footprints.shortcuts = @(@{ path = $foreignLink })
try { $null = Assert-DesktopAcceptanceOwnedFootprints $footprints $run } catch { if ($_.Exception.Message -notlike 'BLOCKED:*') { throw }; $denied++ }
foreach ($missing in @((Join-Path $install 'missing.exe'), (Join-Path $install '..\\missing.exe'), '', $install)) {
  try { $null = Get-DesktopAcceptanceFileIdentity $missing } catch { if ($_.Exception.Message -notlike 'BLOCKED:*') { throw }; $denied++ }
}
# Encoding.Default is always UTF-8 on .NET Core; the system ANSI code page decides what WScript.Shell loses.
Import-DesktopAcceptanceInterop
$ansiCodePage = [EpoCanvas.Acceptance.NativeMethods]::GetACP()
ConvertTo-Json -InputObject @{ shortInstall = $shortInstall; identity = $identity; ansiReaderTarget = $readBack; ansiCodePage = $ansiCodePage; exe = $exe; denied = $denied; version = $PSVersionTable.PSVersion.ToString() } -Compress;
`,
            process.env,
            executable,
          ),
        );
        const canonical = fs.realpathSync.native(result.exe);
        const fold = (value) => value.toLowerCase();
        // The fixture is only meaningful when the short spelling differs from the long one.
        assert.notEqual(
          fold(result.shortInstall),
          fold(canonical.slice(0, -"\\EpoCanvas AI Workspace.exe".length)),
        );
        assert.equal(fold(result.identity), fold(canonical));
        // Documents the defect this covers: WScript.Shell loses every character outside the
        // system ANSI code page, unless that code page is already UTF-8.
        assert.equal(result.ansiReaderTarget.includes("?"), result.ansiCodePage !== 65001);
        assert.equal(result.denied, 5);
      });
    },
  );
}
