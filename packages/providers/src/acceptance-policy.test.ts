import { describe, expect, it, vi } from "vitest";
import {
  AcceptanceAuthorizationSchema,
  AcceptanceBudget,
  AcceptanceLimitsSchema,
  parseAcceptanceAuthorization,
  parseAcceptanceLimits,
  type AcceptanceAuthorization,
} from "./acceptance-policy.js";
import {
  createLiveTestFetch,
  NATIVE_PROBE_PROMPT,
  type LiveTestBudget,
} from "./live-test-policy.js";

const now = Date.parse("2026-12-08T00:00:00Z");
function authorization(overrides: Partial<AcceptanceAuthorization> = {}): AcceptanceAuthorization {
  return {
    version: 1,
    id: "acceptance_1",
    providerId: "openai",
    modelId: "gpt-6.1-sol",
    projectId: "project_1",
    conversationId: "conversation_2",
    approvedBy: "local-user",
    approvedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    maxRequests: 3,
    maxInputTokens: 1000,
    maxOutputTokens: 100,
    maxTotalTokens: 1200,
    maxAgentToolRounds: 2,
    maxDurationMs: 30_000,
    retryPolicy: "NO_AUTOMATIC_RETRIES",
    cost: {
      currency: "USD",
      approvedAmount: 0.1,
      limitation: "USER_MANAGED_PROVIDER_BILLING_NOT_A_HARD_CAP",
      acknowledged: true,
    },
    ...overrides,
  };
}
function budget(overrides: Partial<AcceptanceAuthorization> = {}) {
  return new AcceptanceBudget(authorization(overrides), { now: () => now });
}

describe("scoped acceptance authorization", () => {
  it("requires independent project and conversation scopes and an explicit billing acknowledgement", () => {
    const parsed = parseAcceptanceAuthorization(authorization(), now);
    expect(parsed.projectId).toBe("project_1");
    expect(parsed.conversationId).toBe("conversation_2");
    expect(parsed.cost.limitation).toBe("USER_MANAGED_PROVIDER_BILLING_NOT_A_HARD_CAP");
    for (const key of ["id", "projectId", "conversationId", "cost", "approvedBy"] as const) {
      const missing: Record<string, unknown> = { ...authorization() };
      delete missing[key];
      expect(() => parseAcceptanceAuthorization(missing, now)).toThrow();
    }
  });
  it.each(["../grant", "a/b", "a\\b", "a.b", "a:b", "", "a".repeat(121)])(
    "rejects unsafe authorization archive id %s",
    (id) =>
      expect(AcceptanceAuthorizationSchema.safeParse(authorization({ id })).success).toBe(false),
  );
  it("strictly rejects extra fields, alternate billing claims and automatic retries", () => {
    const valid = authorization();
    for (const value of [
      { ...valid, ignored: true },
      { ...valid, scope: { projectId: "another" } },
      { ...valid, cost: { ...valid.cost, hardCap: true } },
      { ...valid, cost: { ...valid.cost, limitation: "HARD_CAP" } },
      { ...valid, cost: { ...valid.cost, acknowledged: false } },
      { ...valid, cost: { ...valid.cost, approvedAmount: 0 } },
      { ...valid, cost: { ...valid.cost, approvedAmount: Infinity } },
      { ...valid, retryPolicy: "RETRY" },
      { ...valid, approvedBy: " " },
      { ...valid, providerId: "invented" },
    ])
      expect(() => parseAcceptanceAuthorization(value, now)).toThrow();
  });
  it.each([
    ["maxRequests", 101],
    ["maxInputTokens", 1_000_001],
    ["maxOutputTokens", 65_537],
    ["maxTotalTokens", 1_000_001],
    ["maxAgentToolRounds", 26],
    ["maxDurationMs", 900_001],
    ["maxRequests", 0],
    ["maxInputTokens", -1],
    ["maxOutputTokens", 1.5],
    ["maxDurationMs", NaN],
  ])("rejects invalid %s=%s", (key, value) => {
    expect(() => parseAcceptanceAuthorization({ ...authorization(), [key]: value }, now)).toThrow();
  });
  it("validates approval/expiry order and rejects expired or future approval", () => {
    expect(() =>
      parseAcceptanceAuthorization(authorization({ expiresAt: new Date(now).toISOString() }), now),
    ).toThrow("expired");
    expect(() =>
      parseAcceptanceAuthorization(
        authorization({ approvedAt: new Date(now + 1).toISOString() }),
        now,
      ),
    ).toThrow("future");
    expect(() =>
      parseAcceptanceAuthorization(
        authorization({ approvedAt: new Date(now + 60_000).toISOString() }),
        now,
      ),
    ).toThrow("follow approval");
    expect(() =>
      parseAcceptanceAuthorization(authorization({ expiresAt: "invalid" }), now),
    ).toThrow();
    expect(() => parseAcceptanceAuthorization(authorization(), NaN)).toThrow("clock");
  });
  it("accepts a remaining total below individual ceilings and validates the strict RPC grant", () => {
    const full = parseAcceptanceAuthorization(authorization({ maxTotalTokens: 30 }), now);
    const limits = AcceptanceLimitsSchema.parse({
      expiresAt: full.expiresAt,
      maxRequests: full.maxRequests,
      maxInputTokens: full.maxInputTokens,
      maxOutputTokens: full.maxOutputTokens,
      maxTotalTokens: full.maxTotalTokens,
      maxAgentToolRounds: 0,
      maxDurationMs: full.maxDurationMs,
      retryPolicy: full.retryPolicy,
    });
    expect(parseAcceptanceLimits(limits, now)).toEqual(limits);
    expect(() => parseAcceptanceLimits({ ...limits, cost: full.cost }, now)).toThrow();
    expect(() => parseAcceptanceLimits({ ...limits, expiresAt: full.approvedAt }, now)).toThrow(
      "expired",
    );
    expect(new AcceptanceBudget(limits, { now: () => now }).reserve(20)).toEqual({
      maxOutputTokens: 10,
    });
  });
});

