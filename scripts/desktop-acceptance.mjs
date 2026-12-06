import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const command = args.shift();
const SCRIPT_VERSION = "2.0.0";
const MAX_LOG_BYTES = 1024 * 1024;

const fail = (message) => {
  throw new Error(message);
};

const value = (name) => {
  const index = args.indexOf(name);
  if (index < 0 || !args[index + 1] || args[index + 1].startsWith("--")) {
    fail(`Missing ${name}`);
  }
  return args[index + 1];
};

const optional = (name) => {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  if (!args[index + 1] || args[index + 1].startsWith("--")) return true;
  return args[index + 1];
};

const has = (name) => args.includes(name);
const utc = () => new Date().toISOString();
const pnpmCommand = () => (process.platform === "win32" ? "pnpm.cmd" : "pnpm");
const powershellCommand = () => (process.platform === "win32" ? "powershell.exe" : "powershell");
const normalizeRelative = (file) => file.split(path.sep).join("/");
const relativeToRoot = (file) => normalizeRelative(path.relative(root, file));
const truncate = (valueText, limit = 4096) =>
  String(valueText ?? "").length > limit
    ? `${String(valueText).slice(0, limit)}\n...[truncated]`
    : String(valueText ?? "");

function hashFile(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let read;
    do {
      read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read > 0) hash.update(buffer.subarray(0, read));
    } while (read > 0);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function fileMeta(file, label = relativeToRoot(file)) {
  if (!fs.existsSync(file)) return { path: label, exists: false };
  const stat = fs.statSync(file);
  if (!stat.isFile()) fail(`Expected a regular file: ${file}`);
  return {
    path: label,
    exists: true,
    bytes: stat.size,
    sha256: hashFile(file),
    modifiedAt: stat.mtime.toISOString(),
  };
}

function run(commandName, commandArgs, options = {}) {
  let stdoutFd;
  let stderrFd;
  let stdoutPath;
  let stderrPath;
  let result;
  try {
    if (options.logDirectory) {
      fs.mkdirSync(options.logDirectory, { recursive: true });
      stdoutPath = path.join(options.logDirectory, "package.stdout.log");
      stderrPath = path.join(options.logDirectory, "package.stderr.log");
      stdoutFd = fs.openSync(stdoutPath, "wx");
      stderrFd = fs.openSync(stderrPath, "wx");
    }
    result = spawnSync(commandName, commandArgs, {
      cwd: options.cwd ?? root,
      encoding: "utf8",
      windowsHide: true,
      shell:
        options.shell ??
        (process.platform === "win32" && commandName.toLowerCase().endsWith(".cmd")),
      input: options.input,
      ...(stdoutFd === undefined ? {} : { stdio: ["ignore", stdoutFd, stderrFd] }),
      maxBuffer: 16 * 1024 * 1024,
    });
  } finally {
    if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
    if (stderrFd !== undefined) fs.closeSync(stderrFd);
  }
  const exitCode = typeof result.status === "number" ? result.status : null;
  return {
    command: [commandName, ...commandArgs].join(" "),
    argv: [commandName, ...commandArgs],
    exitCode,
    stdout: truncate(stdoutPath ? fs.readFileSync(stdoutPath, "utf8") : result.stdout),
    stderr: truncate(stderrPath ? fs.readFileSync(stderrPath, "utf8") : result.stderr),
    ...(stdoutPath ? { logs: { stdout: fileMeta(stdoutPath), stderr: fileMeta(stderrPath) } } : {}),
    error: result.error ? String(result.error.message ?? result.error) : null,
  };
}

