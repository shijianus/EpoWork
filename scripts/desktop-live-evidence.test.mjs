import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BUILD_COMMAND,
  BUILD_TEST,
  WORK_SOURCE,
  PROVIDERS,
  STAGES,
  evidencePathFor,
  selectedEvidenceStatus,
  verifyLiveEvidence,
} from "./desktop-live-evidence.mjs";

// Synthetic artifacts, receipts and exports prove validator behavior only. No
// fixture is authorization, a provider response or evidence of actual live use.
const SOURCE = "a".repeat(40);
const VERIFIED = "MANUAL_EVIDENCE_VERIFIED";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const protocol = { openai: "Responses", anthropic: "Messages", google: "streamGenerateContent" };
function fixture(t, selected = ["openai"], stages = ["WORK"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "epocanvas-live-evidence-unit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const save = (relative, value) => {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    const bytes =
      typeof value === "string" || Buffer.isBuffer(value)
        ? value
        : JSON.stringify(value, null, 2) + "\n";
    fs.writeFileSync(absolute, bytes);
    return { path: relative.replaceAll("\\", "/"), sha256: digest(bytes) };
  };
  const load = (ref) => JSON.parse(fs.readFileSync(path.join(root, ref.path), "utf8"));
  const rewrite = (ref, change) => {
    const value = load(ref);
    change(value);
    Object.assign(ref, save(ref.path, value));
  };
  const git = (project, args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "user.name=Evidence fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-C",
        project,
        ...args,
      ],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : os.devNull,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  const artifactNames = [
    "EpoCanvas AI Workspace Setup 0.1.0.exe",
    "win-unpacked/EpoCanvas AI Workspace.exe",
    "win-unpacked/resources/app.asar",
    "win-unpacked/resources/app.asar.unpacked/dist/native/epowork-job.exe",
  ];
  const artifacts = [
    "nsis-installer",
    "packaged-main-exe",
    "packaged-asar",
    "production-native-job-helper",
  ].map((type, i) => {
    const ref = save(
      `apps/desktop/release/${artifactNames[i]}`,
      `SYNTHETIC UNIT ARTIFACT ${type}\n`,
    );
    return {
      type,
      path: ref.path,
      bytes: fs.statSync(path.join(root, ref.path)).size,
      sha256: ref.sha256,
    };
  });
  const manifest = save("artifact-manifest.json", {
    schemaVersion: 1,
    kind: "desktop-independent-artifacts",
    scope: "artifact-integrity-only",
    source: {
      gitSha: SOURCE,
      sourceTreeSha256: "b".repeat(64),
      packageJsonSha256: "c".repeat(64),
      lockfileSha256: "d".repeat(64),
    },
    upstreamManifestSha256: "e".repeat(64),
    artifacts,
  });
  const installedRoot = "apps/desktop/release/win-unpacked";
  const exe = path.join(root, installedRoot, "EpoCanvas AI Workspace.exe");
  const receipt = {
    version: 1,
    kind: "desktop-live-manual-evidence",
    sourceSha: SOURCE,
    artifact: { manifest, artifactRoot: ".", installedRoot },
    providers: [],
  };
  for (const providerId of selected)
    for (const stage of stages) {
      const prefix = `${providerId}-${stage}`;
      const ids = {
        providerId,
        modelId: `${providerId}-exact-model`,
        authorizationId: `grant_${prefix}`,
        projectId: `project_${prefix}`,
        conversationId: `conversation_${prefix}`,
      };
      const grant = {
        version: 1,
        id: ids.authorizationId,
        providerId,
        modelId: ids.modelId,
        projectId: ids.projectId,
        conversationId: ids.conversationId,
        approvedBy: "Synthetic operator",
        approvedAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2026-12-02T00:00:00.000Z",
        maxRequests: stage === "NATIVE" ? 1 : 20,
        maxInputTokens: stage === "NATIVE" ? 256 : 1000,
        maxOutputTokens: 20,
        maxTotalTokens: stage === "NATIVE" ? 300 : 2000,
        maxAgentToolRounds: stage === "WORK" ? 10 : 0,
        maxDurationMs: stage === "NATIVE" ? 15000 : 60000,
        cost: {
          currency: "USD",
          approvedAmount: 0.25,
          limitation: "USER_MANAGED_PROVIDER_BILLING_NOT_A_HARD_CAP",
          acknowledged: true,
        },
        retryPolicy: "NO_AUTOMATIC_RETRIES",
      };
      const rawLog = save(`${prefix}/observation.log`, "SYNTHETIC UNIT OBSERVATION\n");
      const scopes = stage === "WORK" ? ["WORK", "PROJECTS_BUILD"] : [stage];
      const operatorApproval = save(`${prefix}/operator-approval.json`, {
        kind: "operator-live-approval",
        authorization: grant,
        scopes,
        operatorRecord: rawLog,
      });
      const provider = { ...ids, stages: [stage], operatorApproval, observations: {} };
      const action = (feature, extra = {}) => ({
        feature,
        mode: "LIVE",
        evidence: [rawLog],
        ...extra,
      });
      const names =
        stage === "NATIVE"
          ? ["native"]
          : stage === "CHAT"
            ? ["stream", "stop", "edit", "regenerate"]
            : ["approve", "reject", "cancel", "conflict"];
      const receipts = names.map((name, i) => ({
        operationId: stage === "NATIVE" ? grant.id : `${prefix}_${name}`,
        operation: stage === "WORK" ? "agent" : "chat",
        startedAt: `2026-12-01T00:0${i}:00.000Z`,
        endedAt: `2026-12-01T00:0${i}:10.000Z`,
        outcome:
          name === "stop"
            ? "stopped"
            : name === "cancel"
              ? "cancelled"
              : ["reject", "conflict"].includes(name)
                ? "failed"
                : "completed",
        requests: 1,
        inputTokens: 4,
        outputTokens: 3,
        usageKnown: true,
        toolRounds: stage === "WORK" && name !== "cancel" ? 1 : 0,
        ...(stage === "CHAT"
          ? {
              messageId: `${prefix}_${name}_message`,
              operationMode: ["edit", "regenerate"].includes(name) ? name : "send",
            }
          : {}),
        nativeResponseIds: [
          { providerId, kind: "response", id: `${prefix}_response_${i}` },
          ...(providerId === "google"
            ? []
            : [{ providerId, kind: "request", id: `${prefix}_request_${i}` }]),
        ],
      }));
      const operations = receipts.map((item, i) => {
        const id = `${prefix}_response_${i}`;
        const body =
          providerId === "openai"
            ? {
                object: "response",
                id,
                model: ids.modelId,
                usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
              }
            : providerId === "anthropic"
              ? {
                  type: "message",
                  id,
                  model: ids.modelId,
                  usage: {
                    input_tokens: 2,
                    cache_creation_input_tokens: 1,
                    cache_read_input_tokens: 1,
                    output_tokens: 3,
                  },
                }
              : {
                  responseId: id,
                  modelVersion: ids.modelId,
                  usageMetadata: {
                    promptTokenCount: 4,
                    candidatesTokenCount: 2,
                    thoughtsTokenCount: 1,
                    totalTokenCount: 7,
                  },
                };
        const headers =
          providerId === "google"
            ? {}
            : {
                [providerId === "openai" ? "x-request-id" : "request-id"]: `${prefix}_request_${i}`,
              };
        return {
          operationId: item.operationId,
          requests: [
            {
              requestId: id,
              recordedAt: `2026-12-01T00:0${i}:05.000Z`,
              provenance: "PROVIDER_CONSOLE_EXPORT",
              response: save(`${prefix}/response-${i}.json`, { body, headers }),
            },
          ],
        };
      });
      provider.providerUsage = save(`${prefix}/usage.json`, { ...ids, operations });
      if (stage === "NATIVE") {
        provider.nativeReceipt = save(`${prefix}/native.json`, {
          version: 1,
          mode: "live-native",
          providerId,
          modelId: ids.modelId,
          protocol: protocol[providerId],
          authorizationId: grant.id,
          scope: { projectId: ids.projectId, conversationId: ids.conversationId },
          approvedAt: grant.approvedAt,
          expiresAt: grant.expiresAt,
          cost: grant.cost,
          limits: Object.fromEntries(
            [
              "maxRequests",
              "maxInputTokens",
              "maxOutputTokens",
              "maxTotalTokens",
              "maxDurationMs",
              "maxAgentToolRounds",
              "retryPolicy",
            ].map((key) => [key, grant[key]]),
          ),
          startedAt: receipts[0].startedAt,
          requests: 1,
          elapsedMs: 10000,
          status: "PASS",
          usageKnown: true,
          usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 },
          nativeResponseIds: receipts[0].nativeResponseIds,
        });
        provider.observations.NATIVE = save(`${prefix}/observations.json`, {
          ...ids,
          sourceSha: SOURCE,
          observedBy: "Synthetic observer",
          observedAt: "2026-12-01T01:00:00.000Z",
          actions: [action("native-protocol", { protocol: protocol[providerId] })],
        });
        receipt.providers.push(provider);
        continue;
      }
      provider.productLedger = save(`${prefix}/live-acceptance.json`, {
        [providerId]: { authorization: grant, scopes, receipts, blocked: false },
      });
      provider.setup = save(`${prefix}/setup.json`, {
        ...ids,
        confirmation: "REAL_NATIVE_DIALOG",
        entryMethod: "SETTINGS_UI",
        recording: "DISABLED_DURING_KEY_ENTRY",
        storage: "electron_safe_storage",
        evidence: rawLog,
      });
      const projectRoot = path.join(root, prefix, "project");
      fs.mkdirSync(projectRoot, { recursive: true });
      let workActions = [];
      if (stage === "WORK") {
        save(`${prefix}/project/package.json`, {
          private: true,
          type: "module",
          scripts: { build: BUILD_COMMAND, test: BUILD_COMMAND },
        });
        const before = save(
          `${prefix}/before.mjs`,
          'export function greet() { return "before"; }\n',
        );
        save(`${prefix}/project/src/index.mjs`, fs.readFileSync(path.join(root, before.path)));
        save(`${prefix}/project/src/index.test.mjs`, BUILD_TEST);
        git(projectRoot, ["init", "--quiet"]);
        git(projectRoot, ["add", "--", "package.json", "src/index.mjs", "src/index.test.mjs"]);
        git(projectRoot, [
          "-c",
          "commit.gpgsign=false",
          "-c",
          `core.hooksPath=${os.devNull}`,
          "commit",
          "--quiet",
          "-m",
          "Synthetic fixture baseline",
        ]);
        const baseCommit = git(projectRoot, ["rev-parse", "HEAD"]).toString().trim();
        save(`${prefix}/project/src/index.mjs`, WORK_SOURCE);
        const after = save(`${prefix}/after.mjs`, WORK_SOURCE);
        const diff = save(
          `${prefix}/changes.diff`,
          git(projectRoot, [
            "diff",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
            baseCommit,
            "--",
          ]),
        );
        provider.workChanges = save(`${prefix}/changes.json`, {
          ...ids,
          projectRoot,
          baseCommit,
          diff,
          files: [{ path: "src/index.mjs", before, after }],
        });
        const stdout = save(
          `${prefix}/stdout.log`,
          "SYNTHETIC UNIT OUTPUT\n# live acceptance greeting\n# pass 1\n# fail 0\n",
        );
        provider.buildReceipt = save(`${prefix}/build.json`, {
          ...ids,
          command: BUILD_COMMAND,
          cwd: projectRoot,
          diffSha256: diff.sha256,
          exitCode: 0,
          startedAt: "2026-12-01T00:04:00.000Z",
          endedAt: "2026-12-01T00:04:10.000Z",
          stdout,
          stderr: save(`${prefix}/stderr.log`, ""),
          authorization: {
            method: "REAL_NATIVE_DIALOG",
            button: "Run with my account permissions",
            projectId: ids.projectId,
            cwd: projectRoot,
            command: BUILD_COMMAND,
            scope: "PROJECTS_EXACT_COMMAND",
            evidence: rawLog,
          },
        });
        const report = save(`${prefix}/offline.json`, {
          sourceSha: SOURCE,
          exitCode: 0,
          events: ["tool.failed"],
          terminalStatus: "failed",
          rawLog,
        });
        workActions = [
          action("tool-request", { operationId: `${prefix}_approve` }),
          ...["approve", "reject", "cancel", "conflict"].map((name) =>
            action(name, {
              operationId: `${prefix}_${name}`,
              ...(name === "cancel"
                ? {}
                : {
                    approvalId: `${prefix}_${name}_approval`,
                    before: name === "approve" ? before : after,
                    after,
                  }),
            }),
          ),
          action("invalid-tool-failed", {
            mode: "OFFLINE_FIXTURE",
            claimsLive: false,
            sourceSha: SOURCE,
            report,
          }),
          action("build", { buildReceiptSha256: provider.buildReceipt.sha256 }),
          action("handoff", {
            operationId: `${prefix}_approve`,
            target: "CHAT_AND_PROJECTS",
            targetConversationId: ids.conversationId,
            targetProjectId: ids.projectId,
          }),
        ];
      }
      const dbFile = path.join(root, prefix, "snapshot.sqlite");
      const db = new DatabaseSync(dbFile);
      db.exec(`CREATE TABLE desktop_projects(id TEXT PRIMARY KEY, name TEXT, root_path TEXT, template TEXT);
      CREATE TABLE conversations(id TEXT PRIMARY KEY, title TEXT, provider_id TEXT, model_id TEXT);
      CREATE TABLE messages(id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, status TEXT, model_id TEXT, content_json TEXT, seq INTEGER);
      CREATE TABLE runs(id TEXT PRIMARY KEY, project_id TEXT, model_id TEXT, status TEXT, input_tokens INTEGER, output_tokens INTEGER);
      CREATE TABLE run_events(run_id TEXT, type TEXT, payload_json TEXT, seq INTEGER);`);
      db.prepare("INSERT INTO desktop_projects VALUES (?, ?, ?, ?)").run(
        ids.projectId,
        `Live acceptance ${prefix}`,
        projectRoot,
        "node-ts",
      );
      db.prepare("INSERT INTO conversations VALUES (?, ?, ?, ?)").run(
        ids.conversationId,
        `Live acceptance ${prefix}`,
        providerId,
        ids.modelId,
      );
      if (stage === "CHAT")
        receipts.forEach((item, i) =>
          db
            .prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(
              item.messageId,
              ids.conversationId,
              "assistant",
              item.outcome,
              ids.modelId,
              JSON.stringify({
                text: "Synthetic assistant",
                operationId: item.operationId,
                operationMode: item.operationMode,
                usageKnown: true,
                usage: { inputTokens: 4, outputTokens: 3 },
              }),
              i,
            ),
        );
      if (stage === "WORK")
        receipts.forEach((item, i) => {
          const name = names[i];
          db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)").run(
            item.operationId,
            ids.projectId,
            ids.modelId,
            item.outcome,
            4,
            3,
          );
          const args = {
            path: "src/index.mjs",
            content: WORK_SOURCE,
            expectedRevision: digest(
              name === "reject" ? WORK_SOURCE : 'export function greet() { return "before"; }\n',
            ),
          };
          const callId = `${prefix}_${name}_write`;
          const events =
            name === "cancel"
              ? []
              : [
                  [
                    "tool.started",
                    {
                      toolCallId: `${callId}_read`,
                      toolName: "read_file",
                      args: { path: args.path },
                    },
                  ],
                  [
                    "tool.completed",
                    {
                      toolCallId: `${callId}_read`,
                      toolName: "read_file",
                      output: { revision: args.expectedRevision },
                    },
                  ],
                  ["tool.started", { toolCallId: callId, toolName: "write_file", args }],
                  [
                    "approval.required",
                    {
                      approvalId: `${prefix}_${name}_approval`,
                      projectId: ids.projectId,
                      toolCallId: callId,
                      toolName: "write_file",
                      payload: args,
                    },
                  ],
                  [
                    "approval.resolved",
                    {
                      approvalId: `${prefix}_${name}_approval`,
                      projectId: ids.projectId,
                      toolCallId: callId,
                      decision: name === "reject" ? "reject" : "approve_once",
                    },
                  ],
                  ...(name === "approve"
                    ? [
                        ["file.modified", { path: args.path }],
                        [
                          "tool.completed",
                          {
                            toolCallId: callId,
                            toolName: "write_file",
                            output: { created: false },
                          },
                        ],
                      ]
                    : [
                        [
                          "tool.failed",
                          {
                            toolCallId: callId,
                            toolName: "write_file",
                            error: name === "conflict" ? "REVISION_CONFLICT" : "Approval rejected",
                          },
                        ],
                      ]),
                ];
          events.push([
            item.outcome === "completed"
              ? "run.completed"
              : item.outcome === "cancelled"
                ? "run.cancelled"
                : "run.failed",
            {
              requests: 1,
              inputTokens: 4,
              outputTokens: 3,
              usageKnown: true,
              toolRounds: item.toolRounds,
            },
          ]);
          events.forEach(([type, payload], seq) =>
            db
              .prepare("INSERT INTO run_events VALUES (?, ?, ?, ?)")
              .run(item.operationId, type, JSON.stringify(payload), seq),
          );
        });
      if (stage === "WORK")
        db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(
          `${prefix}_handoff_message`,
          ids.conversationId,
          "assistant",
          "completed",
          ids.modelId,
          JSON.stringify({
            text: `Work run ${prefix}_approve\nStatus: completed\nSynthetic handoff`,
            sourceRunId: `${prefix}_approve`,
            sourceProjectId: ids.projectId,
          }),
          0,
        );
      db.close();
      provider.database = save(`${prefix}/closed.sqlite`, fs.readFileSync(dbFile));
      const beforeDatabase = save(`${prefix}/before-restart.sqlite`, fs.readFileSync(dbFile));
      const afterDatabase = save(`${prefix}/after-restart.sqlite`, fs.readFileSync(dbFile));
      const state = {
        projectId: ids.projectId,
        conversationId: ids.conversationId,
        executable: exe,
        userData: path.join(root, prefix, "userData"),
        ...(stage === "CHAT"
          ? { messageIds: [receipts.at(-1).messageId] }
          : { runIds: receipts.map((item) => item.operationId) }),
      };
      const restart = action("restart", {
        beforePid: 101,
        afterPid: 202,
        before: state,
        after: state,
        beforeDatabase,
        afterDatabase,
      });
      const actions =
        stage === "CHAT"
          ? names
              .map((feature, i) => action(feature, { operationId: receipts[i].operationId }))
              .concat(restart)
          : [...workActions, restart];
      provider.observations[stage] = save(`${prefix}/observations.json`, {
        ...ids,
        sourceSha: SOURCE,
        manifestSha256: manifest.sha256,
        observedBy: "Synthetic observer",
        observedAt: "2026-12-01T01:00:00.000Z",
        actions,
        ...(stage === "WORK"
          ? { toolRounds: 3, runCommandUsed: false, executionMode: "controlled" }
          : {}),
      });
      receipt.providers.push(provider);
    }
  const evidencePath = path.join(root, "receipt.json");
  const options = {
    evidencePath,
    expectSourceSha: SOURCE,
    expectManifestSha256: manifest.sha256,
    expectedExecutable: exe,
  };
  const verify = (selectors = {}) => {
    save("receipt.json", receipt);
    return verifyLiveEvidence({ ...options, ...selectors });
  };
  const provider = (stage = stages[0], id = selected[0]) =>
    receipt.providers.find((item) => item.providerId === id && item.stages[0] === stage);
  const editDb = (p, change) => {
    const observation = load(p.observations[p.stages[0]]);
    const restart = observation.actions.find((action) => action.feature === "restart");
    for (const ref of [p.database, restart?.beforeDatabase, restart?.afterDatabase].filter(
      Boolean,
    )) {
      const file = path.join(root, ref.path),
        db = new DatabaseSync(file);
      try {
        change(db);
      } finally {
        db.close();
      }
      ref.sha256 = digest(fs.readFileSync(file));
    }
    Object.assign(p.observations[p.stages[0]], save(p.observations[p.stages[0]].path, observation));
  };
  const editResponse = (p, change, index = 0) => {
    const usage = load(p.providerUsage),
      ref = usage.operations[index].requests[0].response;
    rewrite(ref, change);
    Object.assign(p.providerUsage, save(p.providerUsage.path, usage));
  };
  return { root, save, load, rewrite, receipt, options, verify, provider, editDb, editResponse };
}
function snapshot(root) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => {
      const file = path.join(root, entry.name);
      return entry.isDirectory() ? snapshot(file) : [[file, digest(fs.readFileSync(file))]];
    })
    .sort();
}
function editGrant(f, p, change) {
  f.rewrite(p.operatorApproval, (approval) => change(approval.authorization));
  f.rewrite(p.productLedger, (value) => change(value[p.providerId].authorization));
}

