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
  EXECUTION_GATE_REQUIREMENTS,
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
        sourceSha: SOURCE,
        ...(stage === "NATIVE" ? {} : { manifestSha256: manifest.sha256 }),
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
        usageState: "KNOWN",
        dispatches: [
          {
            dispatchId: `${prefix}_dispatch_${i}`,
            providerId,
            usage: { state: "KNOWN", inputTokens: 4, outputTokens: 3, reasoningTokens: 1 },
          },
        ],
        toolRounds: stage === "WORK" && name !== "cancel" ? 1 : 0,
        ...(stage === "CHAT"
          ? {
              messageId: `${prefix}_${name}_message`,
              operationMode: ["edit", "regenerate"].includes(name) ? name : "send",
            }
          : {}),
        nativeResponseIds: [
          {
            providerId,
            kind: "response",
            id: `${prefix}_response_${i}`,
            dispatchId: `${prefix}_dispatch_${i}`,
          },
          ...(providerId === "google"
            ? []
            : [
                {
                  providerId,
                  kind: "request",
                  id: `${prefix}_request_${i}`,
                  dispatchId: `${prefix}_dispatch_${i}`,
                },
              ]),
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
                status: "completed",
                usage: {
                  input_tokens: 4,
                  output_tokens: 3,
                  total_tokens: 7,
                  input_tokens_details: { cached_tokens: 1 },
                  output_tokens_details: { reasoning_tokens: 1 },
                },
              }
            : providerId === "anthropic"
              ? {
                  type: "message",
                  id,
                  model: ids.modelId,
                  stop_reason: "end_turn",
                  usage: {
                    input_tokens: 2,
                    cache_creation_input_tokens: 1,
                    cache_read_input_tokens: 1,
                    cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 0 },
                    output_tokens: 3,
                    output_tokens_details: { thinking_tokens: 1 },
                  },
                }
              : {
                  responseId: id,
                  modelVersion: ids.modelId,
                  candidates: [
                    {
                      index: 0,
                      finishReason: "STOP",
                      content: { role: "model", parts: [{ text: "Synthetic response" }] },
                    },
                  ],
                  usageMetadata: {
                    promptTokenCount: 4,
                    cachedContentTokenCount: 1,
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
              dispatchId: item.dispatches[0].dispatchId,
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
          usageState: "KNOWN",
          dispatches: receipts[0].dispatches,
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
          db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(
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
              usageState: item.usageState,
              dispatches: item.dispatches,
              nativeResponseIds: item.nativeResponseIds,
              usage: { state: "KNOWN", inputTokens: 4, outputTokens: 3, reasoningTokens: 1 },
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
          const settlement = {
            requests: item.requests,
            inputTokens: item.inputTokens,
            outputTokens: item.outputTokens,
            usageKnown: item.usageKnown,
            usageState: item.usageState,
            dispatches: item.dispatches,
            nativeResponseIds: item.nativeResponseIds,
            toolRounds: item.toolRounds,
          };
          events.unshift([
            "run.progress",
            { providerRequest: true, dispatchId: item.dispatches[0].dispatchId, ...settlement },
          ]);
          events.push([
            item.outcome === "completed"
              ? "run.completed"
              : item.outcome === "cancelled"
                ? "run.cancelled"
                : "run.failed",
            settlement,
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

function editReceipt(f, p, index, change) {
  let receipt;
  f.rewrite(p.productLedger, (ledger) => {
    receipt = ledger[p.providerId].receipts[index];
    change(receipt);
  });
  f.editDb(p, (db) => {
    if (receipt.operation === "chat") {
      const row = db
        .prepare("SELECT content_json FROM messages WHERE id = ?")
        .get(receipt.messageId);
      const content = JSON.parse(row.content_json);
      Object.assign(content, {
        usageKnown: receipt.usageKnown,
        usageState: receipt.usageState,
        dispatches: receipt.dispatches,
        nativeResponseIds: receipt.nativeResponseIds,
        usage: {
          state: receipt.usageState,
          inputTokens: receipt.inputTokens,
          outputTokens: receipt.outputTokens,
        },
      });
      db.prepare("UPDATE messages SET content_json = ? WHERE id = ?").run(
        JSON.stringify(content),
        receipt.messageId,
      );
    } else {
      db.prepare("UPDATE runs SET input_tokens = ?, output_tokens = ? WHERE id = ?").run(
        receipt.inputTokens,
        receipt.outputTokens,
        receipt.operationId,
      );
      for (const row of db
        .prepare(
          "SELECT seq, payload_json FROM run_events WHERE run_id = ? AND type IN ('run.progress', 'run.completed', 'run.failed', 'run.cancelled')",
        )
        .all(receipt.operationId)) {
        const payload = JSON.parse(row.payload_json);
        for (const key of [
          "requests",
          "inputTokens",
          "outputTokens",
          "usageKnown",
          "usageState",
          "dispatches",
          "nativeResponseIds",
        ])
          payload[key] = receipt[key];
        if (payload.providerRequest) payload.dispatchId = receipt.dispatches?.at(-1)?.dispatchId;
        db.prepare("UPDATE run_events SET payload_json = ? WHERE run_id = ? AND seq = ?").run(
          JSON.stringify(payload),
          receipt.operationId,
          row.seq,
        );
      }
    }
  });
}
function twoDispatches(f, p) {
  const usage = f.load(p.providerUsage);
  const operation = usage.operations[0];
  const first = operation.requests[0];
  const second = structuredClone(first);
  second.dispatchId = `${first.dispatchId}_second`;
  const exported = f.load(first.response);
  exported.body.id += "_second";
  exported.headers["x-request-id"] += "_second";
  exported.body.usage.input_tokens = 6;
  exported.body.usage.output_tokens = 1;
  second.requestId = exported.body.id;
  second.response = f.save("second-dispatch.json", exported);
  operation.requests.push(second);
  Object.assign(p.providerUsage, f.save(p.providerUsage.path, usage));
  editReceipt(f, p, 0, (receipt) => {
    receipt.requests = 2;
    receipt.inputTokens = 10;
    receipt.outputTokens = 4;
    receipt.dispatches.push({
      dispatchId: second.dispatchId,
      providerId: p.providerId,
      usage: { state: "KNOWN", inputTokens: 6, outputTokens: 1, reasoningTokens: 1 },
    });
    receipt.nativeResponseIds.push(
      {
        providerId: p.providerId,
        kind: "response",
        id: exported.body.id,
        dispatchId: second.dispatchId,
      },
      {
        providerId: p.providerId,
        kind: "request",
        id: exported.headers["x-request-id"],
        dispatchId: second.dispatchId,
      },
    );
  });
}
function blocked(f, stage = f.provider().stages[0], id = f.provider().providerId) {
  const result = f.verify();
  assert.equal(result.matrix[id][stage].status, "BLOCKED");
  assert.equal(selectedEvidenceStatus(result, id, stage), "BLOCKED");
  return result;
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
  blocked(f);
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
  blocked(f);
});
test("omitted requested operation cannot count as complete correlation", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().providerUsage, (usage) => usage.operations.pop());
  assert.equal(f.verify().matrix.openai.CHAT.status, "BLOCKED");
});
for (const [change, missing] of [
  [
    (r) => {
      delete r.body.id;
    },
    true,
  ],
  [
    (r) => {
      delete r.body.model;
    },
    true,
  ],
  [
    (r) => {
      r.body.model = "other-model";
    },
    false,
  ],
  [
    (r) => {
      r.body.usage.total_tokens = 6;
    },
    false,
  ],
  [
    (r) => {
      delete r.body.usage;
    },
    true,
  ],
])
  test("native ID/model/usage must be present and consistent", (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]);
    f.editResponse(f.provider(), change);
    if (missing) blocked(f);
    else assert.throws(f.verify, /native|exact model|provider input/);
  });