export function currentSourceSnapshot(sourceRoot = root) {
  const snapshotGit = (...parameters) =>
    execFileSync("git", ["-C", sourceRoot, ...parameters], {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    }).trim();
  const trackedFiles = snapshotGit("ls-files", "-z")
    .split("\0")
    .filter(Boolean)
    .map((file) => {
      const absolute = path.join(sourceRoot, file);
      return { path: file, ...fileMeta(absolute, file) };
    });
  const statusText = snapshotGit("status", "--porcelain=v1", "--untracked-files=all");
  const packageJson = fileMeta(path.join(sourceRoot, "package.json"), "package.json");
  const lockfile = fileMeta(path.join(sourceRoot, "pnpm-lock.yaml"), "pnpm-lock.yaml");
  if (!packageJson.exists || !lockfile.exists)
    fail("Root package.json and pnpm-lock.yaml are required");
  const sourceTreeSha256 = crypto
    .createHash("sha256")
    .update(
      JSON.stringify(
        trackedFiles.map(({ path, exists, bytes, sha256 }) => ({ path, exists, bytes, sha256 })),
      ),
    )
    .digest("hex");
  return {
    gitSha: snapshotGit("rev-parse", "HEAD"),
    dirty: Boolean(statusText),
    status: statusText ? statusText.split(/\r?\n/) : [],
    sourceTreeSha256,
    treeHashAlgorithm: "sha256(json(sorted git ls-files {path,exists,bytes,sha256}))",
    packageJson,
    lockfile,
    packageJsonSha256: packageJson.sha256,
    lockfileSha256: lockfile.sha256,
    trackedFiles,
  };
}

function toolchainSnapshot() {
  const node = run(process.execPath, ["--version"]);
  const pnpm = run(pnpmCommand(), ["--version"]);
  const electron = run(pnpmCommand(), [
    "--filter",
    "@ai-workspace/desktop",
    "exec",
    "electron",
    "--version",
  ]);
  for (const tool of [node, pnpm, electron]) {
    if (tool.exitCode !== 0) fail(`Required tool version command failed: ${tool.command}`);
  }
  return {
    node: { ...node, version: node.stdout.trim() },
    pnpm: { ...pnpm, version: pnpm.stdout.trim() },
    electron: {
      ...electron,
      version: electron.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "",
    },
    capturedAt: utc(),
  };
}

function systemSnapshot() {
  return {
    platform: process.platform,
    osVersion: os.version(),
    release: os.release(),
    arch: process.arch,
    hostname: os.hostname(),
    node: process.version,
  };
}