test("absent evidence remains fully BLOCKED and automatic live execution is NOT_RUN", () => {
  const result = verifyLiveEvidence();
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.automaticLiveExecution, "NOT_RUN");
  for (const provider of PROVIDERS)
    for (const stage of STAGES) assert.equal(result.matrix[provider][stage].status, "BLOCKED");
});
test("all nine independent synthetic grants validate without modifying evidence", (t) => {
  const f = fixture(t, PROVIDERS, STAGES);
  f.save("receipt.json", f.receipt);
  const before = snapshot(f.root),
    result = verifyLiveEvidence(f.options);
  assert.equal(result.status, VERIFIED);
  assert.equal(result.automaticLiveExecution, "NOT_RUN");
  assert.equal(result.operatorAuthenticity, "NOT_CRYPTOGRAPHICALLY_VERIFIED");
  for (const provider of PROVIDERS)
    for (const stage of STAGES) {
      const cell = result.matrix[provider][stage];
      assert.equal(cell.status, VERIFIED);
      assert.equal(cell.grants[0].totals.requests, stage === "NATIVE" ? 1 : 4);
      assert.equal(cell.grants[0].totals.toolRounds, stage === "WORK" ? 3 : 0);
      assert.equal(cell.grants[0].authorizationExpiredNow, true);
    }
  assert.equal(result.matrix.openai.WORK.illegalTool, "OFFLINE_FIXTURE_NOT_LIVE");
  assert.deepEqual(snapshot(f.root), before);
});
test("one provider/stage cannot pass other cells or inspect another provider's files", (t) => {
  const f = fixture(t, ["openai", "google"], ["NATIVE"]);
  f.provider("NATIVE", "google").operatorApproval.path = "missing.json";
  const result = f.verify({ providerId: "openai", stage: "NATIVE" });
  assert.equal(selectedEvidenceStatus(result, "openai", "NATIVE"), VERIFIED);
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.matrix.google.NATIVE.status, "BLOCKED");
  assert.equal(result.matrix.openai.CHAT.status, "BLOCKED");
});
test("each stage is selected independently with explicit fallback precedence", () => {
  const env = {
    EPOCANVAS_LIVE_OPENAI_WORK_EVIDENCE: "",
    EPOCANVAS_LIVE_OPENAI_EVIDENCE: "provider",
    EPOCANVAS_LIVE_EVIDENCE: "global",
  };
  assert.equal(evidencePathFor(env, "openai", "WORK"), "");
  assert.equal(evidencePathFor(env, "openai", "CHAT"), "provider");
  assert.equal(evidencePathFor(env, "google", "CHAT"), "global");
});
test("invalid selectors fail before reading evidence", () => {
  assert.throws(() => verifyLiveEvidence({ providerId: "other" }), /selector/);
  assert.throws(() => verifyLiveEvidence({ stage: "OTHER" }), /selector/);
});
test("explicit empty/missing evidence and missing external source pin fail", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  assert.throws(() => verifyLiveEvidence({ ...f.options, evidencePath: "" }), /empty/);
  assert.throws(
    () => verifyLiveEvidence({ ...f.options, evidencePath: path.join(f.root, "missing") }),
    /ENOENT/,
  );
  f.save("receipt.json", f.receipt);
  assert.throws(
    () => verifyLiveEvidence({ evidencePath: f.options.evidencePath }),
    /independently pinned/,
  );
});
test("partial grants cannot be merged into one successful stage", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]),
    p = f.provider();
  f.receipt.providers.push(structuredClone(p));
  assert.throws(f.verify, /unique|one complete grant/);
});
test("a multi-stage contribution cannot silently share/reset a budget", (t) => {
  const f = fixture(t);
  f.provider().stages.push("CHAT");
  assert.throws(f.verify, /one grant and stage/);
});
for (const filename of [
  "EpoCanvas AI Workspace.exe",
  "resources/app.asar",
  "resources/app.asar.unpacked/dist/native/epowork-job.exe",
])
  test(`installed bytes cannot be replaced: ${filename}`, (t) => {
    const f = fixture(t, ["openai"], ["CHAT"]);
    fs.appendFileSync(path.join(f.root, f.receipt.artifact.installedRoot, filename), "tampered");
    assert.throws(f.verify, /SHA-256 mismatch/);
  });