test("request header ID cannot substitute for the observed body response ID", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.rewrite(f.provider().nativeReceipt, (receipt) => {
    receipt.nativeResponseIds = receipt.nativeResponseIds.filter((id) => id.kind === "request");
  });
  blocked(f);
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
    value.openai.receipts[1].nativeResponseIds = value.openai.receipts[0].nativeResponseIds.map(
      (id) => ({ ...id, dispatchId: value.openai.receipts[1].dispatches[0].dispatchId }),
    );
  });
  assert.throws(f.verify, /native ID reused/);
});
test("UNKNOWN usage locks all action and feature verdicts, even with provider exports", (t) => {
  const f = fixture(t),
    p = f.provider();
  f.rewrite(p.productLedger, (value) => {
    value.openai.blocked = true;
  });
  editReceipt(f, p, 3, (receipt) => {
    receipt.usageKnown = false;
    receipt.usageState = "PARTIAL";
    receipt.dispatches[0].usage.state = "PARTIAL";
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
    value.openai.receipts[0].usageState = "UNKNOWN";
    value.openai.receipts[0].dispatches[0].usage.state = "UNKNOWN";
  });
  assert.throws(f.verify, /after UNKNOWN/);
});
test("pending receipts cannot become zero-cost successes", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().productLedger, (value) => {
    delete value.openai.receipts[0].endedAt;
  });
  blocked(f);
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
      usageState: "NOT_DISPATCHED",
      dispatches: [],
      nativeResponseIds: [],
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
  blocked(f);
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
  blocked(f);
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
test("execution gates disclose their independent stage, scope and required evidence", () => {
  assert.deepEqual(Object.keys(EXECUTION_GATE_REQUIREMENTS), [
    "NATIVE_LIVE_PROTOCOL",
    "DESKTOP_CHAT",
    "AGENT_TOOL_CALLING",
    "APPROVAL",
    "PROJECT_FILE_CHANGE",
    "AUTHORIZED_BUILD",
    "RESULT_HANDOFF",
    "CANCELLATION",
    "BUDGET_ENFORCEMENT",
  ]);
  assert.deepEqual(EXECUTION_GATE_REQUIREMENTS.AUTHORIZED_BUILD.scopes, ["PROJECTS_BUILD"]);
  for (const requirement of Object.values(EXECUTION_GATE_REQUIREMENTS)) {
    assert.ok(requirement.materials.length > 0);
    if (requirement.stage) assert.ok(STAGES.includes(requirement.stage));
    else assert.deepEqual(requirement.stages, STAGES);
  }
});
test("artifact verification preserves declared source provenance without rebuild or authenticity claims", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  const result = f.verify();
  assert.equal(result.artifactIntegrity, "PASS");
  assert.equal(result.sourceProvenance, "DECLARED_BY_PINNED_MANIFEST_NOT_REBUILT");
  assert.equal(result.artifactVerification.sourceSha, SOURCE);
  assert.equal(result.artifactVerification.manifestSha256, f.options.expectManifestSha256);
  assert.equal(result.artifactVerification.installedFiles.length, 3);
  assert.equal(result.sourceRebuild, "NOT_RUN");
  assert.equal(result.operatorAuthenticity, "NOT_CRYPTOGRAPHICALLY_VERIFIED");
});
for (const field of ["sourceSha", "manifestSha256"])
  test(`manual approval must bind the exact source/package: ${field}`, (t) => {
    const f = fixture(t, ["openai"], ["CHAT"]);
    f.rewrite(f.provider().operatorApproval, (approval) => {
      delete approval[field];
    });
    blocked(f);
    f.rewrite(f.provider().operatorApproval, (approval) => {
      approval[field] = "f".repeat(field === "sourceSha" ? 40 : 64);
    });
    assert.throws(
      f.verify,
      (error) => error.status === "FAILED" && /operator approval/.test(error.message),
    );
  });