function writeJson(file, data, { overwrite = true } = {}) {
  const target = path.resolve(file);
  if (!overwrite && fs.existsSync(target))
    fail(`Refusing to overwrite existing evidence: ${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, target);
  return target;
}

function readManifest(file) {
  const target = path.resolve(file);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch (error) {
    fail(`Cannot read manifest ${target}: ${error.message}`);
  }
  if (manifest.schemaVersion !== 2)
    fail("Only schemaVersion 2 acceptance manifests are trusted; legacy evidence is recovery-only");
  if (!manifest.source?.before?.gitSha || !manifest.source.before.sourceTreeSha256)
    fail("Manifest lacks a source-before snapshot");
  return manifest;
}

function sourceMatches(before, actual) {
  return (
    before.gitSha === actual.gitSha &&
    before.sourceTreeSha256 === actual.sourceTreeSha256 &&
    before.packageJsonSha256 === actual.packageJsonSha256 &&
    before.lockfileSha256 === actual.lockfileSha256 &&
    before.dirty === actual.dirty &&
    JSON.stringify(before.status ?? []) === JSON.stringify(actual.status ?? [])
  );
}

function assertSource(manifest, expectedSha, requireClean) {
  const actual = currentSourceSnapshot();
  if (manifest.source.before.gitSha !== expectedSha || actual.gitSha !== expectedSha) {
    fail("Source SHA differs from the requested installer source SHA");
  }
  if (!sourceMatches(manifest.source.before, actual)) {
    fail(
      "Source files, package.json, lockfile, or clean-tree state changed since the pre-build snapshot",
    );
  }
  if (requireClean && (actual.dirty || manifest.source.before.dirty))
    fail("Clean source required; refusing to accept a dirty build");
  return actual;
}

function relativeArtifact(relativePath, type) {
  const absolute = path.resolve(root, relativePath);
  const normalized = relativeToRoot(absolute);
  if (normalized.startsWith("../") || normalized === "..")
    fail(`Artifact escapes repository root: ${relativePath}`);
  const meta = fileMeta(absolute, normalized);
  if (!meta.exists) fail(`Required packaged artifact missing: ${normalized}`);
  return { type, name: normalized, ...meta };
}

function releaseSnapshot(releaseDirectory) {
  if (!fs.existsSync(releaseDirectory)) return { exists: false, entries: [], installers: [] };
  const entries = fs
    .readdirSync(releaseDirectory, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
  const installers = entries.filter((entry) => entry.toLowerCase().endsWith(".exe"));
  return {
    exists: true,
    entries,
    installers: installers.map((name) =>
      relativeArtifact(
        path.join(path.relative(root, releaseDirectory), name),
        "nsis-installer-candidate",
      ),
    ),
  };
}

function signatureSnapshot(file) {
  if (process.platform !== "win32") {
    return { status: "NOT_RUN_NON_WINDOWS", command: null, exitCode: null, signer: null };
  }
  const escaped = file.replaceAll("'", "''");
  const script = `$s=Get-AuthenticodeSignature -LiteralPath '${escaped}'; $subject=$null; $thumbprint=$null; if($s.SignerCertificate){$subject=[string]$s.SignerCertificate.Subject; $thumbprint=[string]$s.SignerCertificate.Thumbprint}; [pscustomobject]@{Status=[string]$s.Status; StatusMessage=[string]$s.StatusMessage; Subject=$subject; Thumbprint=$thumbprint} | ConvertTo-Json -Compress`;
  const result = run(powershellCommand(), ["-NoProfile", "-NonInteractive", "-Command", script]);
  let parsed = null;
  if (result.exitCode === 0) {
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      parsed = null;
    }
  }
  return {
    status: parsed?.Status ?? (result.exitCode === 0 ? "UNKNOWN" : "UNAVAILABLE"),
    statusMessage: parsed?.StatusMessage ?? null,
    signer: parsed?.Subject
      ? { subject: parsed.Subject, thumbprint: parsed.Thumbprint ?? null }
      : null,
    command: result.command,
    exitCode: result.exitCode,
    stderr: result.stderr,
  };
}

function packageRecord(
  manifest,
  sourceAfter,
  releaseBefore,
  releaseAfter,
  packageResult,
  startedAt,
  finishedAt,
) {
  if (packageResult.exitCode !== 0)
    fail(`Packaging command failed with exit code ${packageResult.exitCode ?? "unknown"}`);
  if (!releaseAfter.exists || releaseAfter.installers.length !== 1) {
    fail(
      `Expected exactly one new top-level NSIS installer, found ${releaseAfter.installers.length}`,
    );
  }
  const installer = releaseAfter.installers[0];
  const mainExe = relativeArtifact(
    "apps/desktop/release/win-unpacked/EpoCanvas AI Workspace.exe",
    "packaged-main-exe",
  );
  const asar = relativeArtifact(
    "apps/desktop/release/win-unpacked/resources/app.asar",
    "packaged-asar",
  );
  const nativeHelper = relativeArtifact(
    "apps/desktop/release/win-unpacked/resources/app.asar.unpacked/dist/native/epowork-job.exe",
    "production-native-job-helper",
  );
  const forbiddenHelpers = [
    "apps/desktop/release/win-unpacked/resources/app.asar.unpacked/dist/native/epowork-job-test.exe",
    "apps/desktop/release/win-unpacked/resources/app.asar.unpacked/dist/native/epowork-job-probe.exe",
  ];
  const leakedHelpers = forbiddenHelpers.filter((file) => fs.existsSync(path.join(root, file)));
  if (leakedHelpers.length) fail(`Test/probe helper was packaged: ${leakedHelpers.join(", ")}`);
  const beforeNames = new Set(releaseBefore.installers.map((item) => item.name));
  if (beforeNames.has(installer.name))
    fail("Installer existed before this packaging command; refusing to bind an old package");
  const startMs = Date.parse(startedAt);
  for (const artifact of [installer, mainExe, asar]) {
    const modifiedMs = Date.parse(artifact.modifiedAt);
    if (!Number.isFinite(modifiedMs) || modifiedMs < startMs) {
      fail(`Artifact was not modified after packaging started: ${artifact.name}`);
    }
  }
  return {
    schemaVersion: 2,
    scriptVersion: SCRIPT_VERSION,
    kind: "windows-packaged-artifact",
    status: "PASS",
    generatedAt: utc(),
    source: {
      before: manifest.source.before,
      after: sourceAfter,
      gitSha: sourceAfter.gitSha,
      sourceTreeSha256Before: manifest.source.before.sourceTreeSha256,
      sourceTreeSha256After: sourceAfter.sourceTreeSha256,
      cleanBefore: !manifest.source.before.dirty,
      cleanAfter: !sourceAfter.dirty,
      packageJson: sourceAfter.packageJson,
      lockfile: sourceAfter.lockfile,
    },
    toolchain: manifest.toolchain,
    system: systemSnapshot(),
    packaging: {
      command: packageResult.command,
      argv: packageResult.argv,
      exitCode: packageResult.exitCode,
      startedAt,
      finishedAt,
      stdout: packageResult.stdout,
      stderr: packageResult.stderr,
      logs: packageResult.logs,
      releaseBefore,
      releaseAfter,
    },
    artifacts: [
      {
        ...installer,
        type: "nsis-installer",
        signature: signatureSnapshot(path.resolve(root, installer.name)),
      },
      { ...mainExe, signature: signatureSnapshot(path.resolve(root, mainExe.name)) },
      {
        ...asar,
        signature: { status: "NOT_APPLICABLE", command: null, exitCode: null, signer: null },
      },
      { ...nativeHelper, signature: signatureSnapshot(path.resolve(root, nativeHelper.name)) },
    ],
    verification: {
      oldArtifactBinding: "FORBIDDEN",
      sourceOwnership: "ESTABLISHED_ONLY_BY_THIS_PRE_BUILD_AND_POST_BUILD_PAIR",
      liveProviders: "NOT_RUN",
      installedArtifact: "NOT_RUN",
    },
  };
}

export function packagingProcesses() {
  if (process.platform === "win32") {
    const script =
      "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'electron-builder|package:win|electron-builder\\.cjs' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress";
    const result = run(powershellCommand(), ["-NoProfile", "-NonInteractive", "-Command", script]);
    if (result.exitCode !== 0)
      fail("Unable to check Windows packaging processes; refusing to start packaging");
    if (!result.stdout.trim()) return [];
    try {
      const parsed = JSON.parse(result.stdout);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [{ unparsed: result.stdout }];
    }
  }
  const result = run("ps", ["-axo", "pid=,command="]);
  if (result.exitCode !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .filter(
      (line) => /electron-builder|package:win/.test(line) && !line.includes(String(process.pid)),
    )
    .map((line) => ({ commandLine: line.trim() }));
}

function packageWindows() {
  const sourceManifestPath = path.resolve(value("--source-manifest"));
  const output = path.resolve(value("--output"));
  if (fs.existsSync(output)) fail(`Refusing to overwrite existing artifact evidence: ${output}`);
  const manifest = readManifest(sourceManifestPath);
  const sourceBefore = assertSource(manifest, manifest.source.before.gitSha, true);
  if (manifest.kind !== "pre-build-source")
    fail("Package command requires a pre-build-source manifest");
  const releaseDirectory = path.join(root, "apps/desktop/release");
  const releaseBefore = releaseSnapshot(releaseDirectory);
  if (releaseBefore.installers.length || releaseBefore.entries.length) {
    fail(
      "Release output is not empty; refusing duplicate packaging. Do not auto-clean old artifacts; inspect and explicitly clean before retrying.",
    );
  }
  const processes = packagingProcesses();
  if (processes.length)
    fail(
      `Packaging process already running; refusing concurrent packaging: ${JSON.stringify(processes)}`,
    );
  const lockPath = path.join(root, "test-results", ".desktop-package.lock");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let lockFd;
  try {
    lockFd = fs.openSync(lockPath, "wx");
  } catch {
    fail(`Packaging lock already exists: ${lockPath}`);
  }
  const startedAt = utc();
  const pending = {
    schemaVersion: 2,
    scriptVersion: SCRIPT_VERSION,
    kind: "windows-package-attempt",
    status: "IN_PROGRESS",
    generatedAt: utc(),
    source: { before: sourceBefore },
    toolchain: manifest.toolchain,
    system: systemSnapshot(),
    packaging: {
      command: `${pnpmCommand()} package:win`,
      argv: [pnpmCommand(), "package:win"],
      exitCode: null,
      startedAt,
      finishedAt: null,
      releaseBefore,
      releaseAfter: null,
    },
  };
  writeJson(output, pending, { overwrite: false });
  const packageResult = run(pnpmCommand(), ["package:win"], {
    logDirectory: path.dirname(output),
  });
  const finishedAt = utc();
  try {
    const sourceAfter = currentSourceSnapshot();
    const releaseAfter = releaseSnapshot(releaseDirectory);
    const record = {
      schemaVersion: 2,
      scriptVersion: SCRIPT_VERSION,
      kind: "windows-package-attempt",
      status: packageResult.exitCode === 0 ? "PENDING_VALIDATION" : "FAIL",
      generatedAt: utc(),
      source: { before: sourceBefore, after: sourceAfter },
      toolchain: manifest.toolchain,
      system: systemSnapshot(),
      packaging: {
        command: packageResult.command,
        argv: packageResult.argv,
        exitCode: packageResult.exitCode,
        startedAt,
        finishedAt,
        stdout: packageResult.stdout,
        stderr: packageResult.stderr,
        logs: packageResult.logs,
        releaseBefore,
        releaseAfter,
      },
    };
    if (packageResult.exitCode !== 0) {
      writeJson(output, record);
      fail(`Packaging command failed with exit code ${packageResult.exitCode ?? "unknown"}`);
    }
    if (
      sourceAfter.dirty !== sourceBefore.dirty ||
      sourceAfter.sourceTreeSha256 !== sourceBefore.sourceTreeSha256
    ) {
      record.status = "FAIL";
      record.error = "Build changed the source tree or clean state";
      writeJson(output, record);
      fail(record.error);
    }
    const artifactManifest = packageRecord(
      manifest,
      sourceAfter,
      releaseBefore,
      releaseAfter,
      packageResult,
      startedAt,
      finishedAt,
    );
    writeJson(output, artifactManifest);
    console.log(
      JSON.stringify({
        output,
        status: artifactManifest.status,
        sourceSha: artifactManifest.source.gitSha,
      }),
    );
  } finally {
    fs.closeSync(lockFd);
    fs.rmSync(lockPath, { force: true });
  }
}

function sourceCommand() {
  const output = path.resolve(value("--output"));
  const before = currentSourceSnapshot();
  const expected = optional("--expect-source-sha");
  if (expected && before.gitSha !== expected)
    fail("Current checkout does not match expected source SHA");
  if (has("--require-clean") && before.dirty)
    fail("Clean source required; refusing to label a dirty build as the commit");
  const toolchain = toolchainSnapshot();
  const manifest = {
    schemaVersion: 2,
    scriptVersion: SCRIPT_VERSION,
    kind: "pre-build-source",
    status: "PASS",
    createdAt: utc(),
    command: { argv: process.argv.slice(2) },
    source: {
      before,
      gitSha: before.gitSha,
      dirty: before.dirty,
      status: before.status,
      sourceTreeSha256: before.sourceTreeSha256,
      packageJsonSha256: before.packageJsonSha256,
      lockfileSha256: before.lockfileSha256,
    },
    toolchain,
    system: systemSnapshot(),
    expectedBuild: {
      command: "pnpm package:win",
      exitCode: null,
      status: "NOT_RUN_BY_SOURCE_COMMAND",
    },
    coverage: {
      offline: true,
      liveProviders: "NOT_RUN",
      installedArtifact: "NOT_RUN",
      sourceOwnership: "PRE_BUILD_ONLY",
    },
  };
  writeJson(output, manifest, { overwrite: false });
  console.log(
    JSON.stringify({
      output,
      gitSha: before.gitSha,
      dirty: before.dirty,
      sourceTreeSha256: before.sourceTreeSha256,
    }),
  );
}

function artifactCommand() {
  fail(
    "The legacy artifacts command cannot establish a package command or exit code. Run `package --source-manifest ... --output ...`; old packages are recovery-only.",
  );
}

function verifyCommand() {
  const manifest = readManifest(value("--manifest"));
  if (manifest.kind !== "windows-packaged-artifact" || manifest.status !== "PASS")
    fail("Only a PASS windows-packaged-artifact manifest is installable");
  const expectedSha = value("--expect-source-sha");
  const source = assertSource(manifest, expectedSha, has("--require-clean"));
  if (!sourceMatches(manifest.source.after, source)) {
    fail("Current source does not match the post-build source snapshot");
  }
  if (
    manifest.packaging?.exitCode !== 0 ||
    !manifest.packaging.command ||
    !manifest.packaging.startedAt ||
    !manifest.packaging.finishedAt
  ) {
    fail("Manifest lacks a successful, timestamped package command record");
  }
  const installer = path.resolve(value("--installer"));
  const requiredTypes = [
    "nsis-installer",
    "packaged-main-exe",
    "packaged-asar",
    "production-native-job-helper",
  ];
  const types = manifest.artifacts?.map((item) => item.type) ?? [];
  if (
    types.length !== requiredTypes.length ||
    requiredTypes.some((type) => types.filter((candidate) => candidate === type).length !== 1)
  ) {
    fail(
      "Manifest must bind exactly one NSIS installer, packaged EXE, app.asar and production helper",
    );
  }
  const expected = manifest.artifacts.find((item) => item.type === "nsis-installer");
  if (!expected || path.resolve(root, expected.name) !== installer)
    fail("Installer is not the exact NSIS artifact bound by this manifest");
  const expectedNames = new Map([
    ["nsis-installer", relativeToRoot(installer)],
    ["packaged-main-exe", "apps/desktop/release/win-unpacked/EpoCanvas AI Workspace.exe"],
    ["packaged-asar", "apps/desktop/release/win-unpacked/resources/app.asar"],
    [
      "production-native-job-helper",
      "apps/desktop/release/win-unpacked/resources/app.asar.unpacked/dist/native/epowork-job.exe",
    ],
  ]);
  for (const artifact of manifest.artifacts) {
    if (artifact.name !== expectedNames.get(artifact.type))
      fail(`Unexpected artifact path for ${artifact.type}`);
    const actualFile = path.resolve(root, artifact.name);
    const relative = path.relative(root, actualFile);
    if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative))
      fail("Artifact path escapes repository root");
    const actual = fileMeta(actualFile, artifact.name);
    if (!actual.exists || actual.sha256 !== artifact.sha256 || actual.bytes !== artifact.bytes) {
      fail(`Artifact bytes or SHA256 differ from the source manifest: ${artifact.name}`);
    }
  }
  const expectedHash = optional("--expect-installer-sha256");
  if (expectedHash && expected.sha256.toLowerCase() !== String(expectedHash).toLowerCase())
    fail("Installer does not match the explicitly requested SHA256");
  const started = Date.parse(manifest.packaging.startedAt);
  if (Date.parse(expected.modifiedAt) < started)
    fail("Installer predates the recorded package command");
  const forbiddenHelpers = [
    "apps/desktop/release/win-unpacked/resources/app.asar.unpacked/dist/native/epowork-job-test.exe",
    "apps/desktop/release/win-unpacked/resources/app.asar.unpacked/dist/native/epowork-job-probe.exe",
  ];
  if (forbiddenHelpers.some((file) => fs.existsSync(path.join(root, file))))
    fail("Packaged output contains a forbidden test/probe helper");
  console.log(
    JSON.stringify({
      verified: true,
      sourceSha: source.gitSha,
      dirty: source.dirty,
      installerSha256: expected.sha256,
      system: systemSnapshot(),
    }),
  );
}

function walkBounded(start, maxDepth, maxEntries, output, depth = 0) {
  if (output.length >= maxEntries || depth > maxDepth || !fs.existsSync(start)) return;
  let entries;
  try {
    entries = fs.readdirSync(start, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (output.length >= maxEntries) return;
    const absolute = path.join(start, entry.name);
    if (entry.isDirectory()) {
      if (
        ["node_modules", ".git/objects", "dist", "html", "data", "locales"].some((skip) =>
          absolute.includes(`${path.sep}${skip}`),
        )
      )
        continue;
      walkBounded(absolute, maxDepth, maxEntries, output, depth + 1);
    } else if (entry.isFile()) {
      output.push(absolute);
    }
  }
}

function candidateFile(file) {
  const name = path.basename(file);
  return (
    /(?:manifest|provenance|package|build|electron-builder|acceptance|install|setup|exit|result|log)/i.test(
      name,
    ) || /\.(?:exe|asar|zip)$/i.test(name)
  );
}

function extractExitCodes(file) {
  let text;
  try {
    const fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(MAX_LOG_BYTES);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    text = buffer.subarray(0, bytes).toString("utf8");
  } catch {
    return [];
  }
  const matches = [];
  const regexes = [
    /(?:exitCode|exit code|Exit)\s*["']?\s*[:=]?\s*(-?\d+)/g,
    /(?:returned|status)\s+(-?\d+)/gi,
  ];
  for (const regex of regexes) {
    for (const match of text.matchAll(regex)) matches.push(Number(match[1]));
  }
  return [...new Set(matches)];
}

function summarizeCandidate(file, label = relativeToRoot(file)) {
  const summary = {
    path: label,
    ...fileMeta(file, label),
    exitCodesObserved: extractExitCodes(file),
  };
  if (path.extname(file).toLowerCase() === ".json" && fs.statSync(file).size <= MAX_LOG_BYTES) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      summary.manifestFields = {
        schemaVersion: parsed.schemaVersion ?? null,
        kind: parsed.kind ?? null,
        status: parsed.status ?? null,
        sourceSha: parsed.source?.gitSha ?? parsed.source?.before?.gitSha ?? null,
        artifactCount: Array.isArray(parsed.artifacts) ? parsed.artifacts.length : null,
      };
    } catch {
      summary.manifestFields = null;
    }
  }
  return summary;
}

function recoveryCommand() {
  const output = path.resolve(value("--output"));
  const releaseDirectory = path.resolve(
    optional("--release-dir") || path.join(root, "apps/desktop/release"),
  );
  const scanned = [];
  walkBounded(root, 5, 12000, scanned);
  walkBounded(path.join(root, ".git", "logs"), 3, 1000, scanned);
  const candidates = [...new Set(scanned.filter(candidateFile))].sort();
  const localBuildLog = path.join(
    os.homedir(),
    "AppData",
    "Local",
    "Temp",
    "EpoWork-build-session.log",
  );
  const localLogs = fs.existsSync(localBuildLog)
    ? [summarizeCandidate(localBuildLog, "LOCAL_TEMP/EpoWork-build-session.log")]
    : [];
  const exact = [
    [path.join(root, "package.json"), "root-package-json"],
    [path.join(root, "pnpm-lock.yaml"), "root-pnpm-lock"],
    [
      path.join(releaseDirectory, "win-unpacked", "EpoCanvas AI Workspace.exe"),
      "existing-unpacked-exe",
    ],
    [path.join(releaseDirectory, "win-unpacked", "resources", "app.asar"), "existing-app-asar"],
    [
      path.join(root, "apps/desktop/dist/native/epowork-job.exe"),
      "current-production-helper-binary",
    ],
  ];
  const existingFiles = exact.map(([file, type]) => ({ type, ...fileMeta(file) }));
  const evidence = {
    schemaVersion: 1,
    kind: "windows-artifact-recovery-evidence",
    status: "RECOVERY_ONLY_NOT_SOURCE_BOUND",
    generatedAt: utc(),
    command: {
      argv: process.argv.slice(2),
      boundedScan: {
        maxDepth: 5,
        maxEntries: 12000,
        logDepth: 3,
        logEntries: 1000,
        maxReadBytes: MAX_LOG_BYTES,
      },
    },
    system: systemSnapshot(),
    currentSourceObservation: (() => {
      const current = currentSourceSnapshot();
      return {
        gitSha: current.gitSha,
        dirty: current.dirty,
        status: current.status,
        sourceTreeSha256: current.sourceTreeSha256,
      };
    })(),
    artifactSourceBinding: "NOT_ESTABLISHED",
    existingFiles,
    candidateEvidence: candidates.map((file) => summarizeCandidate(file)),
    relatedLocalLogs: localLogs,
    packagingExitCodeEvidence: {
      observedFromPackagingLog: localLogs.some((log) => log.exitCodesObserved.length > 0),
      status: localLogs.some((log) => log.exitCodesObserved.length > 0)
        ? "FOUND_IN_LOG"
        : "NOT_FOUND",
    },
    notes: [
      "Existing unpacked files and legacy manifests are inventory evidence only.",
      "No old package, manifest, or log is upgraded into a successful source-bound artifact record.",
      "Installer, install, uninstall, and live-provider acceptance were not run by this recovery command.",
    ],
  };
  writeJson(output, evidence);
  console.log(
    JSON.stringify({
      output,
      status: evidence.status,
      existingFiles: existingFiles.filter((item) => item.exists).length,
      candidates: candidates.length,
    }),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (command === "source") sourceCommand();
    else if (command === "artifacts") artifactCommand();
    else if (command === "package") packageWindows();
    else if (command === "verify") verifyCommand();
    else if (command === "recover") recoveryCommand();
    else
      fail(
        "Usage: node scripts/desktop-acceptance.mjs source --output FILE [--expect-source-sha SHA] [--require-clean] | package --source-manifest FILE --output FILE | verify --manifest FILE --expect-source-sha SHA --installer EXE [--expect-installer-sha256 HASH] [--require-clean] | recover --output FILE [--release-dir DIR]",
      );
  } catch (error) {
    console.error(`desktop acceptance: ${error.message}`);
    process.exitCode = 1;
  }
}