test("NATIVE-only evidence is independent of desktop artifacts", (t) => {
  const f = fixture(t, ["google"], ["NATIVE"]);
  delete f.receipt.artifact;
  assert.equal(f.verify().matrix.google.NATIVE.status, VERIFIED);
});
test("source/manifest/executable pins must come from independent inputs", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  assert.throws(() => f.verify({ expectSourceSha: "f".repeat(40) }), /exact source SHA/);
  assert.throws(() => f.verify({ expectManifestSha256: "f".repeat(64) }), /pinned manifest digest/);
  assert.throws(
    () => f.verify({ expectedExecutable: path.join(f.root, "other.exe") }),
    /tested packaged executable/,
  );
});
test("repinning observations cannot repair a wrong product authorization", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().operatorApproval, (approval) => {
    delete approval.authorization.maxInputTokens;
  });
  assert.throws(f.verify, /authorization fields/);
});
for (const change of [
  (a) => {
    a.cost.limitation = "HARD_CAP";
  },
  (a) => {
    a.cost.acknowledged = false;
  },
  (a) => {
    a.cost.hardCap = true;
  },
])
  test("false dollar hard-cap claims cannot pass", (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]);
    f.rewrite(f.provider().operatorApproval, (approval) => change(approval.authorization));
    assert.throws(f.verify, /cost/);
  });