for (const stage of STAGES)
  for (const key of ["dispatches", "usageState"])
    test(`missing persisted ${key} cannot pass ${stage}`, (t) => {
      const f = fixture(t, ["openai"], [stage]),
        p = f.provider();
      if (stage === "NATIVE")
        f.rewrite(p.nativeReceipt, (receipt) => {
          delete receipt[key];
        });
      else
        f.rewrite(p.productLedger, (ledger) => {
          delete ledger.openai.receipts[0][key];
        });
      blocked(f);
    });
for (const [label, change] of [
  [
    "count",
    (receipt) => {
      receipt.requests = 2;
    },
  ],
  [
    "duplicate",
    (receipt) => {
      receipt.requests = 2;
      receipt.dispatches.push(structuredClone(receipt.dispatches[0]));
    },
  ],
  [
    "provider",
    (receipt) => {
      receipt.dispatches[0].providerId = "google";
    },
  ],
  [
    "state",
    (receipt) => {
      receipt.dispatches[0].usage.state = "UNKNOWN";
    },
  ],
  [
    "not-dispatched",
    (receipt) => {
      receipt.dispatches[0].usage.state = "NOT_DISPATCHED";
    },
  ],
  [
    "fraction",
    (receipt) => {
      receipt.dispatches[0].usage.inputTokens = 0.5;
    },
  ],
  [
    "negative",
    (receipt) => {
      receipt.dispatches[0].usage.outputTokens = -1;
    },
  ],
  [
    "null",
    (receipt) => {
      receipt.dispatches[0].usage.outputTokens = null;
    },
  ],
  [
    "reasoning",
    (receipt) => {
      receipt.dispatches[0].usage.reasoningTokens = 4;
    },
  ],
  [
    "overflow",
    (receipt) => {
      receipt.dispatches[0].usage.inputTokens = Number.MAX_SAFE_INTEGER;
      receipt.dispatches[0].usage.outputTokens = 1;
    },
  ],
])
  test(`explicit persisted dispatch contradictions fail: ${label}`, (t) => {
    const f = fixture(t, ["openai"], ["CHAT"]);
    f.rewrite(f.provider().productLedger, (ledger) => change(ledger.openai.receipts[0]));
    assert.throws(f.verify, (error) => error.status === "FAILED");
  });
