import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// This command measures bytes. The existing desktop-acceptance.mjs verify command
// remains the build-machine check of the actual Git working tree and four artifacts.
const RELEASE = "apps/desktop/release/";
const UNPACKED = `${RELEASE}win-unpacked/`;
const TYPES = [
  "nsis-installer",
  "packaged-main-exe",
  "packaged-asar",
  "production-native-job-helper",
];
const INSTALLED_PATHS = [
  "EpoCanvas AI Workspace.exe",
  "resources/app.asar",
  "resources/app.asar.unpacked/dist/native/epowork-job.exe",
];
const INSTALLER_PATTERN =
  /^apps\/desktop\/release\/EpoCanvas AI Workspace Setup (?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})(?:-(?:alpha|beta|rc)\.(?:0|[1-9]\d{0,5}))?\.exe$/;
const FORBIDDEN_HELPERS = ["epowork-job-test.exe", "epowork-job-probe.exe"];
const MANIFEST_LIMIT = 16 * 1024 * 1024;
const COVERAGE = Object.freeze({
  sourceSnapshot: "NOT_INCLUDED",
  sourceRebuild: "NOT_RUN",
  buildMachineVerification: "NOT_RUN",
  installedExecution: "NOT_RUN",
  authenticode: "NOT_VERIFIED",
  liveProviders: "NOT_RUN",
});
export const EXPORT_FILES = Object.freeze([
  "artifact-manifest.json",
  "verification-result.json",
  "evidence-summary.json",
]);

class VerificationError extends Error {}
const reject = (message) => {
  throw new VerificationError(message);
};
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const jsonBytes = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

function hashPin(value, label) {
  if (typeof value !== "string" || !/^[a-f\d]{64}$/i.test(value))
    reject(`${label} must be an explicit SHA-256`);
  return value.toLowerCase();
}

function sourcePin(value) {
  if (typeof value !== "string" || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value))
    reject("Expected source must be a full Git commit ID");
  return value.toLowerCase();
}

function exactKeys(value, keys) {
  if (
    !record(value) ||
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    reject("Independent manifest contains missing or unapproved fields");
  }
}

function portableRelative(value) {
  if (
    typeof value !== "string" ||
    value.length > 240 ||
    !/^[A-Za-z0-9 ./_-]+$/.test(value) ||
    value.split("/").some((part) => !part || part === "." || part === ".." || /[. ]$/.test(part))
  ) {
    reject("Artifact path must be a canonical relative path");
  }
  return value;
}