test("changed file bytes fail without trusting a supplied hash", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  fs.appendFileSync(path.join(f.root, f.provider().observations.NATIVE.path), " ");
  assert.throws(f.verify, /SHA-256 mismatch/);
});
test("missing/partial provider usage is BLOCKED rather than manual or budget PASS", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]),
    p = f.provider();
  delete p.providerUsage;
  let result = f.verify();
  assert.equal(result.matrix.openai.CHAT.status, "BLOCKED");
  assert.equal(result.providerMatrix.openai.BUDGET_ENFORCEMENT, "BLOCKED");
  p.providerUsage = f.save("partial.json", { ...p, operations: [] });
  assert.throws(f.verify, /empty provider export/);
});
test("omitted requested operation cannot count as complete correlation", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().providerUsage, (usage) => usage.operations.pop());
  assert.equal(f.verify().matrix.openai.CHAT.status, "BLOCKED");
});
for (const change of [
  (r) => {
    delete r.body.id;
  },
  (r) => {
    delete r.body.model;
  },
  (r) => {
    r.body.model = "other-model";
  },
  (r) => {
    r.body.usage.total_tokens = 6;
  },
  (r) => {
    delete r.body.usage;
  },
])
  test("native ID/model/usage must be present and consistent", (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]);
    f.editResponse(f.provider(), change);
    assert.throws(f.verify, /native|exact model|provider input/);
  });