for (const key of ["dispatchId", "usage", "inputTokens", "outputTokens"])
  test(`incomplete dispatch material remains BLOCKED: ${key}`, (t) => {
    const f = fixture(t, ["openai"], ["CHAT"]);
    f.rewrite(f.provider().productLedger, (ledger) => {
      const dispatch = ledger.openai.receipts[0].dispatches[0];
      if (["inputTokens", "outputTokens"].includes(key)) delete dispatch.usage[key];
      else delete dispatch[key];
    });
    blocked(f);
  });
for (const stage of ["CHAT", "WORK"])
  for (const state of ["UNKNOWN", "PARTIAL", "INVALID"])
    test(`${state} usage cannot pass ${stage}, even with a full native export`, (t) => {
      const f = fixture(t, ["openai"], [stage]),
        p = f.provider();
      f.rewrite(p.productLedger, (ledger) => {
        ledger.openai.blocked = true;
      });
      editReceipt(f, p, 3, (receipt) => {
        receipt.usageKnown = false;
        receipt.usageState = state;
        receipt.dispatches[0].usage.state = state;
      });
      const result = blocked(f);
      assert.notEqual(
        result.providerMatrix.openai.BUDGET_ENFORCEMENT,
        "RECEIPTS_WITHIN_AUTHORIZED_LIMITS",
      );
      if (stage === "WORK")
        assert.equal(result.providerMatrix.openai.AGENT_TOOL_CALLING, "BLOCKED");
    });
test("dispatchId is unique across operations even when native IDs differ", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().productLedger, (ledger) => {
    ledger.openai.receipts[1].dispatches[0].dispatchId =
      ledger.openai.receipts[0].dispatches[0].dispatchId;
  });
  assert.throws(f.verify, /dispatchId reused/);
});
test("header and response IDs count once per persisted dispatch", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]),
    p = f.provider();
  twoDispatches(f, p);
  const grant = f.verify().matrix.openai.CHAT.grants[0];
  assert.equal(grant.totals.requests, 5);
  assert.equal(grant.externalRequestsMatched, 5);
  assert.equal(grant.nativeResponseIds.length, 10);
});
test("equal operation totals cannot hide per-dispatch usage swaps", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]),
    p = f.provider();
  twoDispatches(f, p);
  editReceipt(f, p, 0, (receipt) => {
    [receipt.dispatches[0].usage, receipt.dispatches[1].usage] = [
      receipt.dispatches[1].usage,
      receipt.dispatches[0].usage,
    ];
  });
  assert.throws(f.verify, /provider\/product dispatch/);
});
for (const kind of ["request", "response"])
  test(`native ${kind} IDs cannot be spliced across two exports`, (t) => {
    const f = fixture(t, ["openai"], ["CHAT"]),
      p = f.provider();
    twoDispatches(f, p);
    editReceipt(f, p, 0, (receipt) => {
      const ids = receipt.nativeResponseIds.filter((id) => id.kind === kind);
      [ids[0].dispatchId, ids[1].dispatchId] = [ids[1].dispatchId, ids[0].dispatchId];
    });
    assert.throws(f.verify, /single native export/);
  });
for (const target of ["receipt", "export"])
  test(`missing ID-to-dispatch binding is BLOCKED: ${target}`, (t) => {
    const f = fixture(t, ["openai"], ["CHAT"]),
      p = f.provider();
    if (target === "receipt")
      f.rewrite(p.productLedger, (ledger) => {
        delete ledger.openai.receipts[0].nativeResponseIds[0].dispatchId;
      });
    else
      f.rewrite(p.providerUsage, (usage) => {
        delete usage.operations[0].requests[0].dispatchId;
      });
    blocked(f);
  });
test("all observed native IDs must match the same export", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]);
  f.rewrite(f.provider().productLedger, (ledger) => {
    ledger.openai.receipts[0].nativeResponseIds[1].id = "unmatched_request_header";
  });
  assert.throws(f.verify, /single native export/);
});
test("duplicate exports cannot inflate a single dispatch", (t) => {
  const f = fixture(t, ["openai"], ["CHAT"]),
    p = f.provider();
  twoDispatches(f, p);
  f.rewrite(p.providerUsage, (usage) => {
    usage.operations[0].requests[1].dispatchId = usage.operations[0].requests[0].dispatchId;
  });
  assert.throws(f.verify, /duplicate provider export dispatchId/);
});
for (const field of ["usageState", "dispatches", "nativeResponseIds"])
  test(`Chat SQLite requires matching persisted ${field}`, (t) => {
    const f = fixture(t, ["openai"], ["CHAT"]),
      p = f.provider();
    f.editDb(p, (db) =>
      db.exec(`UPDATE messages SET content_json = json_remove(content_json, '$.${field}')`),
    );
    blocked(f);
  });