function directory(input) {
  if (typeof input !== "string" || !input) reject("An explicit directory is required");
  const absolute = path.resolve(input);
  // Check ancestors too: a directory junction must not bypass the root boundary.
  let current = absolute;
  for (;;) {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      reject("Directories must be real directories without symlinks or junctions");
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return absolute;
}

function regularFile(input) {
  if (typeof input !== "string" || !input) reject("An explicit file is required");
  const absolute = path.resolve(input);
  directory(path.dirname(absolute));
  const stat = fs.lstatSync(absolute);
  if (stat.isSymbolicLink() || !stat.isFile()) reject("Expected a regular file without symlinks");
  return absolute;
}

function boundedFile(root, relative) {
  portableRelative(relative);
  const absolute = path.resolve(root, ...relative.split("/"));
  const back = path.relative(root, absolute);
  if (back === ".." || back.startsWith(`..${path.sep}`) || path.isAbsolute(back))
    reject("Artifact path escapes its root");
  return regularFile(absolute);
}

function sameFile(left, right) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function measure(input, { collect = false } = {}) {
  const file = regularFile(input);
  const initial = fs.lstatSync(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || !sameFile(initial, before)) reject("File changed before verification");
    if (!Number.isSafeInteger(before.size) || before.size <= 0)
      reject("Verified files must have a positive safe-integer size");
    if (collect && before.size > MANIFEST_LIMIT) reject("Manifest exceeds the size limit");
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      bytes += count;
      if (bytes > before.size || (collect && bytes > MANIFEST_LIMIT))
        reject("File changed during verification");
      hash.update(buffer.subarray(0, count));
      if (collect) chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    if (
      bytes !== before.size ||
      !sameFile(before, fs.fstatSync(fd)) ||
      !sameFile(before, fs.lstatSync(regularFile(file)))
    ) {
      reject("File changed during verification");
    }
    return {
      bytes,
      sha256: hash.digest("hex"),
      ...(collect ? { data: Buffer.concat(chunks) } : {}),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function canonicalSource(source) {
  if (!record(source)) reject("Manifest lacks source identity");
  return {
    gitSha: sourcePin(source.gitSha),
    sourceTreeSha256: hashPin(source.sourceTreeSha256, "Source tree hash"),
    packageJsonSha256: hashPin(source.packageJsonSha256, "Package hash"),
    lockfileSha256: hashPin(source.lockfileSha256, "Lockfile hash"),
  };
}

function timestamp(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    reject("Manifest has an invalid package timestamp");
  }
  return Date.parse(value);
}

function canonicalArtifacts(artifacts, original) {
  if (!Array.isArray(artifacts) || artifacts.length !== TYPES.length)
    reject("Manifest must contain exactly four required artifacts");
  const byType = new Map();
  const paths = new Set();
  for (const artifact of artifacts) {
    if (!record(artifact) || !TYPES.includes(artifact.type) || byType.has(artifact.type))
      reject("Manifest contains a duplicate or unknown artifact type");
    if (!original) exactKeys(artifact, ["type", "path", "bytes", "sha256"]);
    const name = portableRelative(artifact.path);
    if (original && (artifact.name !== name || artifact.exists !== true))
      reject("Original artifact name, path or existence is inconsistent");
    const expected =
      artifact.type === TYPES[0]
        ? INSTALLER_PATTERN.test(name)
        : name === `${UNPACKED}${INSTALLED_PATHS[TYPES.indexOf(artifact.type) - 1]}`;
    if (!expected) reject("Unexpected fixed artifact path");
    if (paths.has(name.toLowerCase())) reject("Manifest contains a duplicate artifact path");
    paths.add(name.toLowerCase());
    if (!Number.isSafeInteger(artifact.bytes) || artifact.bytes <= 0)
      reject("Artifact size must be a positive safe integer");
    byType.set(artifact.type, {
      type: artifact.type,
      path: name,
      bytes: artifact.bytes,
      sha256: hashPin(artifact.sha256, "Artifact hash"),
    });
  }
  return TYPES.map((type) => byType.get(type));
}

function parseManifest(manifest, inputHash) {
  if (!record(manifest)) reject("Manifest must be an object");
  const original = manifest.schemaVersion === 2 && manifest.kind === "windows-packaged-artifact";
  let source;
  if (original) {
    if (manifest.status !== "PASS") reject("Original package manifest must be PASS");
    const before = manifest.source?.before;
    const after = manifest.source?.after;
    source = canonicalSource(before);
    if (
      JSON.stringify(source) !== JSON.stringify(canonicalSource(after)) ||
      manifest.source.gitSha !== source.gitSha ||
      before.dirty !== false ||
      after.dirty !== false ||
      !Array.isArray(before.status) ||
      before.status.length !== 0 ||
      !Array.isArray(after.status) ||
      after.status.length !== 0 ||
      manifest.source.cleanBefore !== true ||
      manifest.source.cleanAfter !== true ||
      manifest.source.sourceTreeSha256Before !== source.sourceTreeSha256 ||
      manifest.source.sourceTreeSha256After !== source.sourceTreeSha256
    ) {
      reject("Recorded pre-build and post-build source identities are inconsistent or dirty");
    }
    if (
      manifest.packaging?.exitCode !== 0 ||
      !["pnpm package:win", "pnpm.cmd package:win"].includes(manifest.packaging.command)
    ) {
      reject("Original manifest lacks a successful package command record");
    }
    const start = timestamp(manifest.packaging.startedAt);
    const finish = timestamp(manifest.packaging.finishedAt);
    if (finish < start) reject("Package timestamps are reversed");
    // These are recorded assertions, not an independent reproduction of the build.
    for (const artifact of Array.isArray(manifest.artifacts) ? manifest.artifacts : []) {
      if (TYPES.slice(0, 3).includes(artifact?.type)) {
        const modified = timestamp(artifact.modifiedAt);
        if (modified < start || modified > finish)
          reject("Artifact timestamp is outside packaging");
      }
    }
  } else {
    exactKeys(manifest, [
      "schemaVersion",
      "kind",
      "scope",
      "source",
      "upstreamManifestSha256",
      "artifacts",
    ]);
    if (
      manifest.schemaVersion !== 1 ||
      manifest.kind !== "desktop-independent-artifacts" ||
      manifest.scope !== "artifact-integrity-only"
    ) {
      reject("Unsupported independent manifest schema or scope");
    }
    exactKeys(manifest.source, [
      "gitSha",
      "sourceTreeSha256",
      "packageJsonSha256",
      "lockfileSha256",
    ]);
    source = canonicalSource(manifest.source);
  }
  return {
    schemaVersion: 1,
    kind: "desktop-independent-artifacts",
    scope: "artifact-integrity-only",
    source,
    upstreamManifestSha256: original
      ? inputHash
      : hashPin(manifest.upstreamManifestSha256, "Upstream manifest hash"),
    artifacts: canonicalArtifacts(manifest.artifacts, original),
  };
}

function noForbiddenHelpers(root, prefix) {
  const helperDirectory = path.dirname(boundedFile(root, `${prefix}${INSTALLED_PATHS[2]}`));
  if (
    fs.readdirSync(helperDirectory).some((name) => FORBIDDEN_HELPERS.includes(name.toLowerCase()))
  ) {
    reject("Artifact output contains a forbidden test/probe helper");
  }
}

function checkArtifact(root, artifact, relative = artifact.path) {
  const actual = measure(boundedFile(root, relative));
  if (actual.bytes !== artifact.bytes || actual.sha256 !== artifact.sha256)
    reject(`Artifact size or SHA-256 mismatch for ${artifact.type}`);
  return { type: artifact.type, path: relative, bytes: actual.bytes, sha256: actual.sha256 };
}

function verifiedEvidence(options) {
  const expectedSource = sourcePin(options.expectSourceSha);
  const expectedInstaller = hashPin(options.expectInstallerSha256, "Expected installer hash");
  const expectedManifest = hashPin(options.expectManifestSha256, "Expected manifest hash");
  const input = measure(options.manifest, { collect: true });
  if (input.sha256 !== expectedManifest) reject("Manifest SHA-256 does not match the explicit pin");
  let parsed;
  try {
    parsed = JSON.parse(input.data.toString("utf8"));
  } catch {
    reject("Manifest is not valid JSON");
  }
  const manifest = parseManifest(parsed, input.sha256);
  if (manifest.source.gitSha !== expectedSource)
    reject("Source ID does not match the explicit pin");
  if (manifest.artifacts[0].sha256 !== expectedInstaller)
    reject("Installer SHA-256 does not match the explicit pin");
  const root = directory(options.artifactRoot);
  const artifacts = manifest.artifacts.map((artifact) => checkArtifact(root, artifact));
  noForbiddenHelpers(root, UNPACKED);
  let installedFiles = [];
  if (options.installedRoot !== undefined) {
    const installed = directory(options.installedRoot);
    installedFiles = manifest.artifacts
      .slice(1)
      .map((artifact, index) => checkArtifact(installed, artifact, INSTALLED_PATHS[index]));
    noForbiddenHelpers(installed, "");
  }
  return {
    manifest,
    result: {
      schemaVersion: 1,
      kind: "desktop-independent-verification",
      status: "PASS",
      scope:
        options.installedRoot === undefined
          ? "artifact-integrity-only"
          : "artifact-and-installed-file-integrity-only",
      sourceSha: expectedSource,
      sourceProvenance: "DECLARED_BY_PINNED_MANIFEST_NOT_REBUILT",
      manifestSha256: input.sha256,
      installerSha256: expectedInstaller,
      artifacts,
      installedFiles,
      coverage: { ...COVERAGE },
    },
  };
}

export function verifyArtifacts(options) {
  return verifiedEvidence(options).result;
}

export function verifyDownload(options) {
  const expected = hashPin(options.expectInstallerSha256, "Expected installer hash");
  const actual = measure(options.installer);
  if (actual.sha256 !== expected) reject("Downloaded installer SHA-256 mismatch");
  return {
    schemaVersion: 1,
    kind: "desktop-download-integrity",
    status: "PASS",
    scope: "download-sha256-only",
    bytes: actual.bytes,
    sha256: actual.sha256,
    sourceProvenance: "NOT_VERIFIED",
    coverage: { ...COVERAGE },
  };
}

function reportSummary(file, summarize, tolerant) {
  if (file === undefined) return { status: "NOT_PROVIDED" };
  try {
    const measured = measure(file, { collect: true });
    const report = JSON.parse(measured.data.toString("utf8").replace(/^\uFEFF/, ""));
    return {
      ...summarize(report),
      reportSha256: measured.sha256,
      verification: "REPORT_SUMMARY_ONLY",
    };
  } catch (error) {
    if (error.code === "ENOENT") return { status: "NOT_FOUND" };
    if (tolerant) return { status: "INVALID" };
    reject("Acceptance report is invalid or inconsistent; no public evidence exported");
  }
}

const LEGACY_SCENARIOS = [
  "fresh-install",
  "chinese-space-install-path",
  "first-launch",
  "dpapi-restart",
  "sqlite",
  "project",
  "upgrade-retain",
  "uninstall-retain",
  "failure-recovery",
];
const FRESH_SCENARIOS = [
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
const SCENARIO_STATUSES = [
  "PASS",
  "FAIL",
  "BLOCKED",
  "NOT_RUN",
  "NOT_SEPARATELY_ASSERTED",
  "MANUAL_REQUIRED",
  "PASS_AS_PLAYWRIGHT_SUITE",
  "BLOCKED_REQUIRES_AllowUninstall",
];

function freshScenarioCounts(scenarios) {
  const counts = { PASS: 0, FAIL: 0, BLOCKED: 0, MANUAL: 0 };
  for (const entry of scenarios) counts[entry.status] += 1;
  const status = ["FAIL", "BLOCKED", "MANUAL"].find((value) => counts[value] > 0) ?? "PASS";
  return { status, total: scenarios.length, counts };
}

function scenarioSummary(report) {
  const modern = report.scenarioSchemaVersion === 2;
  const names = modern ? FRESH_SCENARIOS : LEGACY_SCENARIOS;
  // These four fresh statuses are the actual ValidateSet in desktop-acceptance-common.ps1.
  const statuses = modern ? ["PASS", "FAIL", "BLOCKED", "MANUAL"] : SCENARIO_STATUSES;
  if (
    (report.scenarioSchemaVersion !== undefined && !modern) ||
    !Array.isArray(report.scenarios) ||
    report.scenarios.length !== names.length
  ) {
    reject("Unsupported installed acceptance scenario schema");
  }
  const byName = new Map();
  for (const entry of report.scenarios) {
    if (
      !record(entry) ||
      !names.includes(entry.name) ||
      !statuses.includes(entry.status) ||
      byName.has(entry.name)
    ) {
      reject("Unapproved or duplicate installed acceptance scenario");
    }
    byName.set(entry.name, { name: entry.name, status: entry.status });
  }
  const scenarios = names.map((name) => byName.get(name));
  if (modern) {
    const actual = freshScenarioCounts(scenarios);
    const declared = report.scenarioSummary;
    exactKeys(declared?.counts, ["PASS", "FAIL", "BLOCKED", "MANUAL"]);
    if (
      declared.status !== actual.status ||
      declared.total !== actual.total ||
      Object.keys(actual.counts).some((key) => declared.counts[key] !== actual.counts[key])
    ) {
      reject("Fresh scenario summary disagrees with its fifteen scenarios");
    }
  }
  return scenarios;
}

function installedPlaywrightSummary(binding) {
  if (!record(binding) || typeof binding.path !== "string" || !path.isAbsolute(binding.path))
    reject("Fresh acceptance lacks a bound installed Playwright report");
  const expectedHash = hashPin(binding.sha256, "Installed Playwright report hash");
  const measured = measure(binding.path, { collect: true });
  if (measured.bytes !== binding.bytes || measured.sha256 !== expectedHash)
    reject("Installed Playwright report bytes differ from its binding");
  const report = JSON.parse(measured.data.toString("utf8").replace(/^\uFEFF/, ""));
  const project = "installed-artifact-offline-core";
  if (
    !record(report.stats) ||
    report.stats.expected !== 3 ||
    ![2, 6, 9].includes(report.stats.skipped) ||
    report.stats.unexpected !== 0 ||
    report.stats.flaky !== 0 ||
    report.config?.workers !== 1 ||
    report.config?.projects?.length !== 1 ||
    report.config.projects[0].name !== project ||
    report.config.projects[0].retries !== 0 ||
    !Array.isArray(report.errors) ||
    report.errors.length !== 0 ||
    !Array.isArray(report.suites)
  ) {
    reject(
      "Installed Playwright report must record three passes and a complete set of blocked provider gates without retries",
    );
  }
  const specs = [];
  const visit = (suite) => {
    if (!record(suite)) reject("Invalid installed Playwright suite");
    for (const spec of suite.specs ?? []) {
      if (!record(spec) || !Array.isArray(spec.tests) || spec.tests.length !== 1)
        reject("Invalid installed Playwright spec");
      specs.push(spec);
    }
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const suite of report.suites) visit(suite);
  if (specs.length !== 3 + report.stats.skipped)
    reject(
      "Installed Playwright report must contain three core tests and a complete provider matrix",
    );
  let passed = 0;
  let skipped = 0;
  for (const spec of specs) {
    const entry = spec.tests[0];
    if (
      entry?.projectName !== project ||
      !Array.isArray(entry.results) ||
      entry.results.length !== 1 ||
      entry.results[0]?.retry !== 0
    ) {
      reject("Installed Playwright test must run exactly once in the installed project");
    }
    if (
      entry.status === "expected" &&
      entry.expectedStatus === "passed" &&
      entry.results[0].status === "passed"
    ) {
      passed += 1;
    } else if (
      entry.status === "skipped" &&
      entry.expectedStatus === "skipped" &&
      entry.results[0].status === "skipped"
    ) {
      skipped += 1;
    } else {
      reject("Installed Playwright test did not pass or skip as declared");
    }
  }
  const requirements = [
    [
      "CLOSE-R2-D/G1/G2:",
      ["packaged-runtime-read-only", "packaged-sqlite-integrity", "packaged-system-vault"],
    ],
    ["CLOSE-R2-D/G4/G8:", ["native-execution-authorization", "packaged-project-persistence"]],
    [
      "CLOSE-R2-D/G7:",
      [
        "native-execution-authorization",
        "packaged-running-helper-identity",
        "packaged-cancellation-process-evidence",
      ],
    ],
  ];
  for (const [prefix, attachments] of requirements) {
    const matches = specs.filter(
      (spec) => typeof spec.title === "string" && spec.title.startsWith(prefix),
    );
    if (matches.length !== 1 || matches[0].tests[0].status !== "expected")
      reject("Installed Playwright report lacks a required passing core test");
    const actual = matches[0].tests[0].results[0].attachments;
    if (
      !Array.isArray(actual) ||
      attachments.some((name) => !actual.some((entry) => entry?.name === name))
    )
      reject("Installed Playwright core test lacks required evidence attachments");
  }
  if (passed !== 3 || skipped !== report.stats.skipped)
    reject("Installed Playwright counters disagree with results");
  if (skipped === 9) {
    for (const provider of ["openai", "anthropic", "google"])
      for (const stage of ["NATIVE", "CHAT", "WORK"]) {
        const title = `CLOSE-R3B/${provider}/${stage}: manual evidence consistency`;
        const matches = specs.filter((spec) => spec.title === title);
        if (matches.length !== 1 || matches[0].tests[0].status !== "skipped")
          reject("Installed Playwright report lacks an independent blocked provider stage");
        const entry = matches[0].tests[0];
        if (
          !Array.isArray(entry.annotations) ||
          !entry.annotations.some(
            (annotation) =>
              annotation?.type === "BLOCKED" &&
              typeof annotation.description === "string" &&
              annotation.description.startsWith(`BLOCKED ${provider}/${stage}:`),
          ) ||
          !Array.isArray(entry.results[0].attachments) ||
          !entry.results[0].attachments.some(
            (attachment) => attachment?.name === "provider-stage-manual-evidence-matrix",
          )
        )
          reject("Installed Playwright provider stage lacks its blocked reason or evidence matrix");
      }
  }
  if (skipped === 6) {
    for (const provider of ["openai", "anthropic", "google"])
      for (const gate of ["G3", "G5/G6/G7/G13"]) {
        const prefix = `CLOSE-R3B/${gate}/${provider}:`;
        const matches = specs.filter(
          (spec) => typeof spec.title === "string" && spec.title.startsWith(prefix),
        );
        if (matches.length !== 1 || matches[0].tests[0].status !== "skipped")
          reject("Installed Playwright report lacks an independent blocked provider gate");
      }
  }
  return { expected: passed, skipped, unexpected: 0, flaky: 0, reportSha256: measured.sha256 };
}

function acceptanceReports(options, manifest, tolerant = false) {
  const installation = reportSummary(
    options.installationReport,
    (report) => {
      const modern = report?.scenarioSchemaVersion === 2;
      const reportStatuses = modern
        ? ["PASS", "PASS_WITH_MANUAL_SCENARIOS", "FAIL", "BLOCKED", "MANUAL"]
        : ["PASS_WITH_MANUAL_SCENARIOS", "FAIL", "BLOCKED", "NOT_RUN"];
      if (
        !record(report) ||
        report.schemaVersion !== 2 ||
        report.kind !== "windows-installed-artifact-offline-core" ||
        report.sourceSha !== sourcePin(options.expectSourceSha) ||
        !reportStatuses.includes(report.status) ||
        !["PASS", "FAIL", "NOT_RUN", "BLOCKED"].includes(report.install) ||
        !["PASS", "FAIL", "NOT_RUN", "BLOCKED"].includes(report.installedExeTests) ||
        !["PASS", "NOT_RUN", "BLOCKED", "BLOCKED_REQUIRES_AllowUninstall"].includes(
          report.uninstall,
        ) ||
        !(modern ? ["BLOCKED_NOT_AUTHORIZED"] : ["NOT_RUN"]).includes(report.liveProviders) ||
        typeof report.userDataPreserved !== "boolean"
      ) {
        reject("Unrecognized installed acceptance report");
      }
      const scenarios = scenarioSummary(report);
      const corePassed = modern
        ? report.automatedCoreStatus === "PASS"
        : report.status === "PASS_WITH_MANUAL_SCENARIOS";
      if (
        modern &&
        ["PASS", "PASS_WITH_MANUAL_SCENARIOS", "MANUAL"].includes(report.status) &&
        !corePassed
      ) {
        reject("Fresh acceptance lacks a successful automated core");
      }
      const coreClaim = modern && report.status === "PASS_WITH_MANUAL_SCENARIOS";
      if (coreClaim) {
        const coreScenarios = [
          "fresh-install",
          "chinese-space-install-path",
          "dpapi-restart-rotation",
          "sqlite-integrity",
          "packaged-helper",
          "authorized-build-cancel",
        ];
        if (
          scenarios.some((entry) => entry.status === "FAIL") ||
          coreScenarios.some(
            (name) => scenarios.find((entry) => entry.name === name)?.status !== "PASS",
          ) ||
          (report.uninstall === "PASS" &&
            scenarios.find((entry) => entry.name === "uninstall-retain")?.status !== "PASS")
        ) {
          reject("Fresh acceptance core claim disagrees with its scenarios");
        }
      }
      if (corePassed) {
        if (
          (modern ? report.artifact?.verifyExitCode : report.verifyExitCode) !== 0 ||
          report.installerExitCode !== 0 ||
          report.playwrightExitCode !== 0 ||
          report.install !== "PASS" ||
          report.installedExeTests !== "PASS" ||
          report.disposableOptIn !== true ||
          report.sourceDirty !== false ||
          (!modern && scenarios.some((entry) => ["FAIL", "BLOCKED"].includes(entry.status))) ||
          (report.uninstall === "PASS" &&
            (report.uninstallerExitCode !== 0 || report.userDataPreserved !== true))
        ) {
          reject("Installed acceptance PASS is inconsistent with its phase results");
        }
        hashPin(report.installerSha256, "Report installer hash");
        if (manifest) {
          if (
            report.installerSha256 !== manifest.artifacts[0].sha256 ||
            report.packageJsonSha256 !== manifest.source.packageJsonSha256 ||
            report.lockfileSha256 !== manifest.source.lockfileSha256
          ) {
            reject("Installed acceptance report names another installer or source identity");
          }
          for (const [index, name] of ["Exe", "Asar", "Helper"].entries()) {
            const artifact = manifest.artifacts[index + 1];
            let actualHash = report[`installed${name}Sha256`];
            let actualBytes = report[`installed${name}Bytes`];
            if (modern) {
              const files = report.installedFiles?.files;
              if (!Array.isArray(files) || files.length !== 3)
                reject("Fresh report must bind exactly three installed files");
              const matches = files.filter(
                (file) =>
                  typeof file?.path === "string" &&
                  file.path.replaceAll("\\", "/").endsWith(`/${INSTALLED_PATHS[index]}`),
              );
              if (matches.length !== 1) reject("Fresh report has an ambiguous installed file path");
              actualHash = matches[0].sha256;
              actualBytes = matches[0].bytes;
            }
            if (actualHash !== artifact.sha256 || actualBytes !== artifact.bytes)
              reject("Installed acceptance report names different installed bytes");
          }
        }
      }
      const installedPlaywright = coreClaim
        ? installedPlaywrightSummary(report.playwrightReport)
        : undefined;
      return {
        status: report.status,
        install: report.install,
        installedExeTests: report.installedExeTests,
        uninstall: report.uninstall,
        userDataPreserved: report.userDataPreserved,
        artifactBinding: manifest && corePassed ? "MATCHED_TO_PINNED_MANIFEST" : "NOT_CHECKED",
        ...(modern
          ? {
              automatedCoreStatus: corePassed ? "PASS" : "NOT_VERIFIED",
              scenarioSummary: freshScenarioCounts(scenarios),
              ...(installedPlaywright ? { installedPlaywright } : {}),
            }
          : {}),
        scenarios,
        remainingManualScenarios: scenarios
          .filter((entry) => !["PASS", "PASS_AS_PLAYWRIGHT_SUITE"].includes(entry.status))
          .map((entry) => entry.name),
      };
    },
    tolerant,
  );
  const sourceE2e = reportSummary(
    options.sourceE2eReport,
    (report) => {
      const stats = report?.stats;
      const projects = report?.config?.projects;
      if (
        !record(stats) ||
        ["expected", "unexpected", "flaky", "skipped"].some(
          (key) => !Number.isSafeInteger(stats[key]) || stats[key] < 0,
        ) ||
        !Array.isArray(projects) ||
        projects.length !== 1 ||
        projects[0].name !== "source-offline" ||
        projects[0].retries !== 0 ||
        !Array.isArray(report.errors) ||
        !Array.isArray(report.suites)
      ) {
        reject("Unrecognized source E2E report");
      }
      const tests = [];
      const visit = (suite) => {
        if (!record(suite)) reject("Invalid source E2E suite");
        for (const spec of suite.specs ?? []) {
          if (!record(spec) || !Array.isArray(spec.tests)) reject("Invalid source E2E spec");
          tests.push(...spec.tests);
        }
        for (const child of suite.suites ?? []) visit(child);
      };
      for (const suite of report.suites) visit(suite);
      const counts = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
      let allPassed = tests.length > 0;
      for (const entry of tests) {
        if (
          !record(entry) ||
          !Object.hasOwn(counts, entry.status) ||
          entry.projectName !== "source-offline" ||
          !Array.isArray(entry.results)
        ) {
          reject("Invalid source E2E test result");
        }
        counts[entry.status] += 1;
        allPassed &&=
          entry.status === "expected" &&
          entry.expectedStatus === "passed" &&
          entry.results.length === 1 &&
          entry.results[0].status === "passed" &&
          entry.results[0].retry === 0;
      }
      if (Object.keys(counts).some((key) => counts[key] !== stats[key]))
        reject("Source E2E counters disagree with its test results");
      return {
        status: allPassed && report.errors.length === 0 ? "PASS" : "FAIL",
        expected: stats.expected,
        unexpected: stats.unexpected,
        flaky: stats.flaky,
        skipped: stats.skipped,
        sourceBinding: "NOT_RECORDED_BY_PLAYWRIGHT_JSON",
      };
    },
    tolerant,
  );
  return { installation, sourceE2e };
}

function writePublicFiles(outputOption, documents) {
  if (typeof outputOption !== "string" || !outputOption) reject("An explicit output is required");
  const output = path.resolve(outputOption);
  directory(path.dirname(output));
  // Reject even an empty pre-existing directory so old private files cannot join an upload.
  fs.mkdirSync(output);
  const created = [];
  try {
    for (const [name, bytes] of documents) {
      if (!EXPORT_FILES.includes(name)) reject("Public output is outside the allowlist");
      const target = path.join(output, name);
      fs.writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
      created.push(target);
    }
  } catch (error) {
    for (const file of created) fs.unlinkSync(file);
    fs.rmdirSync(output);
    throw error;
  }
}

export function exportEvidence(options) {
  // Project validated scalar fields into new documents; never copy evidence files,
  // arbitrary result text, Git status, command arguments, system or signature data.
  const { manifest, result } = verifiedEvidence(options);
  const reports = acceptanceReports(options, manifest);
  const manifestBytes = jsonBytes(manifest);
  const exportedResult = { ...result, manifestSha256: digest(manifestBytes) };
  const resultBytes = jsonBytes(exportedResult);
  const reportStatuses = [reports.installation.status, reports.sourceE2e.status];
  const status = reportStatuses.some((value) => ["FAIL", "BLOCKED", "INVALID"].includes(value))
    ? "FAIL"
    : reports.installation.status === "PASS_WITH_MANUAL_SCENARIOS" &&
        reports.installation.uninstall === "PASS" &&
        reports.installation.userDataPreserved &&
        reports.sourceE2e.status === "PASS"
      ? "PASS_WITH_MANUAL_SCENARIOS"
      : reportStatuses.every((value) => value === "NOT_PROVIDED")
        ? "INTEGRITY_ONLY"
        : "INCOMPLETE";
  const summary = {
    schemaVersion: 1,
    kind: "desktop-public-evidence-summary",
    status,
    scope: "independent-integrity-evidence-only",
    sourceSha: manifest.source.gitSha,
    upstreamManifestSha256: manifest.upstreamManifestSha256,
    independentManifestSha256: digest(manifestBytes),
    installerSha256: result.installerSha256,
    allowlist: [...EXPORT_FILES],
    contents: [manifestBytes, resultBytes].map((bytes, index) => ({
      path: EXPORT_FILES[index],
      bytes: bytes.length,
      sha256: digest(bytes),
    })),
    includesSourceSnapshot: false,
    includesArtifactBytes: false,
    buildMachineVerify: "REQUIRES_EXACT_GIT_SNAPSHOT_AND_ALL_FOUR_ARTIFACTS_OUTSIDE_THIS_BUNDLE",
    recipientRequirement: "OBTAIN_ALL_FOUR_PINNED_ARTIFACTS_AT_THE_MANIFEST_RELATIVE_PATHS",
    trustRequirement: "OBTAIN_SOURCE_INSTALLER_AND_MANIFEST_PINS_VIA_A_TRUSTED_SEPARATE_CHANNEL",
    reports,
    coverage: { ...COVERAGE },
  };
  writePublicFiles(
    options.output,
    [manifestBytes, resultBytes, jsonBytes(summary)].map((bytes, index) => [
      EXPORT_FILES[index],
      bytes,
    ]),
  );
  return summary;
}

const FAILURE_STAGES = [
  "ci-job",
  "dependency-checks",
  "unit-tests",
  "source-capture",
  "packaging",
  "artifact-verification",
  "source-e2e",
  "installed-acceptance",
];

export function exportFailure(options) {
  const expectedSource = sourcePin(options.expectSourceSha);
  if (!FAILURE_STAGES.includes(options.failureStage)) reject("Unknown failure stage");
  const summary = {
    schemaVersion: 1,
    kind: "desktop-public-evidence-summary",
    status: "FAIL",
    scope: "ci-failure-summary-only",
    sourceSha: expectedSource,
    sourceProvenance: "CALLER_DECLARED_NOT_VERIFIED",
    failureStage: options.failureStage,
    allowlist: ["evidence-summary.json"],
    includesSourceSnapshot: false,
    includesArtifactBytes: false,
    reports: acceptanceReports(options, undefined, true),
    coverage: { ...COVERAGE },
  };
  writePublicFiles(options.output, [["evidence-summary.json", jsonBytes(summary)]]);
  return summary;
}

const COMMON_FLAGS = {
  "--manifest": "manifest",
  "--artifact-root": "artifactRoot",
  "--expect-source-sha": "expectSourceSha",
  "--expect-installer-sha256": "expectInstallerSha256",
  "--expect-manifest-sha256": "expectManifestSha256",
  "--installed-root": "installedRoot",
};
const REPORT_FLAGS = {
  "--installation-report": "installationReport",
  "--source-e2e-report": "sourceE2eReport",
};
const HELP = `Usage:
  node scripts/desktop-independent-verify.mjs verify --manifest FILE --artifact-root DIR --expect-source-sha FULL_SHA --expect-installer-sha256 HASH --expect-manifest-sha256 HASH [--installed-root DIR]
  node scripts/desktop-independent-verify.mjs export --manifest FILE --artifact-root DIR --expect-source-sha FULL_SHA --expect-installer-sha256 HASH --expect-manifest-sha256 HASH --output NEW_DIRECTORY [--installed-root DIR] [--installation-report FILE] [--source-e2e-report FILE]
  node scripts/desktop-independent-verify.mjs export-failure --expect-source-sha FULL_SHA --failure-stage ci-job --output NEW_DIRECTORY [--installation-report FILE] [--source-e2e-report FILE]
  node scripts/desktop-independent-verify.mjs download --installer FILE --expect-installer-sha256 HASH
Pins must come from a trusted separate channel. Independent verification checks four files and optionally three installed files; it does not establish build provenance or run the installer. The export contains only three sanitized JSON files, with no source snapshot or artifact bytes. Its summary gives independentManifestSha256 for the recipient's manifest pin. Missing acceptance reports never produce an acceptance PASS. Failure export writes only a FAIL summary. Use desktop-acceptance.mjs verify on the exact Git source snapshot and all four artifacts for build-machine verification.`;

function argumentsFor(command, args) {
  const flags =
    command === "download"
      ? { "--installer": "installer", "--expect-installer-sha256": "expectInstallerSha256" }
      : command === "export-failure"
        ? {
            "--expect-source-sha": "expectSourceSha",
            "--failure-stage": "failureStage",
            "--output": "output",
            ...REPORT_FLAGS,
          }
        : {
            ...COMMON_FLAGS,
            ...(command === "export" ? { "--output": "output", ...REPORT_FLAGS } : {}),
          };
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = Object.hasOwn(flags, args[index]) ? flags[args[index]] : undefined;
    if (!key || Object.hasOwn(options, key)) reject("Unknown or duplicate command option");
    const value = args[index + 1];
    if (!value || value.startsWith("--")) reject("Command option requires a value");
    options[key] = value;
  }
  for (const key of Object.values(flags)) {
    if (
      !["installedRoot", ...Object.values(REPORT_FLAGS)].includes(key) &&
      !Object.hasOwn(options, key)
    ) {
      reject("A required command option is missing; use --help");
    }
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === "--help" && args.length === 0) {
      console.log(HELP);
    } else {
      if (!["verify", "export", "export-failure", "download"].includes(command))
        reject("Unknown command; use --help");
      const options = argumentsFor(command, args);
      const result =
        command === "verify"
          ? verifyArtifacts(options)
          : command === "export"
            ? exportEvidence(options)
            : command === "export-failure"
              ? exportFailure(options)
              : verifyDownload(options);
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    // Native I/O and JSON errors can contain private paths or input text.
    console.error(
      `desktop independent verification: ${error instanceof VerificationError ? error.message : "I/O failed; no evidence accepted"}`,
    );
    process.exitCode = 1;
  }
}