test("request header ID cannot substitute for the observed body response ID", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.rewrite(f.provider().nativeReceipt, (receipt) => {
    receipt.nativeResponseIds = receipt.nativeResponseIds.filter((id) => id.kind === "request");
  });
  assert.throws(f.verify, /matching product response ID/);
});
test("cross-provider ledger and native bodies cannot satisfy another grant", (t) => {
  const f = fixture(t, ["openai", "anthropic"], ["CHAT"]);
  f.provider("CHAT", "anthropic").productLedger = f.provider("CHAT", "openai").productLedger;
  assert.throws(f.verify, /missing provider/);
});
test("cross-provider native response is refused even with equal numeric usage", (t) => {
  const f = fixture(t, ["openai", "anthropic"], ["NATIVE"]);
  const p = f.provider("NATIVE", "anthropic");
  f.editResponse(p, (r) => {
    r.body = f.load(
      f.load(f.provider("NATIVE", "openai").providerUsage).operations[0].requests[0].response,
    ).body;
  });
  assert.throws(f.verify, /native Message/);
});
test("export IDs and times are tied to the actual operation", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.rewrite(f.provider().providerUsage, (usage) => {
    usage.operations[0].requests[0].recordedAt = "2026-12-01T01:00:00.000Z";
  });
  assert.throws(f.verify, /outside product operation/);
});
for (const providerId of PROVIDERS)
  test(`native observations cannot predate the completed request: ${providerId}`, (t) => {
    const f = fixture(t, [providerId], ["NATIVE"]),
      p = f.provider(),
      receipt = f.load(p.nativeReceipt),
      endedAt = Date.parse(receipt.startedAt) + receipt.elapsedMs;
    f.rewrite(p.observations.NATIVE, (observation) => {
      observation.observedAt = new Date(endedAt - 1).toISOString();
    });
    assert.throws(f.verify, /observation predates native operation/);
    f.rewrite(p.observations.NATIVE, (observation) => {
      observation.observedAt = new Date(endedAt).toISOString();
    });
    assert.equal(f.verify().matrix[providerId].NATIVE.status, VERIFIED);
  });