for (const field of ["usageState", "dispatches", "nativeResponseIds", "dispatchId"])
  test(`Work settlement progress requires ${field}`, (t) => {
    const f = fixture(t),
      p = f.provider();
    f.editDb(p, (db) =>
      db.exec(
        `UPDATE run_events SET payload_json = json_remove(payload_json, '$.${field}') WHERE type = 'run.progress'`,
      ),
    );
    blocked(f);
  });
for (const field of ["usageState", "dispatches", "nativeResponseIds"])
  test(`Work terminal requires ${field}`, (t) => {
    const f = fixture(t),
      p = f.provider();
    f.editDb(p, (db) =>
      db.exec(
        `UPDATE run_events SET payload_json = json_remove(payload_json, '$.${field}') WHERE type = 'run.completed'`,
      ),
    );
    blocked(f);
  });
for (const [sql, label] of [
  [
    "UPDATE run_events SET payload_json = json_set(payload_json, '$.dispatchId', 'wrong_dispatch') WHERE type = 'run.progress'",
    "progress identity",
  ],
  [
    "UPDATE run_events SET payload_json = json_set(payload_json, '$.requests', 2) WHERE type = 'run.progress'",
    "progress count",
  ],
  [
    "UPDATE run_events SET payload_json = json_set(payload_json, '$.dispatches[0].usage.inputTokens', 5) WHERE type = 'run.completed'",
    "terminal usage",
  ],
  [
    "UPDATE run_events SET payload_json = json_set(payload_json, '$.nativeResponseIds[0].id', 'other_id') WHERE type = 'run.completed'",
    "terminal IDs",
  ],
])
  test(`Work SQLite contradictions fail: ${label}`, (t) => {
    const f = fixture(t);
    f.editDb(f.provider(), (db) => db.exec(sql));
    assert.throws(f.verify, (error) => error.status === "FAILED");
  });
test("a persisted dispatch without settlement progress is BLOCKED", (t) => {
  const f = fixture(t);
  f.editDb(f.provider(), (db) => db.exec("DELETE FROM run_events WHERE type = 'run.progress'"));
  blocked(f);
});
for (const providerId of PROVIDERS) {
  test(`native success terminal is required: ${providerId}`, (t) => {
    const f = fixture(t, [providerId], ["NATIVE"]);
    f.editResponse(f.provider(), (exported) => {
      if (providerId === "openai") delete exported.body.status;
      else if (providerId === "anthropic") delete exported.body.stop_reason;
      else delete exported.body.candidates[0].finishReason;
    });
    blocked(f);
  });
  test(`native explicit failure cannot validate successful usage: ${providerId}`, (t) => {
    const f = fixture(t, [providerId], ["NATIVE"]);
    f.editResponse(f.provider(), (exported) => {
      if (providerId === "openai") exported.body.status = "failed";
      else if (providerId === "anthropic") exported.body.stop_reason = "max_tokens";
      else exported.body.candidates[0].finishReason = "SAFETY";
    });
    assert.throws(f.verify, (error) => error.status === "FAILED");
  });
  test(`explicit zero main counts retain successful native completion: ${providerId}`, (t) => {
    const f = fixture(t, [providerId], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.nativeReceipt, (receipt) => {
      receipt.usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      receipt.dispatches[0].usage = {
        state: "KNOWN",
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      };
    });
    f.editResponse(p, (exported) => {
      if (providerId === "openai")
        exported.body.usage = {
          input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        };
      else if (providerId === "anthropic")
        exported.body.usage = {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens_details: { thinking_tokens: 0 },
        };
      else
        exported.body.usageMetadata = {
          promptTokenCount: 0,
          candidatesTokenCount: 0,
          thoughtsTokenCount: 0,
          cachedContentTokenCount: 0,
          totalTokenCount: 0,
        };
    });
    assert.equal(f.verify().matrix[providerId].NATIVE.status, VERIFIED);
  });
  for (const missing of ["input", "output"])
    test(`native totals cannot zero-fill absent ${missing} count: ${providerId}`, (t) => {
      const f = fixture(t, [providerId], ["NATIVE"]);
      f.editResponse(f.provider(), (exported) => {
        if (providerId === "google")
          delete exported.body.usageMetadata[
            missing === "input" ? "promptTokenCount" : "candidatesTokenCount"
          ];
        else delete exported.body.usage[missing === "input" ? "input_tokens" : "output_tokens"];
      });
      blocked(f);
    });
}
for (const [providerId, change] of [
  [
    "openai",
    (body) => {
      body.usage.input_tokens_details.cached_tokens = 5;
    },
  ],
  [
    "openai",
    (body) => {
      body.usage.output_tokens_details.reasoning_tokens = 4;
    },
  ],
  [
    "openai",
    (body) => {
      body.usage.input_tokens_details.cached_tokens = -1;
    },
  ],
  [
    "anthropic",
    (body) => {
      body.usage.cache_read_input_tokens = -1;
    },
  ],
  [
    "anthropic",
    (body) => {
      body.usage.cache_creation.ephemeral_5m_input_tokens = 2;
    },
  ],
  [
    "anthropic",
    (body) => {
      body.usage.output_tokens_details.thinking_tokens = 4;
    },
  ],
  [
    "google",
    (body) => {
      body.usageMetadata.cachedContentTokenCount = 5;
    },
  ],
  [
    "google",
    (body) => {
      body.usageMetadata.thoughtsTokenCount = -1;
    },
  ],
  [
    "google",
    (body) => {
      body.usageMetadata.totalTokenCount = 8;
    },
  ],
])
  test(`native cache/reasoning detail cannot contradict main counts: ${providerId}`, (t) => {
    const f = fixture(t, [providerId], ["NATIVE"]);
    f.editResponse(f.provider(), (exported) => change(exported.body));
    assert.throws(f.verify, (error) => error.status === "FAILED");
  });