describe("AcceptanceBudget", () => {
  it("reserves request count before use, clamps output and never refunds an unresolved request", () => {
    const account = budget({ maxTotalTokens: 150 });
    expect(account.reserve(100)).toEqual({ maxOutputTokens: 50 });
    expect(account.snapshot()).toMatchObject({
      requests: 1,
      inputTokens: 0,
      outputTokens: 0,
      usageKnown: false,
      blocked: true,
    });
    expect(() => account.reserve(10)).toThrow("unknown");
    expect(account.snapshot().requests).toBe(1);
  });
  it("records actual usage and shrinks a subsequent request by prior consumption", () => {
    const account = budget({ maxTotalTokens: 150 });
    account.reserve(50);
    account.recordUsage({ inputTokens: 30, outputTokens: 20 });
    expect(account.snapshot()).toMatchObject({
      requests: 1,
      inputTokens: 30,
      outputTokens: 20,
      usageKnown: true,
      blocked: false,
    });
    expect(account.reserve(70)).toEqual({ maxOutputTokens: 30 });
    account.recordUsage({ inputTokens: 60, outputTokens: 30 });
    expect(() => account.reserve(10)).toThrow("total-token");
    expect(account.snapshot().requests).toBe(2);
  });
  it("records a per-request output clamp in the pending reservation", () => {
    const account = budget();
    expect(account.reserve(50, { maxOutputTokens: 10 })).toEqual({ maxOutputTokens: 10 });
    expect(() => account.recordUsage({ inputTokens: 12, outputTokens: 11 })).toThrow(
      "reserved token budget",
    );
    expect(account.snapshot()).toMatchObject({
      requests: 1,
      inputTokens: 12,
      outputTokens: 11,
      usageKnown: true,
      blocked: true,
    });
  });
  it("rejects invalid per-request output clamps before consuming a request", () => {
    for (const maxOutputTokens of [0, -1, NaN, 0.5]) {
      const account = budget();
      expect(() => account.reserve(50, { maxOutputTokens })).toThrow("output upper bound");
      expect(account.snapshot().requests).toBe(0);
    }
  });
  it("bounds cumulative input separately and rejects before issuing the next request", () => {
    const account = budget({ maxInputTokens: 50 });
    account.reserve(30);
    account.recordUsage({ inputTokens: 30, outputTokens: 5 });
    expect(() => account.reserve(21)).toThrow("input-token");
    expect(account.snapshot().requests).toBe(1);
  });
  it("counts reasoning within output and permits exact total consumption", () => {
    const account = budget({ maxTotalTokens: 100 });
    account.reserve(60);
    account.recordUsage({ inputTokens: 60, outputTokens: 40, reasoningTokens: 30 });
    expect(account.snapshot()).toMatchObject({
      inputTokens: 60,
      outputTokens: 40,
      usageKnown: true,
      blocked: true,
    });
    expect(() => account.reserve(0)).toThrow("total-token");
  });
  it.each([
    { inputTokens: undefined, outputTokens: 10 },
    { inputTokens: 10, outputTokens: undefined },
    { inputTokens: NaN, outputTokens: 10 },
    { inputTokens: 10, outputTokens: -1 },
    { inputTokens: 1.5, outputTokens: 10 },
  ])("fails closed on missing/malformed usage: %j", (usage) => {
    const account = budget();
    account.reserve(50);
    expect(() => account.recordUsage(usage)).toThrow("unknown or invalid");
    expect(account.snapshot()).toMatchObject({ requests: 1, usageKnown: false, blocked: true });
    if (usage.outputTokens === 10) expect(account.snapshot().outputTokens).toBe(10);
    if (usage.inputTokens === 10) expect(account.snapshot().inputTokens).toBe(10);
    expect(() => account.reserve(10)).toThrow("blocked");
  });
  it("does not release a reservation when both partial lower bounds are present", () => {
    const account = budget();
    account.reserve(50);
    expect(() =>
      account.recordUsage({ state: "PARTIAL", inputTokens: 12, outputTokens: 5 }),
    ).toThrow("unknown or invalid");
    expect(account.snapshot()).toMatchObject({
      requests: 1,
      inputTokens: 12,
      outputTokens: 5,
      usageState: "PARTIAL",
      usageKnown: false,
      blocked: true,
    });
    const restored = new AcceptanceBudget(authorization(), {
      snapshot: account.snapshot(),
      now: () => now,
    });
    expect(() => restored.reserve(1)).toThrow("blocked");
  });
  it("retains verified partial usage while marking the request unknown and blocking the budget", () => {
    const account = budget();
    account.reserve(50);
    account.recordIncompleteUsage({ inputTokens: 12, outputTokens: undefined });
    expect(account.snapshot()).toMatchObject({
      requests: 1,
      inputTokens: 12,
      outputTokens: 0,
      usageKnown: false,
      blocked: true,
    });
    expect(() => account.reserve(1)).toThrow("blocked");
  });
  it("does not accept malformed partial usage or lose the valid measured side", () => {
    const account = budget();
    account.reserve(50);
    expect(() => account.recordIncompleteUsage({ inputTokens: 12, outputTokens: -1 })).toThrow(
      "partial usage is invalid",
    );
    expect(account.snapshot()).toMatchObject({
      requests: 1,
      inputTokens: 12,
      usageKnown: false,
      blocked: true,
    });
  });
  it.each([
    { inputTokens: 51, outputTokens: 5 },
    { inputTokens: 40, outputTokens: 101 },
  ])("keeps actual reported overrun and blocks further requests: %j", (usage) => {
    const account = budget();
    account.reserve(50);
    expect(() => account.recordUsage(usage)).toThrow("reserved token budget");
    expect(account.snapshot()).toMatchObject({
      ...usage,
      requests: 1,
      usageKnown: true,
      blocked: true,
    });
    expect(() => account.reserve(1)).toThrow("blocked");
  });
  it("does not reuse the last reservation after malformed usage or double settlement", () => {
    const account = budget();
    account.reserve(50);
    account.recordUsage({ inputTokens: 10, outputTokens: 20 });
    expect(() => account.recordUsage({ inputTokens: 10, outputTokens: 20 })).toThrow("no pending");
    expect(account.snapshot()).toMatchObject({ inputTokens: 10, outputTokens: 20, blocked: true });
  });
  it("requires a valid reasoning detail without adding it again", () => {
    const account = budget();
    account.reserve(50);
    expect(() =>
      account.recordUsage({ inputTokens: 10, outputTokens: 20, reasoningTokens: 21 }),
    ).toThrow("reasoning");
    expect(account.snapshot()).toMatchObject({ inputTokens: 10, outputTokens: 20, blocked: true });
  });
  it("enforces request count even after successful settlement", () => {
    const account = budget({ maxRequests: 1 });
    account.reserve(50);
    account.recordUsage({ inputTokens: 10, outputTokens: 10 });
    expect(() => account.reserve(50)).toThrow("request limit");
    expect(account.snapshot()).toMatchObject({ requests: 1, usageKnown: true, blocked: true });
  });
  it("enforces tool-round and no-tools grants before tool execution", () => {
    const account = budget({ maxAgentToolRounds: 1 });
    account.reserve(50);
    account.assertToolRound();
    account.recordUsage({ inputTokens: 10, outputTokens: 10 });
    account.reserve(50);
    expect(() => account.assertToolRound()).toThrow("tool-round");
    const noTools = budget({ maxAgentToolRounds: 0 });
    noTools.reserve(50);
    expect(() => noTools.assertToolRound()).toThrow("tool-round");
  });
  it("enforces duration and absolute expiry, including while a request is pending", () => {
    let clock = now;
    const account = new AcceptanceBudget(authorization({ maxDurationMs: 100 }), {
      now: () => clock,
    });
    account.reserve(50);
    clock += 100;
    expect(() => account.assertActive({ allowPendingUsage: true })).toThrow("time limit");
    expect(account.snapshot()).toMatchObject({ requests: 1, usageKnown: false, blocked: true });
    const expiring = new AcceptanceBudget(
      authorization({ expiresAt: new Date(now + 10).toISOString() }),
      { now: () => clock - 100 },
    );
    clock += 10;
    expect(() => expiring.reserve(50)).toThrow("expiry");
  });
  it("restores complete counters, tool rounds and original elapsed time", () => {
    let clock = now;
    const grant = authorization({ maxDurationMs: 100, maxAgentToolRounds: 1 });
    const account = new AcceptanceBudget(grant, { now: () => clock });
    account.reserve(50);
    account.assertToolRound();
    account.recordUsage({ inputTokens: 10, outputTokens: 20 });
    const snapshot = account.snapshot();
    clock += 50;
    const restored = new AcceptanceBudget(grant, { snapshot, now: () => clock });
    expect(restored.snapshot()).toEqual(snapshot);
    restored.reserve(50);
    expect(() => restored.assertToolRound()).toThrow("tool-round");
    const timed = new AcceptanceBudget(grant, { snapshot, now: () => clock });
    clock += 50;
    expect(() => timed.reserve(50)).toThrow("time limit");
  });
  it("never makes an unknown or blocked restored snapshot available again", () => {
    const account = budget();
    account.reserve(50);
    const restored = new AcceptanceBudget(authorization(), {
      snapshot: account.snapshot(),
      now: () => now,
    });
    expect(() => restored.reserve(50)).toThrow("blocked");
    expect(() => restored.recordUsage({ inputTokens: 1, outputTokens: 1 })).toThrow("no pending");
    expect(restored.snapshot()).toMatchObject({ requests: 1, usageKnown: false, blocked: true });
  });
  it("does not spend an older no-tool response as a second round for the latest request", () => {
    const account = budget({ maxAgentToolRounds: 3 });
    account.reserve(50);
    account.recordUsage({ inputTokens: 10, outputTokens: 1 });
    account.reserve(50);
    account.assertToolRound();
    expect(() => account.assertToolRound()).toThrow("no new provider request");
    expect(account.snapshot().toolRounds).toBe(1);
  });
  it.each([-1, 0.5, Infinity, NaN])(
    "rejects invalid input upper bound %s without charging a request",
    (input) => {
      const account = budget();
      expect(() => account.reserve(input)).toThrow("upper bound");
      expect(account.snapshot().requests).toBe(0);
    },
  );
});

