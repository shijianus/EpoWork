import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXPORT_FILES,
  exportEvidence,
  exportFailure,
  verifyArtifacts,
  verifyDownload,
} from "./desktop-independent-verify.mjs";

const script = fileURLToPath(new URL("./desktop-independent-verify.mjs", import.meta.url));
const SOURCE = "1".repeat(40);
const PRIVATE = "C:\\Users\\Private Person\\vault-token-do-not-publish";
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const paths = [
  "apps/desktop/release/EpoCanvas AI Workspace Setup 0.1.0.exe",
  "apps/desktop/release/win-unpacked/EpoCanvas AI Workspace.exe",
  "apps/desktop/release/win-unpacked/resources/app.asar",
  "apps/desktop/release/win-unpacked/resources/app.asar.unpacked/dist/native/epowork-job.exe",
];
const types = [
  "nsis-installer",
  "packaged-main-exe",
  "packaged-asar",
  "production-native-job-helper",
];

function put(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

function save(fixture) {
  fs.writeFileSync(fixture.manifestFile, JSON.stringify(fixture.manifest));
  fixture.options.expectManifestSha256 = hash(fs.readFileSync(fixture.manifestFile));
}

function withFixture(run) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "epowork-independent-"));
  const root = fs.realpathSync(temporary);
  try {
    // These are inert byte fixtures for the verifier contract, never executable API evidence.
    const artifacts = types.map((type, index) => {
      const bytes = Buffer.from(`inert-fixture-${type}`);
      put(path.join(root, paths[index]), bytes);
      return {
        type,
        name: paths[index],
        path: paths[index],
        exists: true,
        bytes: bytes.length,
        sha256: hash(bytes),
        modifiedAt: "2026-12-07T03:40:00.000Z",
        signature: { command: PRIVATE, statusMessage: PRIVATE },
      };
    });
    const source = {
      gitSha: SOURCE,
      sourceTreeSha256: "2".repeat(64),
      packageJsonSha256: "3".repeat(64),
      lockfileSha256: "4".repeat(64),
      dirty: false,
      status: [],
      trackedFiles: [{ path: PRIVATE, sha256: "5".repeat(64) }],
    };
    const fixture = {
      root,
      manifestFile: path.join(root, "private-original-manifest.json"),
      manifest: {
        schemaVersion: 2,
        kind: "windows-packaged-artifact",
        status: "PASS",
        source: {
          before: structuredClone(source),
          after: structuredClone(source),
          gitSha: SOURCE,
          cleanBefore: true,
          cleanAfter: true,
          sourceTreeSha256Before: source.sourceTreeSha256,
          sourceTreeSha256After: source.sourceTreeSha256,
        },
        packaging: {
          exitCode: 0,
          command: "pnpm.cmd package:win",
          startedAt: "2026-12-07T03:39:00.000Z",
          finishedAt: "2026-12-07T03:41:00.000Z",
          stdout: PRIVATE,
          stderr: PRIVATE,
          logs: { path: PRIVATE },
        },
        system: { hostname: PRIVATE },
        artifacts,
        unapproved: { credentials: PRIVATE },
      },
      options: {
        manifest: path.join(root, "private-original-manifest.json"),
        artifactRoot: root,
        expectSourceSha: SOURCE,
        expectInstallerSha256: artifacts[0].sha256,
        output: path.join(root, "public-evidence"),
      },
    };
    save(fixture);
    return run(fixture);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function cli(options, command = "verify", entry = script) {
  const names = {
    manifest: "--manifest",
    artifactRoot: "--artifact-root",
    expectSourceSha: "--expect-source-sha",
    expectInstallerSha256: "--expect-installer-sha256",
    expectManifestSha256: "--expect-manifest-sha256",
    installedRoot: "--installed-root",
    installationReport: "--installation-report",
    sourceE2eReport: "--source-e2e-report",
    failureStage: "--failure-stage",
    installer: "--installer",
    output: "--output",
  };
  const selected = Object.entries(options).filter(
    ([key]) => key !== "output" || command !== "verify",
  );
  return spawnSync(
    process.execPath,
    [entry, command, ...selected.flatMap(([key, value]) => [names[key], value])],
    { cwd: options.artifactRoot ?? path.dirname(entry), encoding: "utf8", windowsHide: true },
  );
}

function reportFixtures(fixture) {
  const installation = {
    schemaVersion: 2,
    kind: "windows-installed-artifact-offline-core",
    status: "PASS_WITH_MANUAL_SCENARIOS",
    sourceSha: SOURCE,
    sourceDirty: false,
    packageJsonSha256: "3".repeat(64),
    lockfileSha256: "4".repeat(64),
    installerSha256: fixture.manifest.artifacts[0].sha256,
    verifyExitCode: 0,
    installerExitCode: 0,
    playwrightExitCode: 0,
    uninstallerExitCode: 0,
    install: "PASS",
    installedExeTests: "PASS",
    uninstall: "PASS",
    liveProviders: "NOT_RUN",
    userDataPreserved: true,
    disposableOptIn: true,
    installDirectory: PRIVATE,
    retainedDataFiles: [`${PRIVATE}\\vault.json`, `${PRIVATE}\\epocanvas.sqlite`],
    error: PRIVATE,
    scenarios: [
      ["fresh-install", "PASS"],
      ["chinese-space-install-path", "PASS"],
      ["first-launch", "PASS_AS_PLAYWRIGHT_SUITE"],
      ["dpapi-restart", "PASS_AS_PLAYWRIGHT_SUITE"],
      ["sqlite", "PASS_AS_PLAYWRIGHT_SUITE"],
      ["project", "PASS_AS_PLAYWRIGHT_SUITE"],
      ["upgrade-retain", "MANUAL_REQUIRED"],
      ["uninstall-retain", "PASS"],
      ["failure-recovery", "MANUAL_REQUIRED"],
    ].map(([name, status]) => ({ name, status, rawDiagnostic: PRIVATE })),
  };
  for (const [index, name] of ["Exe", "Asar", "Helper"].entries()) {
    installation[`installed${name}Sha256`] = fixture.manifest.artifacts[index + 1].sha256;
    installation[`installed${name}Bytes`] = fixture.manifest.artifacts[index + 1].bytes;
  }
  const sourceE2e = {
    config: { projects: [{ name: "source-offline", retries: 0, testDir: PRIVATE }] },
    stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
    errors: [],
    suites: [
      {
        file: PRIVATE,
        specs: [
          {
            title: PRIVATE,
            tests: [
              {
                status: "expected",
                expectedStatus: "passed",
                projectName: "source-offline",
                results: [{ status: "passed", retry: 0, stdout: [{ text: PRIVATE }] }],
              },
            ],
          },
        ],
      },
    ],
  };
  const options = {
    ...fixture.options,
    installationReport: path.join(fixture.root, "private-installation-report.json"),
    sourceE2eReport: path.join(fixture.root, "private-source-e2e-report.json"),
  };
  return {
    installation,
    sourceE2e,
    options,
    save() {
      // Windows PowerShell UTF-8 JSON may have a BOM; the hash still covers those bytes.
      put(options.installationReport, `\uFEFF${JSON.stringify(installation)}`);
      put(options.sourceE2eReport, JSON.stringify(sourceE2e));
    },
  };
}

function modernReportFixtures(fixture) {
  const reports = reportFixtures(fixture);
  const installation = reports.installation;
  installation.scenarioSchemaVersion = 2;
  installation.automatedCoreStatus = "PASS";
  installation.artifact = { verifyExitCode: 0 };
  installation.liveProviders = "BLOCKED_NOT_AUTHORIZED";
  delete installation.verifyExitCode;
  for (const name of ["Exe", "Asar", "Helper"]) {
    delete installation[`installed${name}Sha256`];
    delete installation[`installed${name}Bytes`];
  }
  installation.installedFiles = {
    files: fixture.manifest.artifacts.slice(1).map((artifact) => ({
      path: `${PRIVATE}/${artifact.path.split("win-unpacked/")[1]}`,
      bytes: artifact.bytes,
      sha256: artifact.sha256,
    })),
  };
  installation.retainedDataFiles = ["vault.json", "epocanvas.sqlite"].map((name) => ({
    path: `${PRIVATE}/${name}`,
    bytes: 64,
    sha256: "5".repeat(64),
  }));
  const scenarioStates = [
    ["fresh-install", "PASS"],
    ["visible-install-wizard", "MANUAL"],
    ["default-install-directory", "MANUAL"],
    ["chinese-space-install-path", "PASS"],
    ["non-admin-install", "MANUAL"],
    ["real-shortcuts", "MANUAL"],
    ["default-appdata-localappdata", "MANUAL"],
    ["dpapi-restart-rotation", "PASS"],
    ["sqlite-integrity", "PASS"],
    ["packaged-helper", "PASS"],
    ["authorized-build-cancel", "PASS"],
    ["interrupted-install-recovery", "MANUAL"],
    ["upgrade-migration", "BLOCKED"],
    ["uninstall-retain", "PASS"],
    ["reinstall-recovery", "MANUAL"],
  ];
  installation.scenarios = scenarioStates.map(([name, status]) => ({
    name,
    status,
    reason: PRIVATE,
    evidence: [{ path: PRIVATE }],
  }));
  installation.scenarioSummary = {
    status: "BLOCKED",
    total: 15,
    counts: { PASS: 7, FAIL: 0, BLOCKED: 1, MANUAL: 7 },
  };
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
  const projectName = "installed-artifact-offline-core";
  const installedPlaywright = {
    config: { workers: 1, projects: [{ name: projectName, retries: 0, testDir: PRIVATE }] },
    stats: { expected: 3, unexpected: 0, flaky: 0, skipped: 2 },
    errors: [],
    suites: [
      {
        file: PRIVATE,
        specs: [
          ...requirements.map(([prefix, attachments]) => ({
            title: `${prefix} ${PRIVATE}`,
            tests: [
              {
                projectName,
                status: "expected",
                expectedStatus: "passed",
                results: [
                  {
                    status: "passed",
                    retry: 0,
                    stdout: [{ text: PRIVATE }],
                    attachments: attachments.map((name) => ({ name, path: PRIVATE })),
                  },
                ],
              },
            ],
          })),
          ...["live-chat", "live-agent"].map((name) => ({
            title: name,
            tests: [
              {
                projectName,
                status: "skipped",
                expectedStatus: "skipped",
                results: [{ status: "skipped", retry: 0, attachments: [] }],
              },
            ],
          })),
        ],
      },
    ],
  };
  const installedReportFile = path.join(fixture.root, "private-installed-playwright.json");
  const saveReports = reports.save;
  return {
    ...reports,
    installedPlaywright,
    installedReportFile,
    save() {
      const bytes = Buffer.from(JSON.stringify(installedPlaywright));
      put(installedReportFile, bytes);
      installation.playwrightReport = {
        path: installedReportFile,
        bytes: bytes.length,
        sha256: hash(bytes),
      };
      saveReports();
    },
  };
}

test("standalone CLI verifies four files without a checkout, Git or dependencies", () => {
  withFixture((fixture) => {
    const standalone = path.join(fixture.root, "standalone-verifier.mjs");
    fs.copyFileSync(script, standalone);
    const result = cli(fixture.options, "verify", standalone);
    assert.equal(result.status, 0, result.stderr);
    const verified = JSON.parse(result.stdout);
    assert.equal(verified.status, "PASS");
    assert.equal(verified.artifacts.length, 4);
    assert.equal(verified.scope, "artifact-integrity-only");
    assert.equal(verified.sourceProvenance, "DECLARED_BY_PINNED_MANIFEST_NOT_REBUILT");
    assert.equal(verified.coverage.buildMachineVerification, "NOT_RUN");
    assert.equal(verified.coverage.sourceRebuild, "NOT_RUN");
    assert.equal(result.stdout.includes(fixture.root), false);
  });
});

for (const key of ["expectSourceSha", "expectInstallerSha256", "expectManifestSha256"]) {
  for (const value of [undefined, "", "short", "f".repeat(key === "expectSourceSha" ? 40 : 64)]) {
    test(`verification rejects missing, malformed or mismatched ${key}: ${String(value)}`, () => {
      withFixture((fixture) => {
        assert.throws(() => verifyArtifacts({ ...fixture.options, [key]: value }));
      });
    });
  }
}

test("manifest bytes must match the pin before JSON can influence verification", () => {
  withFixture((fixture) => {
    fs.appendFileSync(fixture.manifestFile, " ");
    assert.throws(() => verifyArtifacts(fixture.options), /Manifest SHA-256/);
  });
});

for (const [index, type] of types.entries()) {
  test(`missing, changed and size-mismatched ${type} fail closed`, () => {
    withFixture((fixture) => {
      const file = path.join(fixture.root, paths[index]);
      const original = fs.readFileSync(file);
      fs.unlinkSync(file);
      assert.throws(() => verifyArtifacts(fixture.options));
      const changed = Buffer.from(original);
      changed[0] ^= 1;
      fs.writeFileSync(file, changed);
      assert.throws(() => verifyArtifacts(fixture.options), /SHA-256 mismatch/);
      fs.writeFileSync(file, Buffer.concat([original, Buffer.from("extra")]));
      assert.throws(() => verifyArtifacts(fixture.options), /size or SHA-256 mismatch/);
      fs.writeFileSync(file, original);
      assert.equal(verifyArtifacts(fixture.options).status, "PASS");
    });
  });
}

const invalidManifests = [
  ["legacy schema", (m) => (m.schemaVersion = 1)],
  ["non-PASS", (m) => (m.status = "FAIL")],
  ["missing artifact", (m) => m.artifacts.pop()],
  ["extra artifact", (m) => m.artifacts.push(structuredClone(m.artifacts[0]))],
  ["duplicate type", (m) => (m.artifacts[3] = structuredClone(m.artifacts[2]))],
  ["unknown type", (m) => (m.artifacts[3].type = "other")],
  ["duplicate path", (m) => (m.artifacts[3].path = m.artifacts[0].path)],
  ["conflicting name", (m) => (m.artifacts[0].name = "other.exe")],
  ["false existence", (m) => (m.artifacts[0].exists = false)],
  ["zero size", (m) => (m.artifacts[0].bytes = 0)],
  ["unsafe size", (m) => (m.artifacts[0].bytes = Number.MAX_SAFE_INTEGER + 1)],
  ["string size", (m) => (m.artifacts[0].bytes = "123")],
  ["bad hash", (m) => (m.artifacts[2].sha256 = "not-a-hash")],
  ["dirty before", (m) => (m.source.before.dirty = true)],
  ["dirty status", (m) => m.source.after.status.push(" M source.ts")],
  ["different source after", (m) => (m.source.after.gitSha = "f".repeat(40))],
  ["different tree after", (m) => (m.source.after.sourceTreeSha256 = "f".repeat(64))],
  ["different lockfile", (m) => (m.source.after.lockfileSha256 = "f".repeat(64))],
  ["different package", (m) => (m.source.after.packageJsonSha256 = "f".repeat(64))],
  ["failed packaging", (m) => (m.packaging.exitCode = 1)],
  ["unrecognized command", (m) => (m.packaging.command = PRIVATE)],
  ["invalid date", (m) => (m.packaging.startedAt = "yesterday")],
  ["reversed timestamps", (m) => (m.packaging.finishedAt = "2026-12-07T03:38:00.000Z")],
  ["old installer", (m) => (m.artifacts[0].modifiedAt = "2026-12-07T03:38:00.000Z")],
];
for (const [name, mutate] of invalidManifests) {
  test(`malformed evidence rejects ${name} even when its manifest hash is repinned`, () => {
    withFixture((fixture) => {
      mutate(fixture.manifest);
      save(fixture);
      assert.throws(() => exportEvidence(fixture.options));
      assert.equal(fs.existsSync(fixture.options.output), false);
    });
  });
}

for (const unsafe of [
  "../outside.exe",
  "/tmp/outside.exe",
  "C:/outside.exe",
  "C:\\outside.exe",
  "\\\\server\\share\\outside.exe",
  "apps/desktop/release/../outside.exe",
  "apps//desktop/release/setup.exe",
  "./apps/desktop/release/setup.exe",
  "apps/desktop/release/%2e%2e/setup.exe",
  "apps/desktop/release/setup.exe:secret",
  "apps/desktop/release/EpoCanvas AI Workspace Setup 0.1.0.exe ",
  "apps/desktop/release/other.exe",
]) {
  test(`artifact paths reject noncanonical or unexpected path ${JSON.stringify(unsafe)}`, () => {
    withFixture((fixture) => {
      fixture.manifest.artifacts[0].path = unsafe;
      fixture.manifest.artifacts[0].name = unsafe;
      save(fixture);
      assert.throws(() => verifyArtifacts(fixture.options), /path/i);
    });
  });
}

test("forbidden production-directory test/probe helpers are detected case-insensitively", () => {
  withFixture((fixture) => {
    const native = path.dirname(path.join(fixture.root, paths[3]));
    for (const name of ["epowork-job-test.exe", "EPOWORK-JOB-PROBE.EXE"]) {
      const file = path.join(native, name);
      fs.writeFileSync(file, "inert forbidden fixture");
      assert.throws(() => verifyArtifacts(fixture.options), /forbidden test\/probe/);
      fs.unlinkSync(file);
    }
  });
});

test("directory links and Windows junctions cannot replace the fixed artifact tree", () => {
  withFixture((fixture) => {
    const release = path.join(fixture.root, "apps/desktop/release");
    const outside = path.join(fixture.root, "outside-release");
    fs.renameSync(release, outside);
    fs.symlinkSync(outside, release, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => verifyArtifacts(fixture.options), /symlinks|junctions/);
    fs.unlinkSync(release);
  });
});

test("file symlinks cannot substitute for pinned artifacts", (context) => {
  withFixture((fixture) => {
    const file = path.join(fixture.root, paths[3]);
    const outside = path.join(fixture.root, "outside-helper.exe");
    fs.renameSync(file, outside);
    try {
      fs.symlinkSync(outside, file, "file");
    } catch (error) {
      if (error.code === "EPERM" || error.code === "EACCES") {
        context.skip(
          "File symlinks require host permission; directory junction is separately tested",
        );
        return;
      }
      throw error;
    }
    assert.throws(() => verifyArtifacts(fixture.options), /symlinks/);
  });
});

test("optional installed-root checks three fixed installed files and the helper exclusion", () => {
  withFixture((fixture) => {
    const installedRoot = path.join(fixture.root, "独立安装 含空格");
    for (const [index, name] of paths.slice(1).entries()) {
      const relative = name.split("win-unpacked/")[1];
      put(
        path.join(installedRoot, relative),
        fs.readFileSync(path.join(fixture.root, paths[index + 1])),
      );
    }
    const options = { ...fixture.options, installedRoot };
    const result = verifyArtifacts(options);
    assert.equal(result.installedFiles.length, 3);
    assert.equal(result.scope, "artifact-and-installed-file-integrity-only");
    assert.equal(result.coverage.installedExecution, "NOT_RUN");
    const helper = path.join(
      installedRoot,
      "resources/app.asar.unpacked/dist/native/epowork-job.exe",
    );
    const probe = path.join(path.dirname(helper), "epowork-job-probe.exe");
    fs.writeFileSync(probe, "inert probe fixture");
    assert.throws(() => verifyArtifacts(options), /forbidden/);
    fs.unlinkSync(probe);
    fs.appendFileSync(helper, "changed");
    assert.throws(() => verifyArtifacts(options), /mismatch/);
  });
});

test("export creates exactly the three allowlisted documents and a re-verifiable compact manifest", () => {
  withFixture((fixture) => {
    for (const name of ["vault.json", "epocanvas.sqlite", "raw.png", "raw.log"]) {
      put(path.join(fixture.root, "private-test-results", name), PRIVATE);
    }
    const summary = exportEvidence(fixture.options);
    assert.deepEqual(fs.readdirSync(fixture.options.output).sort(), [...EXPORT_FILES].sort());
    assert.equal(summary.status, "INTEGRITY_ONLY");
    assert.equal(summary.includesSourceSnapshot, false);
    assert.equal(summary.includesArtifactBytes, false);
    for (const name of EXPORT_FILES) {
      const text = fs.readFileSync(path.join(fixture.options.output, name), "utf8");
      assert.equal(text.includes(PRIVATE), false);
      assert.equal(text.includes("vault-token"), false);
      assert.equal(text.includes(fixture.root), false);
    }
    const compact = path.join(fixture.options.output, "artifact-manifest.json");
    assert.equal(hash(fs.readFileSync(compact)), summary.independentManifestSha256);
    assert.equal(summary.upstreamManifestSha256, fixture.options.expectManifestSha256);
    const compactOptions = {
      ...fixture.options,
      manifest: compact,
      expectManifestSha256: summary.independentManifestSha256,
    };
    assert.equal(verifyArtifacts(compactOptions).status, "PASS");
    const result = JSON.parse(
      fs.readFileSync(path.join(fixture.options.output, "verification-result.json")),
    );
    assert.equal(result.manifestSha256, summary.independentManifestSha256);
    for (const entry of summary.contents) {
      const bytes = fs.readFileSync(path.join(fixture.options.output, entry.path));
      assert.equal(bytes.length, entry.bytes);
      assert.equal(hash(bytes), entry.sha256);
    }
    const invalid = JSON.parse(fs.readFileSync(compact));
    invalid.rawLog = PRIVATE;
    fs.writeFileSync(compact, JSON.stringify(invalid));
    compactOptions.expectManifestSha256 = hash(fs.readFileSync(compact));
    assert.throws(() => verifyArtifacts(compactOptions), /unapproved fields/);
  });
});

test("export rejects pre-existing output even if it is empty or contains private evidence", () => {
  withFixture((fixture) => {
    fs.mkdirSync(fixture.options.output);
    assert.throws(() => exportEvidence(fixture.options));
    const privateFile = path.join(fixture.options.output, "vault.json");
    fs.writeFileSync(privateFile, PRIVATE);
    assert.throws(() => exportEvidence(fixture.options));
    assert.equal(fs.readFileSync(privateFile, "utf8"), PRIVATE);
    assert.deepEqual(fs.readdirSync(fixture.options.output), ["vault.json"]);
  });
});

test("report export projects fixed statuses and hashes while excluding raw diagnostics and paths", () => {
  withFixture((fixture) => {
    const reports = reportFixtures(fixture);
    reports.save();
    const summary = exportEvidence(reports.options);
    assert.equal(summary.status, "PASS_WITH_MANUAL_SCENARIOS");
    assert.equal(summary.reports.sourceE2e.status, "PASS");
    assert.equal(summary.reports.sourceE2e.sourceBinding, "NOT_RECORDED_BY_PLAYWRIGHT_JSON");
    assert.deepEqual(summary.reports.installation.remainingManualScenarios, [
      "upgrade-retain",
      "failure-recovery",
    ]);
    for (const name of EXPORT_FILES) {
      assert.equal(
        fs.readFileSync(path.join(reports.options.output, name), "utf8").includes(PRIVATE),
        false,
      );
    }
  });
});

test("modern fresh core exports PASS_WITH_MANUAL_SCENARIOS while preserving the blocked fifteen-scenario summary", () => {
  withFixture((fixture) => {
    // Contract fixture matching fresh PS1 output; this test does not install or run Electron.
    const reports = modernReportFixtures(fixture);
    reports.save();
    const summary = exportEvidence(reports.options);
    assert.equal(summary.status, "PASS_WITH_MANUAL_SCENARIOS");
    const installation = summary.reports.installation;
    assert.equal(installation.status, "PASS_WITH_MANUAL_SCENARIOS");
    assert.equal(installation.automatedCoreStatus, "PASS");
    assert.deepEqual(installation.scenarioSummary, {
      status: "BLOCKED",
      total: 15,
      counts: { PASS: 7, FAIL: 0, BLOCKED: 1, MANUAL: 7 },
    });
    assert.equal(installation.scenarios.length, 15);
    assert.equal(
      installation.scenarios.find((entry) => entry.name === "upgrade-migration").status,
      "BLOCKED",
    );
    assert.equal(
      installation.scenarios.find((entry) => entry.name === "non-admin-install").status,
      "MANUAL",
    );
    assert.equal(installation.remainingManualScenarios.length, 8);
    assert.deepEqual(installation.installedPlaywright, {
      expected: 3,
      skipped: 2,
      unexpected: 0,
      flaky: 0,
      reportSha256: reports.installation.playwrightReport.sha256,
    });
    assert.equal(installation.verification, "REPORT_SUMMARY_ONLY");
    assert.equal(installation.uninstall, "PASS");
    assert.equal(installation.userDataPreserved, true);
    assert.deepEqual(fs.readdirSync(reports.options.output).sort(), [...EXPORT_FILES].sort());
    for (const name of EXPORT_FILES) {
      const text = fs.readFileSync(path.join(reports.options.output, name), "utf8");
      assert.equal(text.includes(PRIVATE), false);
      assert.equal(text.includes(reports.installedReportFile), false);
      assert.equal(text.includes("CLOSE-R2-D/"), false);
    }
  });
});

function currentProviderMatrix(reports) {
  const report = reports.installedPlaywright;
  const specs = report.suites[0].specs;
  const [template] = specs.splice(3);
  for (const provider of ["openai", "anthropic", "google"]) {
    for (const stage of ["NATIVE", "CHAT", "WORK"]) {
      const spec = structuredClone(template);
      spec.title = `CLOSE-R3B/${provider}/${stage}: manual evidence consistency`;
      spec.tests[0].annotations = [
        { type: "BLOCKED", description: `BLOCKED ${provider}/${stage}: no evidence` },
      ];
      spec.tests[0].results[0].attachments = [{ name: "provider-stage-manual-evidence-matrix" }];
      specs.push(spec);
    }
  }
  report.stats.skipped = 9;
  return specs;
}

test("installed core accepts all nine independently blocked provider stages", () => {
  withFixture((fixture) => {
    const reports = modernReportFixtures(fixture);
    currentProviderMatrix(reports);
    reports.save();
    const summary = exportEvidence(reports.options);
    assert.equal(summary.status, "PASS_WITH_MANUAL_SCENARIOS");
    assert.equal(summary.reports.installation.installedPlaywright.skipped, 9);
  });
});

const invalidModernReports = [
  [
    "duplicate-provider-stage",
    (reports) => {
      const specs = currentProviderMatrix(reports);
      specs[3] = structuredClone(specs[4]);
    },
  ],
  [
    "unmarked-provider-skip",
    (reports) => {
      currentProviderMatrix(reports)[3].tests[0].annotations = [];
    },
  ],
  [
    "missing-provider-matrix",
    (reports) => {
      currentProviderMatrix(reports)[3].tests[0].results[0].attachments = [];
    },
  ],
  [
    "core-status",
    (reports) => {
      reports.installation.automatedCoreStatus = "BLOCKED";
    },
  ],
  [
    "verify-exit",
    (reports) => {
      reports.installation.artifact.verifyExitCode = 1;
    },
  ],
  [
    "installer-exit",
    (reports) => {
      reports.installation.installerExitCode = 1;
    },
  ],
  [
    "playwright-exit",
    (reports) => {
      reports.installation.playwrightExitCode = 1;
    },
  ],
  [
    "installed-hash",
    (reports) => {
      reports.installation.installedFiles.files[2].sha256 = "f".repeat(64);
    },
  ],
  [
    "installed-size",
    (reports) => {
      reports.installation.installedFiles.files[2].bytes += 1;
    },
  ],
  [
    "uninstall-exit",
    (reports) => {
      reports.installation.uninstallerExitCode = 1;
    },
  ],
  [
    "retention",
    (reports) => {
      reports.installation.userDataPreserved = false;
    },
  ],
  [
    "scenario-summary-status",
    (reports) => {
      reports.installation.scenarioSummary.status = "PASS";
    },
  ],
  [
    "scenario-summary-counts",
    (reports) => {
      reports.installation.scenarioSummary.counts.PASS += 1;
    },
  ],
  [
    "scenario-summary-total",
    (reports) => {
      reports.installation.scenarioSummary.total = 14;
    },
  ],
  [
    "core-scenario-blocked",
    (reports) => {
      reports.installation.scenarios[0].status = "BLOCKED";
      reports.installation.scenarioSummary.counts.PASS -= 1;
      reports.installation.scenarioSummary.counts.BLOCKED += 1;
    },
  ],
  [
    "installed-failed-result",
    (reports) => {
      reports.installedPlaywright.suites[0].specs[0].tests[0].results[0].status = "failed";
    },
  ],
  [
    "installed-retry",
    (reports) => {
      reports.installedPlaywright.suites[0].specs[0].tests[0].results[0].retry = 1;
    },
  ],
  [
    "installed-missing-attachment",
    (reports) => {
      reports.installedPlaywright.suites[0].specs[0].tests[0].results[0].attachments.pop();
    },
  ],
  [
    "installed-wrong-counts",
    (reports) => {
      reports.installedPlaywright.stats.skipped = 1;
    },
  ],
  [
    "installed-missing-core-test",
    (reports) => {
      reports.installedPlaywright.suites[0].specs[0].title = PRIVATE;
    },
  ],
];
for (const [name, mutate] of invalidModernReports) {
  test(`modern fresh core rejects unsupported PASS claim for ${name}`, () => {
    withFixture((fixture) => {
      const reports = modernReportFixtures(fixture);
      mutate(reports);
      reports.save();
      assert.throws(() => exportEvidence(reports.options), /report is invalid/);
      assert.equal(fs.existsSync(reports.options.output), false);
    });
  });
}

test("modern fresh core cannot pass export without actual uninstall retention", () => {
  withFixture((fixture) => {
    const reports = modernReportFixtures(fixture);
    reports.installation.uninstall = "BLOCKED";
    reports.installation.userDataPreserved = false;
    delete reports.installation.uninstallerExitCode;
    reports.installation.scenarios.find((entry) => entry.name === "uninstall-retain").status =
      "BLOCKED";
    reports.installation.scenarioSummary.counts = { PASS: 6, FAIL: 0, BLOCKED: 2, MANUAL: 7 };
    reports.save();
    const summary = exportEvidence(reports.options);
    assert.equal(summary.status, "INCOMPLETE");
    assert.equal(summary.reports.installation.uninstall, "BLOCKED");
    assert.equal(summary.reports.installation.scenarioSummary.status, "BLOCKED");
  });
});

for (const corruption of ["missing-binding", "changed-report-bytes", "wrong-report-pin"]) {
  test(`modern fresh core rejects ${corruption} for bound installed evidence`, () => {
    withFixture((fixture) => {
      const reports = modernReportFixtures(fixture);
      reports.save();
      if (corruption === "missing-binding") delete reports.installation.playwrightReport;
      if (corruption === "wrong-report-pin")
        reports.installation.playwrightReport.sha256 = "f".repeat(64);
      if (corruption === "changed-report-bytes")
        fs.appendFileSync(reports.installedReportFile, " ");
      put(reports.options.installationReport, JSON.stringify(reports.installation));
      assert.throws(() => exportEvidence(reports.options), /report is invalid/);
      assert.equal(fs.existsSync(reports.options.output), false);
    });
  });
}

test("scenario schema 2 exports all fifteen fixed names and retains unverified scenarios", () => {
  withFixture((fixture) => {
    const reports = reportFixtures(fixture);
    const names = [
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
    reports.installation.scenarioSchemaVersion = 2;
    reports.installation.status = "BLOCKED";
    reports.installation.automatedCoreStatus = "PASS";
    reports.installation.artifact = { verifyExitCode: 0 };
    reports.installation.liveProviders = "BLOCKED_NOT_AUTHORIZED";
    reports.installation.installedFiles = {
      files: fixture.manifest.artifacts.slice(1).map((artifact) => ({
        path: `${PRIVATE}/${artifact.path.split("win-unpacked/")[1]}`,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
      })),
    };
    reports.installation.scenarios = names.map((name) => ({
      name,
      status:
        name === "upgrade-migration"
          ? "BLOCKED"
          : ["visible-install-wizard", "reinstall-recovery"].includes(name)
            ? "MANUAL"
            : "PASS",
      rawPath: PRIVATE,
    }));
    reports.installation.scenarioSummary = {
      status: "BLOCKED",
      total: 15,
      counts: { PASS: 12, FAIL: 0, BLOCKED: 1, MANUAL: 2 },
    };
    reports.save();
    const summary = exportEvidence(reports.options);
    assert.equal(summary.status, "FAIL");
    assert.equal(summary.reports.installation.status, "BLOCKED");
    assert.deepEqual(
      summary.reports.installation.scenarios.map((entry) => entry.name),
      names,
    );
    assert.deepEqual(summary.reports.installation.remainingManualScenarios, [
      "visible-install-wizard",
      "upgrade-migration",
      "reinstall-recovery",
    ]);
    assert.equal(JSON.stringify(summary).includes(PRIVATE), false);
  });
});

for (const corruption of [
  "unknown-name",
  "duplicate-name",
  "unknown-status",
  "missing",
  "version",
]) {
  test(`scenario allowlist rejects ${corruption} without exporting untrusted text`, () => {
    withFixture((fixture) => {
      const reports = reportFixtures(fixture);
      if (corruption === "unknown-name") reports.installation.scenarios[0].name = PRIVATE;
      if (corruption === "duplicate-name") reports.installation.scenarios[1].name = "fresh-install";
      if (corruption === "unknown-status") reports.installation.scenarios[0].status = PRIVATE;
      if (corruption === "missing") reports.installation.scenarios.pop();
      if (corruption === "version") reports.installation.scenarioSchemaVersion = 999;
      reports.save();
      assert.throws(() => exportEvidence(reports.options), /report is invalid/);
      assert.equal(fs.existsSync(reports.options.output), false);
    });
  });
}

for (const scenario of [
  "missing",
  "failed-source",
  "failed-install",
  "empty-suite",
  "retried",
  "no-uninstall",
]) {
  test(`acceptance evidence never claims PASS for ${scenario}`, () => {
    withFixture((fixture) => {
      const reports = reportFixtures(fixture);
      if (scenario === "failed-source") {
        reports.sourceE2e.stats = { expected: 0, unexpected: 1, flaky: 0, skipped: 0 };
        reports.sourceE2e.suites[0].specs[0].tests[0].status = "unexpected";
        reports.sourceE2e.suites[0].specs[0].tests[0].results[0].status = "failed";
      }
      if (scenario === "failed-install") reports.installation.status = "FAIL";
      if (scenario === "empty-suite") {
        reports.sourceE2e.stats.expected = 0;
        reports.sourceE2e.suites = [];
      }
      if (scenario === "retried")
        reports.sourceE2e.suites[0].specs[0].tests[0].results[0].retry = 1;
      if (scenario === "no-uninstall") {
        reports.installation.uninstall = "BLOCKED_REQUIRES_AllowUninstall";
        reports.installation.userDataPreserved = false;
      }
      if (scenario !== "missing") reports.save();
      const summary = exportEvidence(reports.options);
      assert.ok(["INCOMPLETE", "FAIL"].includes(summary.status));
      assert.equal(summary.status.includes("PASS"), false);
    });
  });
}

for (const corrupt of [
  "installer",
  "installed-bytes",
  "source",
  "e2e-counters",
  "e2e-project",
  "arbitrary-status",
]) {
  test(`report export fails closed for inconsistent ${corrupt}`, () => {
    withFixture((fixture) => {
      const reports = reportFixtures(fixture);
      if (corrupt === "installer") reports.installation.installerSha256 = "f".repeat(64);
      if (corrupt === "installed-bytes") reports.installation.installedHelperBytes += 1;
      if (corrupt === "source") reports.installation.sourceSha = "f".repeat(40);
      if (corrupt === "e2e-counters") reports.sourceE2e.stats.expected += 1;
      if (corrupt === "e2e-project") reports.sourceE2e.config.projects[0].name = PRIVATE;
      if (corrupt === "arbitrary-status") reports.installation.status = PRIVATE;
      reports.save();
      assert.throws(() => exportEvidence(reports.options), /report is invalid/);
      assert.equal(fs.existsSync(reports.options.output), false);
    });
  });
}

test("failure export accepts absent evidence and emits only a fixed FAIL summary", () => {
  withFixture((fixture) => {
    const missing = path.join(fixture.root, "missing-report.json");
    const invalid = path.join(fixture.root, "invalid-report.json");
    fs.writeFileSync(invalid, PRIVATE);
    const summary = exportFailure({
      output: fixture.options.output,
      expectSourceSha: SOURCE,
      failureStage: "ci-job",
      installationReport: invalid,
      sourceE2eReport: missing,
    });
    assert.equal(summary.status, "FAIL");
    assert.equal(summary.reports.installation.status, "INVALID");
    assert.equal(summary.reports.sourceE2e.status, "NOT_FOUND");
    assert.equal(summary.sourceProvenance, "CALLER_DECLARED_NOT_VERIFIED");
    assert.deepEqual(fs.readdirSync(fixture.options.output), ["evidence-summary.json"]);
    assert.equal(JSON.stringify(summary).includes(PRIVATE), false);
    assert.throws(
      () => exportFailure({ ...fixture.options, failureStage: PRIVATE }),
      /failure stage/,
    );
  });
});

test("download verification checks only the explicit SHA and makes no source or installer execution claim", () => {
  withFixture((fixture) => {
    const options = {
      installer: path.join(fixture.root, paths[0]),
      expectInstallerSha256: fixture.options.expectInstallerSha256,
    };
    const result = verifyDownload(options);
    assert.equal(result.status, "PASS");
    assert.equal(result.scope, "download-sha256-only");
    assert.equal(result.sourceProvenance, "NOT_VERIFIED");
    assert.equal(result.coverage.authenticode, "NOT_VERIFIED");
    assert.throws(() => verifyDownload({ ...options, expectInstallerSha256: undefined }));
    assert.throws(
      () => verifyDownload({ ...options, expectInstallerSha256: "f".repeat(64) }),
      /mismatch/,
    );
  });
});

test("CLI rejects unknown, duplicate and valueless flags and keeps native errors private", () => {
  withFixture((fixture) => {
    for (const args of [
      ["verify", "--require-clean"],
      ["verify", "--manifest", "one", "--manifest", "two"],
      ["download", "--installer"],
      ["export-failure", "--unexpected-secret", PRIVATE],
    ]) {
      const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr.includes(PRIVATE), false);
    }
    const ioError = cli({
      ...fixture.options,
      manifest: path.join(fixture.root, PRIVATE, "missing.json"),
    });
    assert.notEqual(ioError.status, 0);
    assert.equal(ioError.stderr.includes(PRIVATE), false);
    assert.equal(ioError.stderr.includes(fixture.root), false);
    assert.match(ioError.stderr, /I\/O failed/);
  });
});