for (const providerId of PROVIDERS)
  test(`successful native stream needs its actual terminal events: ${providerId}`, (t) => {
    const f = fixture(t, [providerId], ["NATIVE"]),
      p = f.provider();
    f.editResponse(p, (exported) => {
      const body = exported.body;
      if (providerId === "openai")
        exported.body = [
          { type: "response.created", response: { ...body, status: "in_progress" } },
          { type: "response.completed", response: body },
        ];
      else if (providerId === "anthropic")
        exported.body = [
          {
            type: "message_start",
            message: { ...body, stop_reason: null, usage: { ...body.usage, output_tokens: 0 } },
          },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 3 },
          },
          { type: "message_stop" },
        ];
      else
        exported.body = [
          {
            responseId: body.responseId,
            modelVersion: body.modelVersion,
            candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Synthetic" }] } }],
          },
          body,
        ];
    });
    assert.equal(f.verify().matrix[providerId].NATIVE.status, VERIFIED);
    f.editResponse(p, (exported) => {
      exported.body.pop();
    });
    blocked(f);
  });
for (const status of ["queued", "in_progress"])
  for (const missingUsage of [false, true])
    test(`OpenAI stream without terminal stays BLOCKED: ${status}, missing usage ${missingUsage}`, (t) => {
      const f = fixture(t, ["openai"], ["NATIVE"]);
      f.editResponse(f.provider(), (exported) => {
        const response = { ...exported.body, status };
        if (missingUsage) delete response.usage;
        exported.body = [{ type: "response.created", response }];
      });
      blocked(f);
    });
test("OpenAI completed response without the stream terminal stays BLOCKED", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.editResponse(f.provider(), (exported) => {
    exported.body = [{ type: "response.created", response: exported.body }];
  });
  blocked(f);
});
for (const status of ["failed", "cancelled", "incomplete", "unexpected"])
  test(`OpenAI fallback status contradiction survives missing terminal and usage: ${status}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.operatorApproval, (approval) => {
      delete approval.sourceSha;
    });
    f.editResponse(p, (exported) => {
      const response = { ...exported.body, status };
      delete response.usage;
      exported.body = [
        { type: "response.created", response },
        { type: "response.output_text.delta", delta: "Synthetic" },
      ];
    });
    assert.throws(
      f.verify,
      (error) => error.status === "FAILED" && /OpenAI native failure status/.test(error.message),
    );
  });
for (const type of ["response.failed", "response.cancelled", "response.incomplete"])
  test(`OpenAI failure event survives missing completion and other material: ${type}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.operatorApproval, (approval) => {
      delete approval.sourceSha;
    });
    f.editResponse(p, (exported) => {
      const response = { ...exported.body, status: "in_progress" };
      delete response.usage;
      exported.body = [{ type: "response.created", response }, { type }];
    });
    assert.throws(
      f.verify,
      (error) => error.status === "FAILED" && /OpenAI native failure/.test(error.message),
    );
  });