test("duplicate native IDs cannot pose as separate requests", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().productLedger, (value) => {
    value.openai.receipts[1].nativeResponseIds = value.openai.receipts[0].nativeResponseIds;
  });
  assert.throws(f.verify, /native ID reused/);
});
test("UNKNOWN usage locks all action and feature verdicts, even with provider exports", (t) => {
  const f = fixture(t),
    p = f.provider();
  f.rewrite(p.productLedger, (value) => {
    value.openai.receipts.at(-1).usageKnown = false;
    value.openai.blocked = true;
  });
  f.editDb(p, (db) => {
    const row = db
      .prepare("SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'run.failed'")
      .get(`${p.providerId}-WORK_conflict`);
    const payload = JSON.parse(row.payload_json);
    payload.usageKnown = false;
    db.prepare(
      "UPDATE run_events SET payload_json = ? WHERE run_id = ? AND type = 'run.failed'",
    ).run(JSON.stringify(payload), `${p.providerId}-WORK_conflict`);
  });
  const result = f.verify();
  assert.equal(result.matrix.openai.WORK.status, "BLOCKED");
  assert.equal(result.providerMatrix.openai.AGENT_TOOL_CALLING, "BLOCKED");
  assert.equal(result.providerMatrix.openai.BUDGET_ENFORCEMENT, "UNKNOWN_USAGE_LOCK_RECORDED");
});
test("continuing after UNKNOWN usage is refused", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().productLedger, (value) => {
    value.openai.blocked = true;
    value.openai.receipts[0].usageKnown = false;
  });
  assert.throws(f.verify, /after UNKNOWN/);
});
test("pending receipts cannot become zero-cost successes", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().productLedger, (value) => {
    delete value.openai.receipts[0].endedAt;
  });
  assert.throws(f.verify, /operation end/);
});
test("product usage must match raw provider exports", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().productLedger, (value) => {
    value.openai.receipts[0].inputTokens++;
  });
  assert.throws(f.verify, /provider\/product input/);
});
test("input budget and tool rounds are cumulative", (t) => {
  const f = fixture(t),
    p = f.provider();
  editGrant(f, p, (a) => {
    a.maxInputTokens = 15;
  });
  assert.throws(f.verify, /cumulative authorization/);
  editGrant(f, p, (a) => {
    a.maxInputTokens = 1000;
    a.maxAgentToolRounds = 2;
  });
  assert.throws(f.verify, /cumulative authorized agent tool rounds/);
});
for (const stage of ["CHAT", "WORK"])
  test(`operation duration is cumulative across successful and stopped/failed runs: ${stage}`, (t) => {
    const f = fixture(t, ["openai"], [stage]),
      p = f.provider();
    editGrant(f, p, (grant) => {
      grant.maxDurationMs = 40000;
    });
    assert.equal(f.verify().matrix.openai[stage].status, VERIFIED);
    editGrant(f, p, (grant) => {
      grant.maxDurationMs = 30000;
    });
    assert.throws(f.verify, /cumulative authorized duration/);
  });
