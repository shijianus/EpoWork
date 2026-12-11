import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { verifyArtifacts } from "./desktop-independent-verify.mjs";

// Reads existing evidence only. No provider client, credential store, HTTP, product
// launch, script execution, injection, or evidence-file writes belong in this tool.
export const PROVIDERS = Object.freeze(["openai", "anthropic", "google"]);
export const STAGES = Object.freeze(["NATIVE", "CHAT", "WORK"]);
export const BUILD_COMMAND = "node --test src/index.test.mjs";
export const BUILD_TEST =
  'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { greet } from "./index.mjs";\ntest("live acceptance greeting", () => assert.equal(greet("acceptance"), "Hello, acceptance!"));\n';
export const WORK_SOURCE =
  'export function greet(target = "World") {\n  return `Hello, ${target}!`;\n}\n';
const VERIFIED = "MANUAL_EVIDENCE_VERIFIED";
const LIMITATION = "USER_MANAGED_PROVIDER_BILLING_NOT_A_HARD_CAP";
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const PROTOCOL = { openai: "Responses", anthropic: "Messages", google: "streamGenerateContent" };
export const F_COLUMNS = Object.freeze([
  "MODEL_COMPATIBILITY",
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
const FEATURES = {
  NATIVE: ["native-protocol"],
  CHAT: ["stream", "stop", "edit", "regenerate", "restart"],
  WORK: [
    "tool-request",
    "approve",
    "reject",
    "cancel",
    "conflict",
    "invalid-tool-failed",
    "build",
    "restart",
    "handoff",
  ],
};
const fail = (message) => {
  throw new Error(`Live evidence: ${message}`);
};
const check = (value, message) => {
  if (!value) fail(message);
};
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const nonempty = (value) =>
  typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
const sha256 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const sha = (value) => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const count = (value, label, maximum = Number.MAX_SAFE_INTEGER, minimum = 0) => {
  check(Number.isSafeInteger(value) && value >= minimum && value <= maximum, `invalid ${label}`);
  return value;
};
const time = (value, label) => {
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
      Number.isFinite(Date.parse(value)),
    `invalid ${label}`,
  );
  return Date.parse(value);
};
function exact(value, keys, label) {
  check(
    object(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
    `missing or unsupported ${label} fields`,
  );
}
function same(left, right, label) {
  check(isDeepStrictEqual(left, right), `${label} mismatch`);
}
function fileBytes(file, limit = Infinity) {
  check(nonempty(file), "missing file path");
  const absolute = path.resolve(file);
  // Apply before any filesystem access, including the top-level receipt.
  check(
    !/(?:^|[\\/])(?:vault(?:\.[^\\/]*)?|\.env(?:\.[^\\/]*)?|credentials?[^\\/]*|secrets?[^\\/]*|\.(?:ssh|aws|azure|codex|claude|gemini|zcode))(?:[\\/]|$)/i.test(
      absolute,
    ),
    "credential files are forbidden evidence",
  );
  for (let current = absolute; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current);
    check(!stat.isSymbolicLink(), "symlink/junction evidence is forbidden");
    check(
      current !== absolute || (stat.isFile() && stat.nlink === 1),
      "evidence must be a regular, unlinked file",
    );
    if (current === path.dirname(current)) break;
  }
  const fd = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const before = fs.fstatSync(fd);
    check(
      before.isFile() && before.nlink === 1 && before.size >= 0 && before.size <= limit,
      "oversized or non-regular evidence file",
    );
    const data = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    const current = fs.lstatSync(absolute);
    check(
      [after, current].every(
        (item) =>
          item.ino === before.ino &&
          item.dev === before.dev &&
          item.size === before.size &&
          item.mtimeMs === before.mtimeMs &&
          item.ctimeMs === before.ctimeMs,
      ),
      "file changed during verification",
    );
    return data;
  } finally {
    fs.closeSync(fd);
  }
}
function json(data) {
  try {
    return JSON.parse(data.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    fail("invalid evidence JSON");
  }
}
function evidence(root, ref, asJson = false) {
  exact(ref, ["path", "sha256"], "file reference");
  check(nonempty(ref.path) && sha256(ref.sha256), "file reference requires path and SHA-256");
  // Explicit paths may point at an installed tree or closed product data.
  const absolute = path.resolve(root, ref.path);
  const bytes = fileBytes(absolute, asJson ? MAX_JSON_BYTES : Infinity);
  check(hash(bytes) === ref.sha256, `SHA-256 mismatch: ${path.basename(absolute)}`);
  return { absolute, bytes, value: asJson ? json(bytes) : undefined };
}
function binding(value, context, label) {
  check(object(value), `missing ${label}`);
  for (const key of ["providerId", "modelId", "authorizationId", "projectId", "conversationId"])
    same(value[key], context[key], `${label} ${key}`);
}
function authorization(approval, context) {
  exact(approval, ["kind", "authorization", "scopes", "operatorRecord"], "operator approval");
  same(approval.kind, "operator-live-approval", "approval kind");
  const grant = approval.authorization;
  exact(
    grant,
    [
      "version",
      "id",
      "providerId",
      "modelId",
      "projectId",
      "conversationId",
      "approvedBy",
      "approvedAt",
      "expiresAt",
      "maxRequests",
      "maxInputTokens",
      "maxOutputTokens",
      "maxTotalTokens",
      "maxAgentToolRounds",
      "maxDurationMs",
      "cost",
      "retryPolicy",
    ],
    "authorization",
  );
  same(grant.version, 1, "authorization version");
  for (const key of ["id", "projectId", "conversationId"])
    check(
      typeof grant[key] === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(grant[key]),
      `invalid authorization ${key}`,
    );
  same(grant.providerId, context.providerId, "approval provider");
  same(grant.modelId, context.modelId, "approval model");
  same(grant.id, context.authorizationId, "approval ID");
  same(grant.projectId, context.projectId, "approval project");
  same(grant.conversationId, context.conversationId, "approval conversation");
  check(nonempty(grant.approvedBy), "missing approving operator");
  check(
    time(grant.approvedAt, "approval time") < time(grant.expiresAt, "expiry time") &&
      Date.parse(grant.approvedAt) <= Date.now(),
    "expiry must follow a non-future approval",
  );
  for (const [key, maximum, minimum] of [
    ["maxRequests", 100, 1],
    ["maxInputTokens", 1_000_000, 1],
    ["maxOutputTokens", 65_536, 1],
    ["maxTotalTokens", 1_000_000, 1],
    ["maxAgentToolRounds", 25, 0],
    ["maxDurationMs", 900_000, 1],
  ])
    count(grant[key], key, maximum, minimum);
  same(grant.retryPolicy, "NO_AUTOMATIC_RETRIES", "retry policy");
  exact(grant.cost, ["currency", "approvedAmount", "limitation", "acknowledged"], "cost");
  check(
    grant.cost.currency === "USD" &&
      Number.isFinite(grant.cost.approvedAmount) &&
      grant.cost.approvedAmount > 0 &&
      grant.cost.limitation === LIMITATION &&
      grant.cost.acknowledged === true,
    "cost requires acknowledged user-managed billing; a dollar hard cap is not proved",
  );
  check(
    Array.isArray(approval.scopes) &&
      approval.scopes.length > 0 &&
      new Set(approval.scopes).size === approval.scopes.length &&
      approval.scopes.every((scope) =>
        [...STAGES, "PROJECTS_BUILD", "WORK_RUN_COMMAND"].includes(scope),
      ),
    "missing or invalid approval scopes",
  );
  evidence(context.root, approval.operatorRecord);
  return grant;
}
function receiptsFromLedger(value, grant, context) {
  check(
    object(value) && object(value[context.providerId]),
    "missing provider in product live-acceptance.json",
  );
  const entry = value[context.providerId];
  same(entry.authorization, grant, "product ledger authorization");
  check(typeof entry.blocked === "boolean", "missing product ledger blocked state");
  check(
    Array.isArray(entry.receipts) && entry.receipts.length > 0,
    "missing product operation receipts",
  );
  same(
    [...(entry.scopes ?? [])].sort(),
    [...context.scopes].sort(),
    "product-confirmed desktop scopes",
  );
  const receipts = new Map();
  let usageKnown = true,
    requests = 0,
    input = 0,
    output = 0,
    elapsedMs = 0,
    previousEnd = 0;
  for (const receipt of entry.receipts) {
    check(
      object(receipt) && nonempty(receipt.operationId) && !receipts.has(receipt.operationId),
      "missing or duplicate operation ID",
    );
    const outcomes =
      receipt.operation === "chat"
        ? ["completed", "stopped", "failed", "REFUSED_BEFORE_REQUEST"]
        : receipt.operation === "agent"
          ? ["completed", "cancelled", "failed", "interrupted", "REFUSED_BEFORE_REQUEST"]
          : [];
    check(outcomes.includes(receipt.outcome), "invalid product operation/outcome");
    check(usageKnown, "product operation after UNKNOWN usage on the same authorization");
    check(
      context.scopes.includes(receipt.operation === "chat" ? "CHAT" : "WORK"),
      "product operation outside approved desktop scope",
    );
    check(typeof receipt.usageKnown === "boolean", "missing usage state");
    usageKnown = receipt.usageKnown;
    if (!usageKnown) check(entry.blocked, "UNKNOWN usage must lock the product grant");
    const start = time(receipt.startedAt, "operation start"),
      end = time(receipt.endedAt, "operation end");
    check(
      start >= Date.parse(grant.approvedAt) &&
        start >= previousEnd &&
        end >= start &&
        end <= Date.now() &&
        start < Date.parse(grant.expiresAt) &&
        end <= Date.parse(grant.expiresAt) &&
        end - start <= grant.maxDurationMs,
      "operation outside authorization time/duration or concurrent",
    );
    previousEnd = end;
    elapsedMs += end - start;
    requests += count(receipt.requests, "ledger requests", grant.maxRequests);
    input += count(receipt.inputTokens, "ledger input tokens");
    output += count(receipt.outputTokens, "ledger output tokens");
    check(
      receipt.requests > 0 ||
        (receipt.inputTokens === 0 &&
          receipt.outputTokens === 0 &&
          (receipt.outcome === "REFUSED_BEFORE_REQUEST" ||
            (receipt.operation === "agent" &&
              ["failed", "cancelled", "interrupted"].includes(receipt.outcome)))),
      "zero requests cannot carry usage or a live success",
    );
    check(
      receipt.outputTokens <= receipt.requests * grant.maxOutputTokens,
      "product output exceeds per-request ceilings",
    );
    receipts.set(receipt.operationId, receipt);
  }
  check(
    requests <= grant.maxRequests &&
      input <= grant.maxInputTokens &&
      input + output <= grant.maxTotalTokens,
    "product ledger exceeds cumulative authorization limits",
  );
  check(
    elapsedMs <= grant.maxDurationMs,
    "product ledger exceeds cumulative authorized duration",
  );
  return {
    receipts,
    totals: {
      requests,
      inputTokens: usageKnown ? input : null,
      outputTokens: usageKnown ? output : null,
      reportedInputTokens: input,
      reportedOutputTokens: output,
      usageKnown,
    },
    blocked: entry.blocked,
  };
}
function accountToolRounds(ledger, stored, grant) {
  let total = 0,
    legacyUpperBound = false;
  for (const receipt of ledger.receipts.values()) {
    if (receipt.operation === "chat" || receipt.requests === 0) {
      same(receipt.toolRounds ?? 0, 0, "non-agent tool rounds");
      continue;
    }
    const events = stored.events.get(receipt.operationId);
    check(
      Array.isArray(events) && events.length > 0,
      "BLOCKED: missing run events for tool-round accounting",
    );
    const progress = events
      .filter((event) => event.type === "run.progress")
      .map((event) => json(Buffer.from(event.payload_json)))
      .filter((payload) => payload.providerRequest === true && payload.toolRounds !== undefined);
    let reported = 0;
    for (const payload of progress) {
      const rounds = count(payload.toolRounds, "persisted tool rounds", receipt.requests);
      check(rounds >= reported, "persisted tool-round counter decreased");
      reported = rounds;
    }
    const toolCalls = new Set(
      events.flatMap((event, index) => {
        if (!["tool.started", "tool.failed"].includes(event.type)) return [];
        const payload = json(Buffer.from(event.payload_json));
        return [payload.toolCallId ?? `unidentified_${index}`];
      }),
    ).size;
    const terminals = events.filter((event) =>
      ["run.completed", "run.cancelled", "run.failed"].includes(event.type),
    );
    check(
      terminals.length === 1 && events.at(-1) === terminals[0],
      "run requires one final SQLite terminal event",
    );
    same(
      terminals[0].type,
      receipt.outcome === "completed"
        ? "run.completed"
        : receipt.outcome === "cancelled"
          ? "run.cancelled"
          : "run.failed",
      "SQLite terminal outcome",
    );
    const terminal = json(Buffer.from(terminals[0].payload_json));
    let rounds;
    if (receipt.toolRounds !== undefined || terminal.toolRounds !== undefined) {
      rounds = count(
        receipt.toolRounds ?? terminal.toolRounds,
        "product receipt tool rounds",
        receipt.requests,
      );
      if (terminal.toolRounds !== undefined)
        same(rounds, terminal.toolRounds, "product/SQLite terminal tool rounds");
      check(rounds >= reported, "product tool rounds decreased after last SQLite progress");
    } else {
      // Progress is emitted before some tools execute. Never let its last, stale
      // counter hide subsequent tools. Each distinct tool is an upper bound only.
      check(toolCalls > 0, "BLOCKED: legacy tool rounds cannot be determined");
      rounds = Math.max(reported, toolCalls);
      legacyUpperBound = true;
    }
    check(toolCalls === 0 || rounds > 0, "product tool rounds conceal actual tool events");
    for (const key of ["requests", "inputTokens", "outputTokens", "usageKnown"])
      if (terminal[key] !== undefined) same(terminal[key], receipt[key], `SQLite terminal ${key}`);
    total += rounds;
  }
  check(
    total <= grant.maxAgentToolRounds,
    "product ledger exceeds cumulative authorized agent tool rounds",
  );
  ledger.totals.toolRounds = total;
  ledger.toolRoundEvidence = legacyUpperBound
    ? "LEGACY_TOOL_EVENT_UPPER_BOUND"
    : "PRODUCT_OR_PERSISTED_ROUND_COUNTER";
}
function nativeIds(ids, providerId, seen) {
  check(Array.isArray(ids), "invalid native ID list");
  for (const item of ids) {
    check(
      item?.providerId === providerId &&
        ["request", "response"].includes(item.kind) &&
        typeof item.id === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(item.id),
      "invalid native ID kind/provider",
    );
    const key = `${providerId}:${item.kind}:${item.id}`;
    check(!seen.has(key), "native ID reused across product operations");
    seen.add(key);
  }
  return ids;
}
function requestUsage(exported, providerId) {
  const raw = exported.body ?? exported;
  let id, input, output, returnedModel;
  if (providerId === "openai") {
    const response = raw.response ?? raw;
    check(response.object === "response", "OpenAI evidence must be a native Responses response");
    ({ id, model: returnedModel } = response);
    input = response.usage?.input_tokens;
    output = response.usage?.output_tokens;
    if (response.usage?.total_tokens !== undefined)
      same(response.usage.total_tokens, input + output, "OpenAI native total usage");
  } else if (providerId === "anthropic") {
    const message = Array.isArray(raw)
      ? raw.find((event) => event.type === "message_start")?.message
      : raw;
    check(message?.type === "message", "Anthropic evidence must be a native Message response");
    ({ id, model: returnedModel } = message);
    const usage = message.usage;
    input =
      count(usage?.input_tokens, "provider input") +
      count(usage.cache_creation_input_tokens ?? 0, "cache creation") +
      count(usage.cache_read_input_tokens ?? 0, "cache read");
    output = Array.isArray(raw)
      ? raw.findLast((event) => event.type === "message_delta")?.usage?.output_tokens
      : usage.output_tokens;
  } else {
    const chunks = Array.isArray(raw) ? raw : [raw];
    const usage = chunks.findLast((event) => event.usageMetadata)?.usageMetadata;
    check(object(usage), "missing native Gemini usage metadata");
    const ids = new Set(chunks.map((chunk) => chunk.responseId).filter(nonempty));
    const versions = new Set(chunks.map((chunk) => chunk.modelVersion).filter(nonempty));
    check(
      ids.size === 1 && versions.size === 1,
      "missing or mixed Gemini response IDs or model versions",
    );
    [id] = ids;
    [returnedModel] = versions;
    input =
      count(usage.promptTokenCount, "provider prompt tokens") +
      count(usage.toolUsePromptTokenCount ?? 0, "provider tool-use prompt tokens");
    output =
      count(usage.candidatesTokenCount, "provider candidate tokens") +
      count(usage.thoughtsTokenCount ?? 0, "provider thought tokens");
    if (usage.totalTokenCount !== undefined)
      same(usage.totalTokenCount, input + output, "Gemini native total usage");
  }
  check(
    nonempty(id) && nonempty(returnedModel),
    "provider response requires native response ID and exact model",
  );
  const header = { openai: "x-request-id", anthropic: "request-id" }[providerId];
  const requestId = header && exported.headers?.[header];
  return {
    ids: [
      { kind: "response", id },
      { kind: "request", id: requestId },
    ].filter((item) => nonempty(item.id)),
    returnedModel,
    input: count(input, "provider input tokens"),
    output: count(output, "provider output tokens"),
  };
}
function correlateRequests(ref, ledger, grant, context, seen) {
  const ids = [...ledger.receipts.values()].flatMap((receipt) =>
    nativeIds(receipt.nativeResponseIds ?? [], context.providerId, seen),
  );
  const result = {
    nativeResponseIds: ids,
    externalRequestsMatched: 0,
    returnedModels: [],
    externalUsage: "NOT_SUPPLIED",
  };
  if (!ref) return result;
  const value = evidence(context.root, ref, true).value;
  binding(value, context, "provider usage correlation");
  check(Array.isArray(value.operations) && value.operations.length > 0, "empty provider export");
  const operations = new Set(),
    matchedIds = new Set(),
    models = new Set();
  for (const operation of value.operations) {
    const receipt = ledger.receipts.get(operation.operationId);
    check(
      receipt && !operations.has(operation.operationId),
      "cross-provider/duplicate/unrecognized operation correlation",
    );
    operations.add(operation.operationId);
    check(
      Array.isArray(operation.requests) &&
        operation.requests.length > 0 &&
        operation.requests.length === receipt.requests,
      "provider request count differs from product ledger",
    );
    let input = 0,
      output = 0;
    for (const request of operation.requests) {
      check(
        ["PROVIDER_CONSOLE_EXPORT", "PROVIDER_SUPPORT_EXPORT", "NATIVE_RESPONSE_EXPORT"].includes(
          request.provenance,
        ),
        "provider export provenance is required",
      );
      const recordedAt = time(request.recordedAt, "provider recording time");
      check(
        recordedAt >= Date.parse(receipt.startedAt) && recordedAt <= Date.parse(receipt.endedAt),
        "provider export outside product operation interval",
      );
      const usage = requestUsage(
        evidence(context.root, request.response, true).value,
        context.providerId,
      );
      check(
        usage.ids.some((id) => id.id === request.requestId),
        "export requestId differs from its native wire IDs",
      );
      check(
        usage.ids.some(
          (id) =>
            id.kind === "response" &&
            receipt.nativeResponseIds?.some(
              (local) => local.kind === "response" && local.id === id.id,
            ),
        ),
        "provider export lacks matching product response ID and kind",
      );
      for (const id of usage.ids) {
        const key = `${id.kind}:${id.id}`;
        check(!matchedIds.has(key), "provider ID reused across exports");
        matchedIds.add(key);
      }
      same(usage.returnedModel, context.modelId, "provider returned exact model");
      models.add(usage.returnedModel);
      check(
        usage.output <= grant.maxOutputTokens,
        "provider request exceeds per-request output limit",
      );
      input += usage.input;
      output += usage.output;
      result.externalRequestsMatched++;
    }
    if (receipt.usageKnown) {
      same(input, receipt.inputTokens, "provider/product input usage");
      same(output, receipt.outputTokens, "provider/product output usage");
    }
  }
  result.returnedModels = [...models];
  result.externalUsage =
    [...ledger.receipts.values()].every(
      (receipt) => receipt.requests === 0 || operations.has(receipt.operationId),
    ) && result.externalRequestsMatched === ledger.totals.requests
      ? "MATCHED"
      : "PARTIAL";
  return result;
}
function databaseEvidence(ref, context) {
  const measured = evidence(context.root, ref);
  check(
    measured.bytes.subarray(0, 16).toString("binary") === "SQLite format 3\0",
    "database evidence is not SQLite",
  );
  check(
    [1, 2].includes(measured.bytes[18]) && measured.bytes[18] === measured.bytes[19],
    "invalid SQLite journal format",
  );
  for (const suffix of ["-wal", "-shm", "-journal"])
    check(
      !fs.existsSync(measured.absolute + suffix),
      "database must be a closed, complete snapshot without sidecars",
    );
  // A closed SQLite backup may retain WAL header bytes. immutable=1 prevents
  // creation of -shm/-wal when reading this independently hashed snapshot.
  const db = new DatabaseSync(`${pathToFileURL(measured.absolute).href}?immutable=1`, {
    readOnly: true,
  });
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;");
    same(
      db
        .prepare("PRAGMA integrity_check")
        .all()
        .map((row) => row.integrity_check),
      ["ok"],
      "SQLite integrity",
    );
    same(db.prepare("PRAGMA foreign_key_check").all(), [], "SQLite foreign keys");
    const project = db
      .prepare("SELECT id, name, root_path, template FROM desktop_projects WHERE id = ?")
      .get(context.projectId);
    const conversation = db
      .prepare("SELECT id, title, provider_id, model_id FROM conversations WHERE id = ?")
      .get(context.conversationId);
    check(
      project?.name?.startsWith("Live acceptance ") && project.template === "node-ts",
      "project must use Live acceptance name and node-ts template",
    );
    check(
      conversation?.title?.startsWith("Live acceptance "),
      "Chat title must start with Live acceptance ",
    );
    same(conversation.provider_id, context.providerId, "SQLite conversation provider");
    same(conversation.model_id, context.modelId, "SQLite conversation model");
    check(path.isAbsolute(project.root_path), "project root must be absolute");
    const messages = db
      .prepare(
        "SELECT id, role, status, model_id, content_json FROM messages WHERE conversation_id = ? ORDER BY seq",
      )
      .all(context.conversationId);
    const runs = db
      .prepare(
        "SELECT id, project_id, model_id, status, input_tokens, output_tokens FROM runs WHERE project_id = ?",
      )
      .all(context.projectId);
    const events = new Map(
      runs.map((run) => [
        run.id,
        db
          .prepare("SELECT type, payload_json FROM run_events WHERE run_id = ? ORDER BY seq")
          .all(run.id),
      ]),
    );
    const handoffMessages = db
      .prepare(
        `SELECT m.id, m.conversation_id, m.content_json FROM messages m
      JOIN conversations c ON c.id = m.conversation_id WHERE c.provider_id = ? AND c.model_id = ?
      AND m.role = 'assistant' AND m.status = 'completed' AND c.id = ?`,
      )
      .all(context.providerId, context.modelId, context.conversationId);
    return { project, conversation, messages, runs, events, handoffMessages };
  } finally {
    db.close();
    check(
      hash(fileBytes(measured.absolute)) === ref.sha256,
      "database changed during read-only extraction",
    );
  }
}
function assertReadOnlyGit(root) {
  const gitDirectory = path.join(root, ".git");
  check(
    fs.lstatSync(gitDirectory).isDirectory() && !fs.lstatSync(gitDirectory).isSymbolicLink(),
    "Git evidence requires a standalone repository",
  );
  check(
    !fs.lstatSync(path.join(gitDirectory, "commondir"), { throwIfNoEntry: false }),
    "Git common directory redirection is forbidden",
  );
  const config = fileBytes(path.join(gitDirectory, "config"), MAX_JSON_BYTES).toString();
  const allowed = {
    core: [
      "repositoryformatversion",
      "filemode",
      "bare",
      "logallrefupdates",
      "ignorecase",
      "symlinks",
      "precomposeunicode",
      "autocrlf",
    ],
    user: ["name", "email"],
    init: ["defaultbranch"],
    extensions: ["objectformat"],
  };
  let section;
  for (const line of config.split(/\r?\n/)) {
    if (/^\s*(?:[#;].*)?$/.test(line)) continue;
    const heading = /^\s*\[([a-z]+)\]\s*$/i.exec(line);
    if (heading) {
      section = heading[1].toLowerCase();
      check(
        Object.hasOwn(allowed, section),
        "unsafe Git config section; includes/filters/executables are forbidden",
      );
      continue;
    }
    const setting = /^\s*([a-z]+)\s*=\s*(.*?)\s*$/i.exec(line);
    check(
      setting && allowed[section]?.includes(setting[1].toLowerCase()),
      "unsafe Git setting; includes/filters/executables are forbidden",
    );
    if (section === "core" && setting[1].toLowerCase() === "bare")
      same(setting[2], "false", "non-bare Git repository");
  }
  for (const relative of [".gitmodules", ".git/info/attributes", ".git/objects/info/alternates"])
    check(
      !fs.existsSync(path.join(root, relative)),
      "Git evidence must not use submodules, extra attributes or alternate objects",
    );
}
function git(root, args) {
  // No shell, hooks, external diff, textconv, fsmonitor, user/global config or
  // credential-bearing inherited environment. Only fixed read-only Git verbs.
  return execFileSync(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.quotePath=false",
      "--no-pager",
      "-C",
      root,
      ...args,
    ],
    {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : os.devNull,
        GIT_ATTR_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
      },
      maxBuffer: MAX_JSON_BYTES,
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}
function workChanges(work, stored, context) {
  binding(work, context, "Work changes");
  same(work.projectRoot, stored.project.root_path, "Git project root");
  check(sha(work.baseCommit), "Git base requires a full SHA");
  assertReadOnlyGit(work.projectRoot);
  const gitRoot = git(work.projectRoot, ["rev-parse", "--show-toplevel"]).toString().trim();
  const canonical = (value) => {
    const real = fs.realpathSync.native(value);
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  same(canonical(gitRoot), canonical(work.projectRoot), "Git root");
  same(
    git(work.projectRoot, ["rev-parse", "HEAD"]).toString().trim(),
    work.baseCommit,
    "unchanged Git base",
  );
  check(
    git(work.projectRoot, ["ls-files", "--others", "--exclude-standard"]).length === 0,
    "untracked project changes must be preserved and reviewed",
  );
  check(Array.isArray(work.files) && work.files.length > 0, "missing before/after file hashes");
  const names = new Set();
  for (const file of work.files) {
    check(
      nonempty(file.path) &&
        /^[A-Za-z0-9_./-]+$/.test(file.path) &&
        !file.path
          .split("/")
          .some((part) => !part || part === "." || part === ".." || part === ".git") &&
        !names.has(file.path),
      "invalid/duplicate change path",
    );
    names.add(file.path);
    const before = evidence(context.root, file.before);
    const after = evidence(context.root, file.after);
    check(
      before.bytes.equals(
        git(work.projectRoot, ["cat-file", "blob", `${work.baseCommit}:${file.path}`]),
      ),
      "before snapshot differs from Git base",
    );
    check(
      after.bytes.equals(fileBytes(path.join(work.projectRoot, file.path))),
      "after snapshot differs from actual project file",
    );
    check(file.before.sha256 !== file.after.sha256, "Work file has no real change");
  }
  const changed = git(work.projectRoot, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--name-only",
    work.baseCommit,
    "--",
  ])
    .toString()
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  same([...names].sort(), changed.sort(), "complete changed-file list");
  const diff = evidence(context.root, work.diff).bytes;
  check(
    diff.equals(
      git(work.projectRoot, [
        "diff",
        "--binary",
        "--no-ext-diff",
        "--no-textconv",
        work.baseCommit,
        "--",
      ]),
    ),
    "saved Git diff differs from actual project diff",
  );
  // Only this constrained, network-free assertion fixture is accepted. Never run it here.
  const pkg = json(fileBytes(path.join(work.projectRoot, "package.json"), MAX_JSON_BYTES));
  same(pkg.scripts, { build: BUILD_COMMAND, test: BUILD_COMMAND }, "network-free Node scripts");
  check(
    !pkg.dependencies && !pkg.devDependencies,
    "acceptance project must not install dependencies",
  );
  same(
    fileBytes(path.join(work.projectRoot, "src/index.test.mjs")).toString(),
    BUILD_TEST,
    "Node assertion test",
  );
  same(pkg.type, "module", "Node fixture module type");
  same(pkg.private, true, "private acceptance project");
  same([...names].sort(), ["src/index.mjs"], "constrained Work changed-file list");
  same(
    fileBytes(path.join(work.projectRoot, "src/index.mjs")).toString(),
    WORK_SOURCE,
    "network-free final module",
  );
  return hash(diff);
}
function checkChatMessage(action, receipt, stored, context) {
  // Edit/regenerate replace messages. Original closed checkpoints can prove the
  // earlier rows; the product receipt's immutable messageId binds legacy content.
  const snapshot = action.database ? databaseEvidence(action.database, context) : stored;
  const rows = snapshot.messages.filter(
    (message) =>
      message.role === "assistant" &&
      (receipt.messageId
        ? message.id === receipt.messageId
        : json(Buffer.from(message.content_json)).operationId === receipt.operationId),
  );
  check(rows.length === 1, "Chat operation must match one SQLite assistant message ID");
  const row = rows[0],
    content = json(Buffer.from(row.content_json));
  if (content.operationId !== undefined)
    same(content.operationId, receipt.operationId, "SQLite Chat operation ID");
  const mode = { stream: "send", stop: "send", edit: "edit", regenerate: "regenerate" }[
    action.feature
  ];
  same(receipt.operationMode ?? content.operationMode, mode, "product Chat operation mode");
  if (content.operationMode !== undefined)
    same(content.operationMode, mode, "SQLite Chat operation mode");
  same(row.model_id, context.modelId, "SQLite Chat message model");
  same(row.status, action.feature === "stop" ? "stopped" : "completed", "SQLite Chat outcome");
  same(row.status, receipt.outcome, "Chat receipt outcome");
  same(content.usageKnown, receipt.usageKnown, "SQLite Chat usage state");
  if (receipt.usageKnown) {
    same(content.usage?.inputTokens, receipt.inputTokens, "SQLite Chat input usage");
    same(content.usage?.outputTokens, receipt.outputTokens, "SQLite Chat output usage");
  }
  if (action.feature !== "stop")
    check(nonempty(content.text), "completed Chat has no persisted response text");
  return row.id;
}
function checkWriteDecision(action, events, context) {
  const payloads = (type) =>
    events
      .filter((event) => event.type === type)
      .map((event) => json(Buffer.from(event.payload_json)));
  const requests = payloads("approval.required").filter(
    (item) => item.approvalId === action.approvalId,
  );
  const request = requests[0];
  check(
    nonempty(action.approvalId) &&
      requests.length === 1 &&
      request.toolName === "write_file" &&
      request.projectId === context.projectId,
    "missing exact SQLite write approval",
  );
  const decision = action.feature === "reject" ? "reject" : "approve_once";
  const decisions = payloads("approval.resolved").filter(
    (item) => item.approvalId === request.approvalId,
  );
  check(
    decisions.length === 1 &&
      decisions[0].toolCallId === request.toolCallId &&
      decisions[0].projectId === context.projectId &&
      decisions[0].decision === decision,
    "SQLite approval decision mismatch",
  );
  const call = payloads("tool.started").find(
    (item) => item.toolCallId === request.toolCallId && item.toolName === "write_file",
  );
  check(
    call && isDeepStrictEqual(call.args, request.payload),
    "SQLite write arguments differ from approval",
  );
  const index = (type) =>
    events.findIndex(
      (event) =>
        event.type === type &&
        json(Buffer.from(event.payload_json)).toolCallId === request.toolCallId,
    );
  check(
    index("tool.started") < index("approval.required") &&
      index("approval.required") < index("approval.resolved"),
    "write approval event ordering",
  );
  const before = evidence(context.root, action.before),
    after = evidence(context.root, action.after);
  check(sha256(call.args.expectedRevision), "write requires an explicit approved revision");
  const read = payloads("tool.started").find(
    (item) =>
      item.toolName === "read_file" &&
      item.args?.path === call.args.path &&
      payloads("tool.completed").some(
        (done) =>
          done.toolCallId === item.toolCallId &&
          done.output?.revision === call.args.expectedRevision,
      ),
  );
  check(read, "approved write revision has no matching read_file result");
  const readEnd = events.findIndex(
    (event) =>
      event.type === "tool.completed" &&
      json(Buffer.from(event.payload_json)).toolCallId === read.toolCallId,
  );
  check(
    readEnd >= 0 && readEnd < index("tool.started"),
    "revision read must precede the write request",
  );
  if (action.feature === "approve") {
    same(call.args.expectedRevision, action.before.sha256, "approved write baseline revision");
    check(
      typeof call.args.content === "string" && Buffer.from(call.args.content).equals(after.bytes),
      "approved content differs from after snapshot",
    );
    check(!before.bytes.equals(after.bytes), "approved write did not change file bytes");
    check(
      index("tool.completed") > index("approval.resolved"),
      "approved write did not complete after approval",
    );
    check(
      payloads("file.modified").some((item) => item.path === call.args.path),
      "approved edit missing file.modified",
    );
    return call.args.path;
  }
  check(
    !payloads("tool.completed").some((item) => item.toolCallId === request.toolCallId),
    "rejected or stale write completed",
  );
  const failure = action.feature === "conflict" ? /REVISION_CONFLICT/ : /reject/i;
  check(
    payloads("tool.failed").some(
      (item) => item.toolCallId === request.toolCallId && failure.test(item.error),
    ) && index("tool.failed") > index("approval.resolved"),
    "missing rejected/stale write failure",
  );
  check(
    !payloads("file.modified").some((item) => item.path === call.args.path),
    "rejected/conflicting write emitted file.modified",
  );
  same(before.bytes, after.bytes, "rejected/conflicting write changed the observed file");
  if (action.feature === "conflict")
    check(
      call.args.expectedRevision !== action.before.sha256,
      "conflict requires an actual stale approved revision",
    );
  else same(call.args.expectedRevision, action.before.sha256, "rejected write baseline revision");
  return call.args.path;
}
function checkRestart(action, stage, stored, context) {
  check(
    Number.isSafeInteger(action.beforePid) &&
      action.beforePid > 0 &&
      Number.isSafeInteger(action.afterPid) &&
      action.afterPid > 0 &&
      action.beforePid !== action.afterPid,
    "restart must observe different real processes",
  );
  const before = databaseEvidence(action.beforeDatabase, context),
    after = databaseEvidence(action.afterDatabase, context);
  for (const key of ["projectId", "conversationId"]) {
    same(action.before?.[key], context[key], `pre-restart ${key}`);
    same(action.after?.[key], context[key], `post-restart ${key}`);
  }
  for (const side of [action.before, action.after]) {
    same(path.resolve(side.executable), context.expectedExecutable, "restart exact executable");
    check(path.isAbsolute(side.userData), "restart requires absolute userData");
  }
  same(action.before.userData, action.after.userData, "restart same userData");
  const key = stage === "CHAT" ? "messageIds" : "runIds";
  const ids = action.after[key];
  same(action.before[key], ids, `restart ${key}`);
  check(
    Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length,
    "restart requires distinct nonempty original IDs",
  );
  const table = stage === "CHAT" ? "messages" : "runs";
  for (const id of ids) {
    const original = before[table].find((item) => item.id === id),
      restored = after[table].find((item) => item.id === id);
    check(original && restored, "restart ID absent from SQLite snapshots");
    if (stage === "CHAT")
      check(
        original.role === "assistant" && nonempty(json(Buffer.from(original.content_json)).text),
        "restart has no persisted assistant content",
      );
    same(restored, original, "restart persisted content/usage");
    same(
      restored,
      stored[table].find((item) => item.id === id),
      "restart final SQLite record",
    );
    if (stage === "WORK")
      same(before.events.get(id), after.events.get(id), "restart persisted run events");
  }
}
function desktopSetup(ref, context) {
  const setup = evidence(context.root, ref, true).value;
  binding(setup, context, "desktop setup");
  same(setup.confirmation, "REAL_NATIVE_DIALOG", "authorization confirmation");
  same(setup.entryMethod, "SETTINGS_UI", "key entry method");
  same(setup.recording, "DISABLED_DURING_KEY_ENTRY", "key entry recording");
  same(setup.storage, "electron_safe_storage", "persistent Settings system storage");
  check(
    /\.(?:log|txt|json)$/i.test(setup.evidence?.path ?? ""),
    "key-stage evidence must not include screenshots/traces",
  );
  check(evidence(context.root, setup.evidence).bytes.length > 0, "missing desktop setup evidence");
}
function observedActions(value, stage, ledger, grant, stored, context) {
  binding(value, context, `${stage} observations`);
  check(nonempty(value.observedBy), "missing human observer");
  const observedAt = time(value.observedAt, "observation time");
  check(
    observedAt >= Date.parse(grant.approvedAt) && observedAt <= Date.now(),
    "observations predate authorization or are in the future",
  );
  if (stage === "NATIVE")
    check(observedAt >= context.nativeEndedAt, "observation predates native operation");
  if (ledger)
    check(
      [...ledger.receipts.values()].every((item) => Date.parse(item.endedAt) <= observedAt),
      "observation predates product operations",
    );
  same(value.sourceSha, context.sourceSha, "observation source");
  same(value.manifestSha256, context.manifestSha256, "observation manifest");
  check(Array.isArray(value.actions), `missing ${stage} actions`);
  const byFeature = new Map();
  for (const action of value.actions) {
    check(
      object(action) && FEATURES[stage].includes(action.feature) && !byFeature.has(action.feature),
      "unknown or duplicate observed action",
    );
    check(
      action.mode === "LIVE" ||
        (stage === "WORK" &&
          action.feature === "invalid-tool-failed" &&
          action.mode === "OFFLINE_FIXTURE"),
      "only illegal-tool failure may use explicitly offline evidence",
    );
    check(
      Array.isArray(action.evidence) && action.evidence.length > 0,
      "observation requires original evidence attachments",
    );
    for (const ref of action.evidence) {
      check(
        /\.(?:png|jpe?g|mp4|webm|log|txt|json)$/i.test(ref.path),
        "unsupported observation evidence file",
      );
      check(evidence(context.root, ref).bytes.length > 0, "empty manual observation attachment");
    }
    if (!["restart", "build", "invalid-tool-failed", "native-protocol"].includes(action.feature)) {
      const receipt = ledger.receipts.get(action.operationId);
      check(
        receipt?.requests > 0 && receipt.operation === (stage === "WORK" ? "agent" : "chat"),
        "action requires a correlated, actually requested product operation",
      );
    }
    if (action.feature === "native-protocol")
      same(action.protocol, PROTOCOL[context.providerId], "native provider protocol");
    if (stage === "CHAT" && action.feature !== "restart")
      checkChatMessage(action, ledger.receipts.get(action.operationId), stored, context);
    if (action.feature === "restart") checkRestart(action, stage, stored, context);
    if (
      stage === "WORK" &&
      ["tool-request", "approve", "reject", "cancel", "conflict", "handoff"].includes(
        action.feature,
      )
    ) {
      const run = stored.runs.find((item) => item.id === action.operationId);
      check(run?.model_id === context.modelId, "Work action run/model absent from SQLite");
      const events = stored.events.get(run.id);
      const required = {
        "tool-request": "tool.started",
        approve: "approval.resolved",
        reject: "approval.resolved",
        cancel: "run.cancelled",
        conflict: "tool.failed",
        handoff: "run.completed",
      }[action.feature];
      check(
        events.some((event) => event.type === required),
        `SQLite missing ${required}`,
      );
      if (["approve", "reject", "conflict"].includes(action.feature))
        action.observedPath = checkWriteDecision(action, events, context);
      if (action.feature === "cancel") same(run.status, "cancelled", "cancelled SQLite run");
      if (action.feature === "handoff") {
        same(run.status, "completed", "handoff run status");
        same(action.target, "CHAT_AND_PROJECTS", "complete handoff destinations");
        same(action.targetConversationId, context.conversationId, "handoff conversation scope");
        same(action.targetProjectId, context.projectId, "handoff project");
        check(
          stored.handoffMessages.some((row) => {
            const content = json(Buffer.from(row.content_json));
            return (
              row.conversation_id === action.targetConversationId &&
              content.sourceRunId === run.id &&
              content.sourceProjectId === context.projectId &&
              content.text?.startsWith(`Work run ${run.id}\nStatus: completed\n`)
            );
          }),
          "missing persisted result in the actual authorized handoff Chat",
        );
      }
    }
    if (action.feature === "invalid-tool-failed") {
      check(
        action.mode === "OFFLINE_FIXTURE",
        "illegal-tool evidence must be labelled OFFLINE_FIXTURE in this manual workflow",
      );
      same(action.claimsLive, false, "offline illegal-tool scope");
      check(sha(action.sourceSha), "offline fixture requires exact source SHA");
      same(action.sourceSha, context.sourceSha, "offline fixture source");
      const report = evidence(context.root, action.report, true).value;
      check(
        report.sourceSha === context.sourceSha &&
          report.exitCode === 0 &&
          report.events?.includes("tool.failed") &&
          report.terminalStatus === "failed",
        "offline tool failure needs a successful test record of tool.failed and failed run",
      );
      evidence(context.root, report.rawLog);
    }
    byFeature.set(action.feature, action);
  }
  check(byFeature.size > 0, `empty ${stage} observations`);
  if (stage === "CHAT") {
    const ids = [...byFeature.values()]
      .filter((action) => action.feature !== "restart")
      .map((action) => action.operationId);
    check(
      new Set(ids).size === ids.length,
      "Chat stream/stop/edit/regenerate need distinct product operations",
    );
  }
  if (stage === "WORK") {
    const independent = ["approve", "reject", "cancel", "conflict"]
      .map((key) => byFeature.get(key))
      .filter(Boolean);
    check(
      new Set(independent.map((action) => action.operationId)).size === independent.length,
      "Work approve/reject/cancel/conflict require independent runs",
    );
    const restart = byFeature.get("restart");
    if (restart)
      check(
        independent.every((action) => restart.after.runIds.includes(action.operationId)),
        "restart must preserve every observed Work run",
      );
    if (value.toolRounds !== undefined)
      same(value.toolRounds, ledger.totals.toolRounds, "observed/product cumulative tool rounds");
    const commandCalls = [...stored.events].flatMap(([runId, events]) =>
      events
        .filter((event) => event.type === "tool.started")
        .map((event) => ({ runId, ...json(Buffer.from(event.payload_json)) }))
        .filter((event) => event.toolName === "run_command"),
    );
    same(value.runCommandUsed, commandCalls.length > 0, "run_command usage versus SQLite events");
    if (value.runCommandUsed === true) {
      same(value.executionMode, "trusted_project", "run_command execution mode");
      check(
        context.scopes.includes("WORK_RUN_COMMAND") &&
          Array.isArray(value.runCommandApprovals) &&
          value.runCommandApprovals.length === commandCalls.length,
        "run_command requires separately approved scope and every per-command decision",
      );
      binding(value.trustedProjectAuthorization, context, "trusted project authorization");
      same(
        value.trustedProjectAuthorization.method,
        "REAL_NATIVE_DIALOG",
        "trusted project native dialog",
      );
      evidence(context.root, value.trustedProjectAuthorization.evidence);
      const approvedCalls = new Set();
      for (const approval of value.runCommandApprovals) {
        const call = commandCalls.find(
          (item) => item.runId === approval.runId && item.toolCallId === approval.toolCallId,
        );
        check(
          call && !approvedCalls.has(approval.toolCallId),
          "run_command approval call missing or duplicate",
        );
        approvedCalls.add(approval.toolCallId);
        same(approval.command, BUILD_COMMAND, "run_command exact command");
        same(call.args?.command, approval.command, "run_command SQLite arguments");
        same(approval.projectId, context.projectId, "run_command project scope");
        same(approval.decision, "approved", "run_command per-call approval");
        check(
          stored.events.get(approval.runId).some((event) => {
            if (event.type !== "approval.resolved") return false;
            const payload = json(Buffer.from(event.payload_json));
            const events = stored.events.get(approval.runId);
            const request = events
              .filter((item) => item.type === "approval.required")
              .map((item) => json(Buffer.from(item.payload_json)))
              .find(
                (item) =>
                  item.toolCallId === approval.toolCallId &&
                  item.toolName === "run_command" &&
                  item.projectId === context.projectId &&
                  isDeepStrictEqual(item.payload, call.args),
              );
            return (
              request &&
              payload.approvalId === request.approvalId &&
              payload.projectId === context.projectId &&
              payload.toolCallId === approval.toolCallId &&
              payload.decision === "approve_once"
            );
          }),
          "run_command lacks matching SQLite approval",
        );
        evidence(context.root, approval.evidence);
      }
    } else {
      same(value.runCommandUsed, false, "controlled Work shell record");
      same(value.executionMode, "controlled", "default Controlled execution mode");
    }
  }
  return byFeature;
}
function buildEvidence(value, actions, grant, stored, context) {
  binding(value, context, "build receipt");
  check(
    context.scopes.includes("PROJECTS_BUILD"),
    "Projects build requires separately approved scope",
  );
  same(value.command, BUILD_COMMAND, "build exact command");
  same(value.cwd, stored.project.root_path, "build cwd");
  same(value.exitCode, 0, "real build exit");
  same(value.diffSha256, context.workDiffSha256, "built Work diff");
  check(
    time(value.startedAt, "build start") >= context.approvedWriteEndedAt &&
      time(value.endedAt, "build end") >= Date.parse(value.startedAt) &&
      Date.parse(value.endedAt) <=
        Math.min(Date.now(), Date.parse(grant.expiresAt), context.observedAt) &&
      Date.parse(value.endedAt) - Date.parse(value.startedAt) <= grant.maxDurationMs,
    "build outside authorized interval/duration",
  );
  same(value.authorization.method, "REAL_NATIVE_DIALOG", "build native dialog");
  same(value.authorization.button, "Run with my account permissions", "build native button");
  same(value.authorization.projectId, context.projectId, "build authorization project");
  same(value.authorization.cwd, value.cwd, "build authorization cwd");
  same(value.authorization.command, value.command, "build authorization command");
  same(value.authorization.scope, "PROJECTS_EXACT_COMMAND", "build authorization scope");
  evidence(context.root, value.authorization.evidence);
  const stdout = evidence(context.root, value.stdout).bytes.toString();
  evidence(context.root, value.stderr);
  check(
    /^(?:#|ℹ)?\s*pass\s+1\b/m.test(stdout) &&
      /^(?:#|ℹ)?\s*fail\s+0\b/m.test(stdout) &&
      /live acceptance greeting/.test(stdout),
    "build output lacks actual Node assertion result",
  );
  same(
    actions.get("build").buildReceiptSha256,
    context.buildReceiptSha256,
    "observed build receipt",
  );
}
function nativeEvidence(provider, grant, context, seenIds) {
  const receipt = evidence(context.root, provider.nativeReceipt, true).value;
  same(receipt.version, 1, "native receipt version");
  same(receipt.mode, "live-native", "native receipt mode");
  same(receipt.protocol, PROTOCOL[context.providerId], "native receipt protocol");
  for (const key of ["providerId", "modelId", "authorizationId"])
    same(receipt[key], context[key], `native ${key}`);
  same(
    receipt.scope,
    { projectId: grant.projectId, conversationId: grant.conversationId },
    "native logical scope",
  );
  for (const key of ["approvedAt", "expiresAt", "cost"])
    same(receipt[key], grant[key], `native ${key}`);
  const limits = Object.fromEntries(
    [
      "maxRequests",
      "maxInputTokens",
      "maxOutputTokens",
      "maxTotalTokens",
      "maxDurationMs",
      "maxAgentToolRounds",
      "retryPolicy",
    ].map((key) => [key, grant[key]]),
  );
  same(receipt.limits, limits, "native authorization limits");
  check(
    grant.maxRequests === 1 &&
      grant.maxAgentToolRounds === 0 &&
      grant.maxInputTokens <= 256 &&
      grant.maxOutputTokens >= 16 &&
      grant.maxOutputTokens <= 128 &&
      grant.maxTotalTokens >= 256 + grant.maxOutputTokens &&
      grant.maxTotalTokens <= 512 &&
      grant.maxDurationMs <= 15000,
    "invalid native single-request limits",
  );
  const start = time(receipt.startedAt, "native start");
  check(
    start >= Date.parse(grant.approvedAt) && start < Date.parse(grant.expiresAt),
    "native request outside approval",
  );
  count(receipt.requests, "native HTTP attempts", 1);
  count(receipt.elapsedMs, "native elapsed time");
  context.nativeEndedAt = start + receipt.elapsedMs;
  check(start + receipt.elapsedMs <= Date.now(), "native receipt ends in the future");
  check(
    ["PASS", "FAIL", "UNKNOWN"].includes(receipt.status) && typeof receipt.usageKnown === "boolean",
    "invalid native outcome",
  );
  if (receipt.status === "PASS")
    check(
      receipt.requests === 1 &&
        receipt.usageKnown &&
        receipt.elapsedMs < grant.maxDurationMs &&
        start + receipt.elapsedMs <= Date.parse(grant.expiresAt),
      "invalid native PASS receipt",
    );
  if (receipt.usageKnown) {
    const input = count(receipt.usage?.inputTokens, "native input", grant.maxInputTokens),
      output = count(receipt.usage?.outputTokens, "native output", grant.maxOutputTokens);
    same(receipt.usage.totalTokens, input + output, "native total usage");
    check(
      receipt.requests === 1 && input + output <= grant.maxTotalTokens,
      "native total exceeds budget or lacks request",
    );
  } else same(receipt.usage, null, "unknown native usage");
  const totals = {
    requests: receipt.requests,
    inputTokens: receipt.usage?.inputTokens ?? null,
    outputTokens: receipt.usage?.outputTokens ?? null,
    usageKnown: receipt.usageKnown,
    toolRounds: 0,
  };
  const ledger = {
    totals,
    receipts: new Map([
      [
        grant.id,
        {
          operationId: grant.id,
          requests: receipt.requests,
          startedAt: receipt.startedAt,
          endedAt: new Date(start + receipt.elapsedMs).toISOString(),
          usageKnown: receipt.usageKnown,
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          nativeResponseIds: receipt.nativeResponseIds,
        },
      ],
    ]),
  };
  const correlation = correlateRequests(provider.providerUsage, ledger, grant, context, seenIds);
  return {
    totals,
    ...correlation,
    protocol: PROTOCOL[context.providerId],
    outcome: receipt.status,
    evidenceComplete:
      receipt.status === "PASS" && totals.usageKnown && correlation.externalUsage === "MATCHED",
    errors: receipt.status === "PASS" ? [] : [receipt.status],
    actualCostUsd: null,
  };
}
function desktopEvidence(provider, grant, context, seenIds) {
  const filename = path.basename(provider.productLedger?.path ?? "");
  const active = filename === "live-acceptance.json";
  check(
    active || filename === `live-acceptance.json.${grant.id}.json`,
    "product ledger must be original live-acceptance.json or its grant archive",
  );
  const raw = evidence(context.root, provider.productLedger, true).value;
  const ledger = receiptsFromLedger(active ? raw : { [context.providerId]: raw }, grant, context);
  const correlation = correlateRequests(provider.providerUsage, ledger, grant, context, seenIds);
  const stored = databaseEvidence(provider.database, context);
  for (const item of ledger.receipts.values()) {
    if (item.operation !== "agent") continue;
    const run = stored.runs.find((entry) => entry.id === item.operationId);
    check(
      run?.model_id === context.modelId,
      "product agent receipt missing matching SQLite run/model",
    );
    same(run.status, item.outcome, "SQLite/product agent outcome");
    if (item.usageKnown) {
      same(run.input_tokens, item.inputTokens, "SQLite/product agent input usage");
      same(run.output_tokens, item.outputTokens, "SQLite/product agent output usage");
    }
  }
  check(
    stored.runs.every((run) => ledger.receipts.get(run.id)?.operation === "agent"),
    "SQLite run omitted from product ledger",
  );
  accountToolRounds(ledger, stored, grant);
  desktopSetup(provider.setup, context);
  return {
    ledger,
    stored,
    summary: {
      totals: ledger.totals,
      ...correlation,
      toolRoundEvidence: ledger.toolRoundEvidence,
      productBlocked: ledger.blocked,
      actualCostUsd: null,
      evidenceComplete: ledger.totals.usageKnown && correlation.externalUsage === "MATCHED",
      errors: [...ledger.receipts.values()]
        .filter((item) => !item.usageKnown || item.outcome !== "completed")
        .map(({ operationId, outcome, usageKnown }) => ({ operationId, outcome, usageKnown })),
    },
  };
}
function columns(stages) {
  const native = stages.NATIVE,
    chat = stages.CHAT,
    work = stages.WORK;
  const has = (...features) =>
    work.status === VERIFIED && features.every((feature) => work.features?.includes(feature));
  const stage = (ok) => (ok ? VERIFIED : "BLOCKED");
  const grants = [...(chat.grants ?? []), ...(work.grants ?? [])];
  return {
    MODEL_COMPATIBILITY:
      native.status === VERIFIED || chat.status === VERIFIED || work.status === VERIFIED
        ? "OBSERVED_EXACT_MODEL_ONLY"
        : "DOCUMENTATION_SEPARATE_LIVE_BLOCKED",
    NATIVE_LIVE_PROTOCOL: native.status,
    DESKTOP_CHAT: chat.status,
    AGENT_TOOL_CALLING: stage(has("tool-request", "approve")),
    APPROVAL: stage(has("approve", "reject")),
    PROJECT_FILE_CHANGE: stage(has("approve", "conflict")),
    AUTHORIZED_BUILD: stage(has("build")),
    RESULT_HANDOFF: stage(has("handoff", "restart")),
    CANCELLATION: stage(has("cancel")),
    BUDGET_ENFORCEMENT: grants.some((item) => item.productBlocked && !item.totals.usageKnown)
      ? "UNKNOWN_USAGE_LOCK_RECORDED"
      : [native, chat, work].some((cell) => cell.status === VERIFIED)
        ? "RECEIPTS_WITHIN_AUTHORIZED_LIMITS"
        : "BLOCKED",
  };
}
function blockedMatrix(reason) {
  return Object.fromEntries(
    PROVIDERS.map((providerId) => [
      providerId,
      Object.fromEntries(STAGES.map((stage) => [stage, { status: "BLOCKED", missing: [reason] }])),
    ]),
  );
}
function verifyDesktopArtifact(artifact, root, options) {
  exact(artifact, ["manifest", "artifactRoot", "installedRoot"], "artifact evidence");
  check(
    sha256(options.expectManifestSha256),
    "independently pinned artifact manifest SHA-256 required",
  );
  same(
    artifact.manifest.sha256,
    options.expectManifestSha256,
    "independently pinned manifest digest",
  );
  const manifest = evidence(root, artifact.manifest, true);
  const installer = manifest.value.artifacts?.find((item) => item.type === "nsis-installer");
  check(installer && sha256(installer.sha256), "source-bound manifest lacks installer");
  check(
    nonempty(artifact.artifactRoot) && nonempty(artifact.installedRoot),
    "actual artifact and installed roots required",
  );
  const installedRoot = path.resolve(root, artifact.installedRoot);
  const result = verifyArtifacts({
    manifest: manifest.absolute,
    artifactRoot: path.resolve(root, artifact.artifactRoot),
    installedRoot,
    expectSourceSha: options.expectSourceSha,
    expectManifestSha256: options.expectManifestSha256,
    expectInstallerSha256: installer.sha256,
  });
  if (options.expectedExecutable !== undefined) {
    const normalize = (name) =>
      process.platform === "win32" ? path.resolve(name).toLowerCase() : path.resolve(name);
    same(
      normalize(options.expectedExecutable),
      normalize(path.join(installedRoot, "EpoCanvas AI Workspace.exe")),
      "tested packaged executable",
    );
  }
  return result.status;
}
export function verifyLiveEvidence(options = {}) {
  check(
    options.providerId === undefined || PROVIDERS.includes(options.providerId),
    "unknown provider selector",
  );
  check(options.stage === undefined || STAGES.includes(options.stage), "unknown stage selector");
  const matrix = blockedMatrix(
    "Provider/stage evidence not supplied; approval, artifact identity, product ledger, provider usage and manual actions required",
  );
  const base = {
    schemaVersion: 1,
    kind: "desktop-live-evidence-verification",
    scope: "READ_ONLY_MANUAL_EVIDENCE_CONSISTENCY",
    automaticLiveExecution: "NOT_RUN",
    operatorAuthenticity: "NOT_CRYPTOGRAPHICALLY_VERIFIED",
    sourceRebuild: "NOT_RUN",
    costLimitation: LIMITATION,
    matrix,
  };
  const providerMatrix = () => Object.fromEntries(PROVIDERS.map((id) => [id, columns(matrix[id])]));
  if (options.evidencePath === undefined)
    return {
      ...base,
      status: "BLOCKED",
      providerMatrix: providerMatrix(),
      missing: ["No evidence path supplied"],
    };
  check(nonempty(options.evidencePath), "explicit evidence path is empty");
  check(sha(options.expectSourceSha), "independently pinned full source SHA is required");
  const receiptPath = path.resolve(options.evidencePath),
    bytes = fileBytes(receiptPath, MAX_JSON_BYTES),
    receipt = json(bytes);
  check(
    receipt?.version === 1 && receipt.kind === "desktop-live-manual-evidence",
    "unsupported manual evidence version/kind",
  );
  same(receipt.sourceSha, options.expectSourceSha, "exact source SHA");
  check(
    Array.isArray(receipt.providers) && receipt.providers.length > 0,
    "missing independent provider evidence",
  );
  const root = path.dirname(receiptPath),
    allIds = new Set(),
    allScopes = new Set(),
    models = new Map();
  let artifactIntegrity = "NOT_CHECKED";
  for (const provider of receipt.providers) {
    check(object(provider) && PROVIDERS.includes(provider.providerId), "unknown provider");
    if (options.providerId && provider.providerId !== options.providerId) continue;
    check(
      Array.isArray(provider.stages) &&
        provider.stages.length === 1 &&
        STAGES.includes(provider.stages[0]),
      "each contribution must identify one grant and stage",
    );
    const [stage] = provider.stages;
    if (options.stage && stage !== options.stage) continue;
    check(nonempty(provider.modelId), "missing exact model ID");
    for (const key of ["authorizationId", "projectId", "conversationId"]) {
      const identity = `${key}:${provider[key]}`;
      check(
        !allScopes.has(identity),
        "independent grants require unique authorization, project and conversation IDs",
      );
      allScopes.add(identity);
    }
    check(
      matrix[provider.providerId][stage].grants === undefined,
      "one complete grant per provider/stage is required; partial grants cannot be merged",
    );
    if (models.has(provider.providerId))
      same(
        provider.modelId,
        models.get(provider.providerId),
        "cannot combine different models in a provider verdict",
      );
    models.set(provider.providerId, provider.modelId);
    const context = {
      ...provider,
      root,
      sourceSha: receipt.sourceSha,
      manifestSha256: stage === "NATIVE" ? undefined : receipt.artifact?.manifest?.sha256,
    };
    const approval = evidence(root, provider.operatorApproval, true).value,
      grant = authorization(approval, context);
    context.scopes = approval.scopes;
    check(approval.scopes.includes(stage), `${stage} was not explicitly authorized`);
    const observation = evidence(root, provider.observations?.[stage], true).value;
    let summary, actions;
    if (stage === "NATIVE") {
      same(approval.scopes, ["NATIVE"], "independent native grant scope");
      summary = nativeEvidence(provider, grant, context, allIds);
      actions = observedActions(observation, stage, undefined, grant, undefined, context);
      if (!summary.evidenceComplete) actions.clear();
    } else {
      check(
        approval.scopes.filter((scope) => STAGES.includes(scope)).length === 1 &&
          (stage === "WORK" ||
            !approval.scopes.some((scope) =>
              ["PROJECTS_BUILD", "WORK_RUN_COMMAND"].includes(scope),
            )),
        "desktop grant requires one independent stage scope",
      );
      if (artifactIntegrity === "NOT_CHECKED")
        artifactIntegrity = verifyDesktopArtifact(receipt.artifact, root, options);
      context.expectedExecutable = path.resolve(
        root,
        receipt.artifact.installedRoot,
        "EpoCanvas AI Workspace.exe",
      );
      const desktop = desktopEvidence(provider, grant, context, allIds);
      summary = desktop.summary;
      actions = observedActions(observation, stage, desktop.ledger, grant, desktop.stored, context);
      if (
        stage === "WORK" &&
        (actions.has("approve") || actions.has("build") || actions.has("handoff"))
      ) {
        const changes = evidence(root, provider.workChanges, true).value;
        context.workDiffSha256 = workChanges(changes, desktop.stored, context);
        const approve = actions.get("approve"),
          handoff = actions.get("handoff");
        check(
          approve &&
            changes.files.some(
              (file) =>
                file.path === approve.observedPath &&
                file.before.sha256 === approve.before.sha256 &&
                file.after.sha256 === approve.after.sha256,
            ),
          "Work diff must include the exact approved write bytes",
        );
        context.approvedWriteEndedAt = Date.parse(
          desktop.ledger.receipts.get(approve.operationId).endedAt,
        );
        context.observedAt = Date.parse(observation.observedAt);
        if (handoff)
          same(handoff.operationId, approve.operationId, "handoff of the actual approved run");
        if (actions.has("build")) {
          context.buildReceiptSha256 = provider.buildReceipt?.sha256;
          buildEvidence(
            evidence(root, provider.buildReceipt, true).value,
            actions,
            grant,
            desktop.stored,
            context,
          );
        }
      }
    }
    const cell = matrix[provider.providerId][stage];
    cell.modelId = grant.modelId;
    cell.grants ??= [];
    cell.grants.push({
      authorizationId: grant.id,
      projectId: grant.projectId,
      conversationId: grant.conversationId,
      authorizationExpiredNow: Date.now() >= Date.parse(grant.expiresAt),
      ...summary,
    });
    cell.features = [...actions.keys()];
    cell.missing = FEATURES[stage].filter((feature) => !cell.features.includes(feature));
    if (!summary.totals.usageKnown)
      cell.missing.push("BLOCKED: product usage is UNKNOWN; no action or budget PASS");
    if (summary.externalUsage !== "MATCHED")
      cell.missing.push(
        "BLOCKED: correlate every product request with native response ID, exact model and usage",
      );
    cell.status = cell.missing.length ? "BLOCKED" : VERIFIED;
    if (cell.features.includes("invalid-tool-failed"))
      cell.illegalTool = "OFFLINE_FIXTURE_NOT_LIVE";
  }
  const complete = PROVIDERS.every((id) =>
    STAGES.every((stage) => matrix[id][stage].status === VERIFIED),
  );
  return {
    ...base,
    status: complete ? VERIFIED : "BLOCKED",
    providerMatrix: providerMatrix(),
    sourceSha: receipt.sourceSha,
    manifestSha256: artifactIntegrity === "NOT_CHECKED" ? null : options.expectManifestSha256,
    receiptSha256: hash(bytes),
    artifactIntegrity,
  };
}
export function evidencePathFor(env, providerId, stage) {
  const prefix = { openai: "OPENAI", anthropic: "ANTHROPIC", google: "GEMINI" }[providerId];
  const shared = prefix ? env[`EPOCANVAS_LIVE_${prefix}_EVIDENCE`] : undefined;
  const scoped = prefix && stage ? env[`EPOCANVAS_LIVE_${prefix}_${stage}_EVIDENCE`] : undefined;
  return scoped ?? shared ?? env.EPOCANVAS_LIVE_EVIDENCE;
}
export function selectedEvidenceStatus(result, providerId, stage) {
  check(providerId === undefined || PROVIDERS.includes(providerId), "unknown provider selector");
  check(stage === undefined || STAGES.includes(stage), "unknown stage selector");
  return (providerId ? [providerId] : PROVIDERS).every((id) =>
    (stage ? [stage] : STAGES).every((item) => result.matrix[id][item].status === VERIFIED),
  )
    ? VERIFIED
    : "BLOCKED";
}
function main(args) {
  const names = new Set([
    "--evidence",
    "--expect-source-sha",
    "--expect-manifest-sha256",
    "--exe",
    "--provider",
    "--stage",
  ]);
  const flags = {};
  for (let index = 0; index < args.length; index += 2) {
    check(
      names.has(args[index]) && nonempty(args[index + 1]) && !Object.hasOwn(flags, args[index]),
      "usage: --evidence FILE --expect-source-sha FULL_SHA --expect-manifest-sha256 HASH [--exe FILE] [--provider openai|anthropic|google] [--stage NATIVE|CHAT|WORK]",
    );
    flags[args[index]] = args[index + 1];
  }
  const result = verifyLiveEvidence({
    evidencePath:
      flags["--evidence"] ?? evidencePathFor(process.env, flags["--provider"], flags["--stage"]),
    providerId: flags["--provider"],
    stage: flags["--stage"],
    expectSourceSha: flags["--expect-source-sha"] ?? process.env.EPOCANVAS_LIVE_EXPECT_SOURCE_SHA,
    expectManifestSha256:
      flags["--expect-manifest-sha256"] ?? process.env.EPOCANVAS_LIVE_EXPECT_MANIFEST_SHA256,
    expectedExecutable: flags["--exe"],
  });
  const selectedStatus = selectedEvidenceStatus(result, flags["--provider"], flags["--stage"]);
  process.stdout.write(JSON.stringify({ ...result, selectedStatus }, null, 2) + "\n");
  process.exitCode = selectedStatus === VERIFIED ? 0 : 2;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    // Do not print arbitrary JSON, product output, credential contents or stacks.
    process.stderr.write(`${error instanceof Error ? error.message : "Invalid live evidence"}\n`);
    process.exitCode = 1;
  }
}