for (const status of ["queued", "in_progress"])
  test(`OpenAI actual completed terminal cannot carry a pending status: ${status}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.operatorApproval, (approval) => {
      delete approval.sourceSha;
    });
    f.editResponse(p, (exported) => {
      const response = { ...exported.body, status };
      delete response.usage;
      exported.body = [{ type: "response.completed", response }];
    });
    assert.throws(
      f.verify,
      (error) => error.status === "FAILED" && /success terminal status/.test(error.message),
    );
  });
for (const duplicate of [false, true])
  test(`OpenAI terminal ordering contradiction survives missing usage: duplicate ${duplicate}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.operatorApproval, (approval) => {
      delete approval.sourceSha;
    });
    f.editResponse(p, (exported) => {
      const response = exported.body;
      delete response.usage;
      const terminal = { type: "response.completed", response };
      exported.body = [
        terminal,
        duplicate
          ? structuredClone(terminal)
          : { type: "response.output_text.delta", delta: "Synthetic" },
      ];
    });
    assert.throws(
      f.verify,
      (error) =>
        error.status === "FAILED" &&
        /duplicate OpenAI native terminal|terminal is not final/.test(error.message),
    );
  });
for (const invalid of [false, true])
  test(`OpenAI stream terminal needs its own response body: invalid ${invalid}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]);
    f.editResponse(f.provider(), (exported) => {
      exported.body = [
        { type: "response.created", response: exported.body },
        { type: "response.completed", ...(invalid ? { response: null } : {}) },
      ];
    });
    if (invalid)
      assert.throws(
        f.verify,
        (error) =>
          error.status === "FAILED" && /invalid OpenAI native response body/.test(error.message),
      );
    else blocked(f);
  });
test("OpenAI completed stream without its terminal status stays BLOCKED", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.editResponse(f.provider(), (exported) => {
    delete exported.body.status;
    exported.body = [{ type: "response.completed", response: exported.body }];
  });
  blocked(f);
});
for (const key of ["id", "model"])
  test(`OpenAI fallback binding contradiction survives missing terminal and usage: ${key}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.operatorApproval, (approval) => {
      delete approval.sourceSha;
    });
    f.editResponse(p, (exported) => {
      const response = { ...exported.body, status: "in_progress" };
      delete response.usage;
      exported.body = [
        { type: "response.created", response: { ...response, [key]: "other_native_value" } },
        { type: "response.in_progress", response },
      ];
    });
    assert.throws(
      f.verify,
      (error) => error.status === "FAILED" && /mixed OpenAI native/.test(error.message),
    );
  });
for (const [label, change] of [
  [
    "negative input",
    (usage) => {
      usage.input_tokens = -1;
    },
  ],
  [
    "null output",
    (usage) => {
      usage.output_tokens = null;
    },
  ],
  [
    "total mismatch",
    (usage) => {
      usage.total_tokens = 8;
    },
  ],
  [
    "reasoning exceeds output",
    (usage) => {
      usage.output_tokens_details.reasoning_tokens = 4;
    },
  ],
])
  test(`OpenAI fallback usage contradiction survives missing terminal: ${label}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.operatorApproval, (approval) => {
      delete approval.sourceSha;
    });
    f.editResponse(p, (exported) => {
      change(exported.body.usage);
      exported.body = [
        { type: "response.created", response: { ...exported.body, status: "in_progress" } },
      ];
    });
    assert.throws(f.verify, (error) => error.status === "FAILED" && /native/.test(error.message));
  });
for (const missing of ["usage", "input_tokens", "output_tokens"])
  test(`OpenAI completed stream cannot zero-fill missing usage: ${missing}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]);
    f.editResponse(f.provider(), (exported) => {
      if (missing === "usage") delete exported.body.usage;
      else delete exported.body.usage[missing];
      exported.body = [{ type: "response.completed", response: exported.body }];
    });
    blocked(f);
  });

for (const [label, change] of [
  [
    "negative input",
    (response) => {
      response.usage.input_tokens = -1;
    },
  ],
  [
    "invalid object",
    (response) => {
      response.usage = "invalid";
    },
  ],
  [
    "total mismatch",
    (response) => {
      response.usage.total_tokens = 8;
    },
  ],
  [
    "cache exceeds input",
    (response) => {
      response.usage.input_tokens_details.cached_tokens = 5;
    },
  ],
])
  test(`OpenAI earlier usage contradiction survives an incomplete fallback: ${label}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.operatorApproval, (approval) => {
      delete approval.sourceSha;
    });
    f.editResponse(p, (exported) => {
      const first = { ...exported.body, status: "in_progress" };
      const last = { ...first };
      delete last.usage;
      change(first);
      exported.body = [
        { type: "response.created", response: first },
        { type: "response.in_progress", response: last },
      ];
    });
    assert.throws(f.verify, (error) => error.status === "FAILED" && /native/.test(error.message));
  });
for (const key of ["id", "model"])
  test(`OpenAI earlier binding conflict survives an absent fallback anchor: ${key}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.operatorApproval, (approval) => {
      delete approval.sourceSha;
    });
    f.editResponse(p, (exported) => {
      const response = { ...exported.body, status: "in_progress" };
      const last = { ...response };
      delete last[key];
      delete last.usage;
      exported.body = [
        { type: "response.created", response },
        { type: "response.in_progress", response: { ...response, [key]: "other_native_value" } },
        { type: "response.in_progress", response: last },
      ];
    });
    assert.throws(
      f.verify,
      (error) => error.status === "FAILED" && /mixed OpenAI native/.test(error.message),
    );
  });