test("refused zero-request operations still consume cumulative duration", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]),
    p = f.provider();
  editGrant(f, p, (grant) => {
    grant.maxDurationMs = 40000;
  });
  f.rewrite(p.productLedger, (value) => {
    value.openai.receipts.push({
      operationId: "openai-CHAT_refused",
      operation: "chat",
      startedAt: "2026-12-01T00:03:20.000Z",
      endedAt: "2026-12-01T00:03:21.000Z",
      outcome: "REFUSED_BEFORE_REQUEST",
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      usageKnown: true,
    });
  });
  assert.throws(f.verify, /cumulative authorized duration/);
});
test("stopped/cancelled receipts cannot bypass expiry or duration", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().productLedger, (value) => {
    value.openai.receipts[1].endedAt = "2026-12-03T00:00:00.000Z";
  });
  assert.throws(f.verify, /outside authorization/);
});
test("per-request output budget cannot be hidden inside a total", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.editResponse(f.provider(), (r) => {
    r.body.usage.output_tokens = 21;
    r.body.usage.total_tokens = 25;
  });
  assert.throws(f.verify, /per-request output/);
});
test("native PASS without provider export remains BLOCKED", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  delete f.provider().providerUsage;
  assert.equal(f.verify().matrix.openai.NATIVE.status, "BLOCKED");
});
test("missing manual actions report BLOCKED and not automatic PASS", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().observations.CHAT, (obs) => {
    obs.actions = obs.actions.filter((a) => a.feature !== "stream");
  });
  assert.equal(f.verify().matrix.openai.CHAT.status, "BLOCKED");
});
test("send cannot be relabelled edit/regenerate", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().productLedger, (value) => {
    value.openai.receipts[2].operationMode = "send";
  });
  assert.throws(f.verify, /operation mode/);
});
test("legacy content must still correlate exact receipt message ID and operation mode", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.editDb(f.provider(), (db) => {
    for (const row of db.prepare("SELECT id, content_json FROM messages").all()) {
      const content = JSON.parse(row.content_json);
      delete content.operationId;
      delete content.operationMode;
      db.prepare("UPDATE messages SET content_json = ? WHERE id = ?").run(
        JSON.stringify(content),
        row.id,
      );
    }
  });
  assert.equal(f.verify().matrix.openai.CHAT.status, VERIFIED);
});
test("key-stage evidence rejects screenshots and session-only storage", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]),
    p = f.provider();
  f.rewrite(p.setup, (setup) => {
    setup.evidence = f.save("key-entry.png", "synthetic");
  });
  assert.throws(f.verify, /key-stage evidence/);
});
test("SQLite provider and closed-sidecar rules are checked", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]),
    p = f.provider();
  f.editDb(p, (db) => db.exec("UPDATE conversations SET provider_id = 'google'"));
  assert.throws(f.verify, /SQLite conversation provider/);
});
test("live WAL sidecars cannot silently omit data or trigger verifier writes", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.save(f.provider().database.path + "-wal", "synthetic");
  assert.throws(f.verify, /closed, complete snapshot/);
});
test("restart needs original IDs, executable, userData and both closed snapshots", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().observations.CHAT, (obs) => {
    obs.actions.find((a) => a.feature === "restart").after.conversationId = "other";
  });
  assert.throws(f.verify, /post-restart/);
});
test("restart cannot infer persistence from PID claims and one database", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().observations.CHAT, (obs) => {
    delete obs.actions.find((a) => a.feature === "restart").beforeDatabase;
  });
  assert.throws(f.verify, /file reference/);
});
test("one operation cannot stand in for multiple Chat actions", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().observations.CHAT, (obs) => {
    obs.actions.find((a) => a.feature === "regenerate").operationId = obs.actions.find(
      (a) => a.feature === "edit",
    ).operationId;
  });
  assert.throws(f.verify, /operation mode|distinct product/);
});
for (const [sql, error] of [
  [
    "UPDATE run_events SET payload_json = json_set(payload_json, '$.payload.expectedRevision', 'bad') WHERE type = 'approval.required'",
    /arguments differ/,
  ],
  [
    "UPDATE run_events SET payload_json = json_set(payload_json, '$.output.revision', 'bad') WHERE type = 'tool.completed'",
    /matching read_file/,
  ],
])
  test("approval is bound to exact revision and the preceding read result", (t) => {
    const f = fixture(t);
    f.editDb(f.provider(), (db) => db.exec(sql));
    assert.throws(f.verify, error);
  });
test("approved write must be the actual before/after diff", (t) => {
  const f = fixture(t);
  f.rewrite(f.provider().observations.WORK, (obs) => {
    obs.actions.find((a) => a.feature === "approve").after = f.save(
      "fake-after.mjs",
      "synthetic other content",
    );
  });
  assert.throws(f.verify, /approved content differs/);
});
test("rejected/conflicting writes cannot hide actual disk changes", (t) => {
  const f = fixture(t);
  f.rewrite(f.provider().observations.WORK, (obs) => {
    obs.actions.find((a) => a.feature === "conflict").after = f.save(
      "fake-conflict.mjs",
      "changed",
    );
  });
  assert.throws(f.verify, /changed the observed file/);
});
test("explicit zero tool rounds cannot conceal actual events", (t) => {
  const f = fixture(t);
  f.rewrite(f.provider().productLedger, (value) => {
    value.openai.receipts[0].toolRounds = 0;
  });
  assert.throws(f.verify, /terminal tool rounds|conceal actual/);
});
test("round counters cannot exceed requests and final counters cannot decrease", (t) => {
  const f = fixture(t);
  f.rewrite(f.provider().productLedger, (value) => {
    value.openai.receipts[0].toolRounds = 2;
  });
  assert.throws(f.verify, /invalid product receipt tool rounds/);
});
test("legacy missing final counters uses a conservative tool upper bound", (t) => {
  const f = fixture(t),
    p = f.provider();
  f.rewrite(p.productLedger, (value) => {
    delete value.openai.receipts[0].toolRounds;
  });
  f.editDb(p, (db) =>
    db.exec(
      "UPDATE run_events SET payload_json = json_remove(payload_json, '$.toolRounds') WHERE run_id = 'openai-WORK_approve' AND type = 'run.completed'",
    ),
  );
  f.rewrite(p.observations.WORK, (obs) => {
    obs.toolRounds = 4;
  });
  const result = f.verify();
  assert.equal(
    result.matrix.openai.WORK.grants[0].toolRoundEvidence,
    "LEGACY_TOOL_EVENT_UPPER_BOUND",
  );
  assert.equal(result.matrix.openai.WORK.grants[0].totals.toolRounds, 4);
});
test("legacy missing rounds without usable tools stays blocked", (t) => {
  const f = fixture(t),
    p = f.provider();
  f.rewrite(p.productLedger, (value) => {
    delete value.openai.receipts[2].toolRounds;
  });
  f.editDb(p, (db) =>
    db.exec(
      "UPDATE run_events SET payload_json = json_remove(payload_json, '$.toolRounds') WHERE type = 'run.cancelled'",
    ),
  );
  assert.throws(f.verify, /legacy tool rounds cannot be determined/);
});
test("changed actual file and fabricated saved diff fail", (t) => {
  const f = fixture(t),
    p = f.provider();
  fs.appendFileSync(path.join(f.load(p.workChanges).projectRoot, "src/index.mjs"), "// changed\n");
  assert.throws(f.verify, /after snapshot differs/);
});
test("repinned fake diff cannot replace the actual Git diff", (t) => {
  const f = fixture(t);
  f.rewrite(f.provider().workChanges, (work) => {
    work.diff = f.save("fake.diff", "synthetic false diff\n");
  });
  assert.throws(f.verify, /saved Git diff differs/);
});
for (const kind of ["file", "directory"])
  test(`Git commondir is rejected before reading Git metadata: ${kind}`, (t) => {
    const f = fixture(t),
      gitDirectory = path.join(f.load(f.provider().workChanges).projectRoot, ".git"),
      commondir = path.join(gitDirectory, "commondir");
    if (kind === "file") fs.writeFileSync(commondir, "../unreviewed-common-directory\n");
    else fs.mkdirSync(commondir);
    const forbidden = new Set([commondir, path.join(gitDirectory, "config")]);
    const open = fs.openSync;
    t.mock.method(fs, "openSync", (file, ...args) => {
      if (typeof file === "string")
        assert.equal(forbidden.has(path.resolve(file)), false, "Git metadata must not be opened");
      return open(file, ...args);
    });
    assert.throws(f.verify, /Git common directory redirection/);
  });