function nativeProbeBudget(): LiveTestBudget {
  const grant = authorization({
    approvedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxRequests: 1,
    maxInputTokens: 256,
    maxOutputTokens: 16,
    maxTotalTokens: 512,
    maxAgentToolRounds: 0,
    maxDurationMs: 1000,
  });
  return {
    providerId: grant.providerId,
    modelId: grant.modelId,
    maxRequests: grant.maxRequests,
    maxInputTokens: grant.maxInputTokens,
    maxOutputTokens: grant.maxOutputTokens,
    maxTotalTokens: grant.maxTotalTokens,
    maxDurationMs: grant.maxDurationMs,
    authorization: grant,
  };
}
const probeInit = {
  method: "POST",
  body: JSON.stringify({
    model: "gpt-6.1-sol",
    stream: true,
    store: false,
    max_output_tokens: 16,
    input: [{ role: "user", content: [{ type: "input_text", text: NATIVE_PROBE_PROMPT }] }],
  }),
};
describe("offline checks for the live single-request guard", () => {
  it("never refunds or retries a failed transport attempt", async () => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline failure"));
    const guarded = createLiveTestFetch(nativeProbeBudget(), transport);
    await expect(guarded("https://api.openai.com/v1/responses", probeInit)).rejects.toThrow(
      "offline failure",
    );
    await expect(guarded("https://api.openai.com/v1/responses", probeInit)).rejects.toThrow(
      "HTTP request budget",
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]![1]).toMatchObject({ redirect: "error" });
  });
  it("refuses changed prompts, models, endpoints and pre-cancelled requests before transport", async () => {
    const transport = vi.fn<typeof fetch>();
    const guarded = createLiveTestFetch(nativeProbeBudget(), transport);
    for (const [url, init] of [
      ["https://api.openai.com/v1/models", probeInit],
      [
        "https://api.openai.com/v1/responses",
        { ...probeInit, body: probeInit.body.replace("Reply with OK only.", "Other instruction") },
      ],
      [
        "https://api.openai.com/v1/responses",
        { ...probeInit, body: probeInit.body.replace("gpt-6.1-sol", "gpt-4o") },
      ],
    ] as const)
      await expect(guarded(url, init)).rejects.toThrow();
    const controller = new AbortController();
    controller.abort();
    await expect(
      guarded("https://api.openai.com/v1/responses", { ...probeInit, signal: controller.signal }),
    ).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });
  it("does not extend the authorization window when the system clock moves backwards", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      const transport = vi.fn<typeof fetch>();
      const guarded = createLiveTestFetch(nativeProbeBudget(), transport);
      vi.setSystemTime(now - 1);
      await expect(guarded("https://api.openai.com/v1/responses", probeInit)).rejects.toThrow(
        "time limit",
      );
      expect(transport).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