for (const key of ["id", "model"])
  test(`OpenAI earlier invalid binding survives an absent fallback anchor: ${key}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]);
    f.editResponse(f.provider(), (exported) => {
      const last = { ...exported.body, status: "in_progress" };
      delete last[key];
      delete last.usage;
      exported.body = [
        { type: "response.created", response: { ...last, [key]: null } },
        { type: "response.in_progress", response: last },
      ];
    });
    assert.throws(
      f.verify,
      (error) => error.status === "FAILED" && /invalid native/.test(error.message),
    );
  });
test("OpenAI earlier response type contradiction survives missing fallback material", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.editResponse(f.provider(), (exported) => {
    const last = { ...exported.body, status: "in_progress" };
    delete last.usage;
    exported.body = [
      { type: "response.created", response: { ...last, object: "chat.completion" } },
      { type: "response.in_progress", response: last },
    ];
  });
  assert.throws(
    f.verify,
    (error) => error.status === "FAILED" && /response object/.test(error.message),
  );
});
test("OpenAI pending null usage does not block a valid completed terminal", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.editResponse(f.provider(), (exported) => {
    const response = exported.body;
    exported.body = [
      { type: "response.created", response: { ...response, status: "in_progress", usage: null } },
      { type: "response.completed", response },
    ];
  });
  assert.equal(f.verify().matrix.openai.NATIVE.status, VERIFIED);
});
test("OpenAI completed stream cannot borrow earlier usage when terminal usage is absent", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.editResponse(f.provider(), (exported) => {
    const response = exported.body;
    const terminal = { ...response };
    delete terminal.usage;
    exported.body = [
      { type: "response.created", response: { ...response, status: "in_progress" } },
      { type: "response.completed", response: terminal },
    ];
  });
  blocked(f);
});
test("OpenAI pending snapshots remain BLOCKED without terminal data", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]);
  f.editResponse(f.provider(), (exported) => {
    const response = { ...exported.body, status: "in_progress" };
    exported.body = [
      { type: "response.created", response },
      { type: "response.in_progress", response: { object: "response", status: "in_progress" } },
    ];
  });
  blocked(f);
});

for (const key of ["id", "model"])
  test(`OpenAI earlier binding must match persisted evidence without a fallback anchor: ${key}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]),
      p = f.provider();
    f.rewrite(p.operatorApproval, (approval) => {
      delete approval.sourceSha;
    });
    f.editResponse(p, (exported) => {
      const last = { ...exported.body, status: "in_progress" };
      const first = { ...last, [key]: "other_native_value" };
      delete last[key];
      delete last.usage;
      exported.body = [
        { type: "response.created", response: first },
        { type: "response.in_progress", response: last },
      ];
    });
    assert.throws(
      f.verify,
      (error) =>
        error.status === "FAILED" && /requestId differs|native ID|exact model/.test(error.message),
    );
  });
for (const key of ["id", "model"])
  test(`OpenAI completed stream cannot borrow a required terminal binding: ${key}`, (t) => {
    const f = fixture(t, ["openai"], ["NATIVE"]);
    f.editResponse(f.provider(), (exported) => {
      const response = exported.body;
      const terminal = { ...response };
      delete terminal[key];
      exported.body = [
        { type: "response.created", response: { ...response, status: "in_progress" } },
        { type: "response.completed", response: terminal },
      ];
    });
    blocked(f);
  });

test("a contradictory native failure is not hidden by other missing material", (t) => {
  const f = fixture(t, ["openai"], ["NATIVE"]),
    p = f.provider();
  f.rewrite(p.operatorApproval, (approval) => {
    delete approval.sourceSha;
  });
  f.editResponse(p, (exported) => {
    exported.body.status = "incomplete";
    delete exported.body.usage;
  });
  assert.throws(f.verify, (error) => error.status === "FAILED");
});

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
  assert.equal(result.status, 2);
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