test("Git includes, filters and external commands are forbidden", (t) => {
  const f = fixture(t),
    root = f.load(f.provider().workChanges).projectRoot;
  fs.appendFileSync(
    path.join(root, ".git/config"),
    '\n[filter "unexpected"]\nclean = node never-run.mjs\n',
  );
  assert.throws(f.verify, /unsafe Git/);
});
for (const [field, value, error] of [
  ["exitCode", 1, /real build exit/],
  ["diffSha256", "f".repeat(64), /built Work diff/],
  ["startedAt", "2026-11-30T00:00:00.000Z", /build outside/],
  ["endedAt", "2026-12-03T00:00:00.000Z", /build outside/],
])
  test(`build requires real scoped records: ${field}`, (t) => {
    const f = fixture(t),
      p = f.provider();
    f.rewrite(p.buildReceipt, (build) => {
      build[field] = value;
    });
    f.rewrite(p.observations.WORK, (obs) => {
      obs.actions.find((a) => a.feature === "build").buildReceiptSha256 = p.buildReceipt.sha256;
    });
    assert.throws(f.verify, error);
  });
test("handoff cannot escape the approved Chat or omit Projects", (t) => {
  const f = fixture(t);
  f.rewrite(f.provider().observations.WORK, (obs) => {
    obs.actions.find((a) => a.feature === "handoff").targetConversationId = "other";
  });
  assert.throws(f.verify, /handoff conversation scope/);
});
test("handoff text alone cannot impersonate source run/project metadata", (t) => {
  const f = fixture(t);
  f.editDb(f.provider(), (db) =>
    db.exec("UPDATE messages SET content_json = json_remove(content_json, '$.sourceRunId')"),
  );
  assert.throws(f.verify, /persisted result/);
});
test("offline illegal-tool evidence never becomes a live claim", (t) => {
  const f = fixture(t);
  f.rewrite(f.provider().observations.WORK, (obs) => {
    obs.actions.find((a) => a.feature === "invalid-tool-failed").claimsLive = true;
  });
  assert.throws(f.verify, /offline illegal-tool/);
});
test("a hidden run_command cannot pass Controlled Work", (t) => {
  const f = fixture(t);
  f.editDb(f.provider(), (db) =>
    db.exec(
      "UPDATE run_events SET payload_json = json_set(payload_json, '$.toolName', 'run_command') WHERE run_id = 'openai-WORK_cancel' AND type = 'run.cancelled'",
    ),
  );
  f.rewrite(f.provider().observations.WORK, (obs) => {
    obs.runCommandUsed = true;
  });
  assert.throws(f.verify, /run_command usage versus SQLite/);
});
for (const file of ["vault.json", ".env", "secrets/nested.json", ".codex/auth.json"]) {
  test(`credential inputs are rejected before reading: ${file}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]);
    f.provider().nativeReceipt = { path: file, sha256: "f".repeat(64) };
    assert.throws(f.verify, /credential files are forbidden/);
  });
  test(`top-level credential receipts are rejected before filesystem access: ${file}`, (t) => {
    t.mock.method(fs, "lstatSync", () => assert.fail("Credential input must not be inspected"));
    t.mock.method(fs, "openSync", () => assert.fail("Credential input must not be opened"));
    assert.throws(
      () =>
        verifyLiveEvidence({
          evidencePath: path.join(os.tmpdir(), "epocanvas-forbidden-receipt", file),
          expectSourceSha: SOURCE,
        }),
      /credential files are forbidden/,
    );
  });
}
test("CLI distinguishes absent evidence, invalid input and a selected manual verdict", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.verify();
  const script = fileURLToPath(new URL("./desktop-live-evidence.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
  };
  const run = (args) => spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
  let result = run([]);
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).automaticLiveExecution, "NOT_RUN");
  result = run(["--evidence", path.join(f.root, "missing"), "--expect-source-sha", SOURCE]);
  assert.equal(result.status, 1);
  result = run([
    "--evidence",
    f.options.evidencePath,
    "--expect-source-sha",
    SOURCE,
    "--provider",
    "openai",
    "--stage",
    "NATIVE",
  ]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.selectedStatus, VERIFIED);
  assert.equal(output.status, "BLOCKED");
  assert.equal(output.automaticLiveExecution, "NOT_RUN");
});
