import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcceptanceAuthorization } from "@ai-workspace/providers";
import { DesktopAcceptanceStore } from "./acceptance-store.js";

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture(overrides: Partial<AcceptanceAuthorization> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "epocanvas-acceptance-"));
  roots.push(root);
  const file = path.join(root, "live-acceptance.json");
  const store = new DesktopAcceptanceStore(file);
  const grant: AcceptanceAuthorization = {
    version: 1,
    id: "auth_fixture",
    providerId: "openai",
    modelId: "gpt-6.1-sol",
    projectId: "prj_isolated",
    conversationId: "cnv_isolated",
    approvedBy: "offline fixture only",
    approvedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxRequests: 2,
    maxInputTokens: 1000,
    maxOutputTokens: 100,
    maxTotalTokens: 1200,
    maxAgentToolRounds: 2,
    maxDurationMs: 60_000,
    retryPolicy: "NO_AUTOMATIC_RETRIES",
    cost: {
      currency: "USD",
      approvedAmount: 1,
      limitation: "USER_MANAGED_PROVIDER_BILLING_NOT_A_HARD_CAP",
      acknowledged: true,
    },
    ...overrides,
  };
  store.authorize(grant, ["CHAT", "WORK"]);
  const input = {
    providerId: "openai" as const,
    modelId: grant.modelId,
    conversationId: grant.conversationId,
    operationId: "str_1",
    operation: "chat" as const,
  };
  return { store, file, grant, input };
}
describe("durable desktop acceptance ledger", () => {
  it("binds the exact model and scope and excludes concurrent operations", () => {
    const { store, input } = fixture();
    expect(() => store.begin({ ...input, modelId: "gpt-6-luna" })).toThrow(/restricted/);
    expect(() => store.begin({ ...input, conversationId: "personal_chat" })).toThrow(/restricted/);
    expect(store.begin(input)?.maxRequests).toBe(2);
    expect(() => store.begin({ ...input, operationId: "str_parallel" })).toThrow(
      /review|one acceptance/i,
    );
  });
  it("keeps tool-round consumption across separate agent runs", () => {
    const { store, file, grant, input } = fixture({ maxAgentToolRounds: 1 });
    store.begin({ ...input, operation: "agent", projectId: grant.projectId });
    store.finish(
      "openai",
      input.operationId,
      { requests: 1, inputTokens: 50, outputTokens: 10, toolRounds: 1, usageKnown: true },
      "completed",
    );
    const restarted = new DesktopAcceptanceStore(file);
    expect(
      restarted.begin({
        ...input,
        operationId: "run_2",
        operation: "agent",
        projectId: grant.projectId,
      })?.maxAgentToolRounds,
    ).toBe(0);
    expect(restarted.list()[0]?.toolRounds).toBe(1);
  });
  it("restores cumulative usage and never resets it at restart", () => {
    const { store, file, input } = fixture();
    store.begin(input);
    store.finish(
      "openai",
      input.operationId,
      { requests: 1, inputTokens: 700, outputTokens: 50, usageKnown: true },
      "completed",
    );
    const restarted = new DesktopAcceptanceStore(file);
    const remaining = restarted.begin({ ...input, operationId: "str_2" });
    expect(remaining).toMatchObject({ maxRequests: 1, maxInputTokens: 300, maxTotalTokens: 450 });
    restarted.finish(
      "openai",
      "str_2",
      { requests: 1, inputTokens: 100, outputTokens: 10, usageKnown: true },
      "completed",
    );
    expect(() => restarted.begin({ ...input, operationId: "str_3" })).toThrow(/BUDGET_EXHAUSTED/);
  });
  it("does not refund unknown usage after cancellation or a process crash", () => {
    const { store, file, input } = fixture();
    store.begin(input);
    const restarted = new DesktopAcceptanceStore(file);
    expect(restarted.list()[0]).toMatchObject({ blocked: true, usageKnown: false });
    expect(() => restarted.begin({ ...input, operationId: "retry" })).toThrow(/BUDGET_EXHAUSTED/);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).openai.receipts[0].endedAt).toBeUndefined();
  });
  it("keeps providers independent and refuses reuse of a used scope", () => {
    const { store, grant, input } = fixture();
    expect(() =>
      store.begin({ ...input, providerId: "anthropic", modelId: "claude-sonnet-5-5" }),
    ).toThrow(/restricted/);
    expect(
      store.begin({
        ...input,
        providerId: "anthropic",
        modelId: "claude-sonnet-5-5",
        conversationId: "personal_anthropic",
      }),
    ).toBeUndefined();
    store.begin(input);
    store.finish(
      "openai",
      input.operationId,
      { requests: 1, inputTokens: 10, outputTokens: 1, usageKnown: false },
      "stopped",
    );
    expect(() => store.authorize({ ...grant, id: "auth_reset" }, ["CHAT", "WORK"])).toThrow(
      /separate/,
    );
    expect(store.list()[0]?.blocked).toBe(true);
  });
  it("refuses malformed stored usage and preserves the evidence bytes", () => {
    const { store, file, input } = fixture();
    store.begin(input);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.openai.receipts[0].requests = -1;
    const content = JSON.stringify(data);
    fs.writeFileSync(file, content);
    expect(() => new DesktopAcceptanceStore(file)).toThrow(/Invalid acceptance usage/);
    expect(fs.readFileSync(file, "utf8")).toBe(content);
  });
  it("deducts completed operation time across runs and restart", () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-12-09T00:00:00Z");
    vi.setSystemTime(start);
    const { store, file, input } = fixture({ maxDurationMs: 1000, maxRequests: 3 });
    store.begin(input);
    vi.setSystemTime(start + 400);
    store.finish(
      "openai",
      input.operationId,
      { requests: 1, inputTokens: 10, outputTokens: 1, usageKnown: true },
      "completed",
    );
    const restarted = new DesktopAcceptanceStore(file);
    expect(restarted.check({ ...input, operationId: "second" })?.maxDurationMs).toBe(600);
    restarted.begin({ ...input, operationId: "second" });
    vi.setSystemTime(start + 1000);
    restarted.finish(
      "openai",
      "second",
      { requests: 1, inputTokens: 10, outputTokens: 1, usageKnown: true },
      "completed",
    );
    const exhausted = new DesktopAcceptanceStore(file);
    expect(exhausted.list()[0]).toMatchObject({ elapsedMs: 1000, blocked: true });
    expect(() => exhausted.begin({ ...input, operationId: "third" })).toThrow("BUDGET_EXHAUSTED");
  });
  it("keeps scopes explicit and denies a trusted run without command authorization", () => {
    const { store, input, grant } = fixture();
    expect(() =>
      store.check({ ...input, operation: "agent", projectId: grant.projectId, trusted: true }),
    ).toThrow("WORK_RUN_COMMAND");
    expect(() => store.check({ ...input, projectId: "another_project" })).toThrow("restricted");
    expect(() =>
      store.begin({ ...input, providerId: "google", conversationId: "new_scope", dedicated: true }),
    ).toThrow("explicit authorization");
    expect(() => store.projectBuild(grant.projectId, true)).toThrow("PROJECTS_BUILD");
  });
  it("does not expose mutable authorization, cost, scope or receipt references", () => {
    const { store, input } = fixture();
    const listed = store.list()[0]!;
    listed.authorization.maxRequests = 100;
    listed.authorization.cost.approvedAmount = 999;
    listed.scopes.push("WORK_RUN_COMMAND");
    const remaining = store.check(input)!;
    remaining.cost.approvedAmount = 888;
    store.begin(input);
    store.list()[0]!.receipts[0]!.requests = 0;
    expect(store.list()[0]).toMatchObject({
      authorization: { maxRequests: 2, cost: { approvedAmount: 1 } },
      scopes: ["CHAT", "WORK"],
      receipts: [{ requests: 1 }],
    });
  });
  it("preserves a pending reservation when settlement omits agent rounds or refunds an attempt", () => {
    const { store, file, input } = fixture();
    store.begin(input);
    expect(() =>
      store.finish(
        "openai",
        input.operationId,
        { requests: 0, inputTokens: 0, outputTokens: 0, usageKnown: true },
        "completed",
      ),
    ).toThrow("settlement");
    expect(new DesktopAcceptanceStore(file).list()[0]).toMatchObject({
      requests: 1,
      blocked: true,
      usageKnown: false,
    });
  });
  it("preserves overrun evidence and blocks even when the caller omits budgetBlocked", () => {
    const { store, file, input } = fixture();
    store.begin(input);
    store.finish(
      "openai",
      input.operationId,
      { requests: 1, inputTokens: 10, outputTokens: 101, usageKnown: true },
      "failed",
    );
    expect(new DesktopAcceptanceStore(file).list()[0]).toMatchObject({
      outputTokens: 101,
      blocked: true,
    });
  });
  it("allows an explicit refusal before dispatch without inventing usage", () => {
    const { store, input } = fixture();
    store.begin(input);
    store.finish(
      "openai",
      input.operationId,
      { requests: 0, inputTokens: 0, outputTokens: 0, usageKnown: true },
      "REFUSED_BEFORE_REQUEST",
    );
    expect(store.check({ ...input, operationId: "next" })?.maxRequests).toBe(2);
  });
  it("persists the exact dispatch before transport and retains partial usage across restart", () => {
    const { store, file, input } = fixture();
    store.begin(input);
    store.dispatch("openai", input.operationId, {
      dispatchId: "dsp_one",
      providerId: "openai",
      usage: { state: "UNKNOWN" },
    });
    expect(new DesktopAcceptanceStore(file).list()[0]).toMatchObject({
      blocked: true,
      receipts: [{ dispatches: [{ dispatchId: "dsp_one", usage: { state: "UNKNOWN" } }] }],
    });
    store.finish(
      "openai",
      input.operationId,
      {
        requests: 1,
        inputTokens: 0,
        outputTokens: 6,
        usageKnown: false,
        usageState: "PARTIAL",
        dispatches: [
          {
            dispatchId: "dsp_one",
            providerId: "openai",
            usage: { state: "PARTIAL", inputTokens: 0, outputTokens: 6 },
          },
        ],
      },
      "stopped",
    );
    expect(new DesktopAcceptanceStore(file).list()[0]).toMatchObject({
      outputTokens: 6,
      blocked: true,
      receipts: [{ usageState: "PARTIAL" }],
    });
    expect(() => store.begin({ ...input, operationId: "retry" })).toThrow("BUDGET_EXHAUSTED");
  });
  it("requires persisted known usage before another dispatch and refuses settlement that drops an attempt", () => {
    const { store, file, input } = fixture();
    store.begin(input);
    const first = {
      dispatchId: "dsp_one",
      providerId: "openai" as const,
      usage: { state: "UNKNOWN" as const },
    };
    const second = { ...first, dispatchId: "dsp_two" };
    store.dispatch("openai", input.operationId, first);
    expect(() => store.dispatch("openai", input.operationId, second)).toThrow(/dispatch/);
    const known = {
      ...first,
      usage: { state: "KNOWN" as const, inputTokens: 10, outputTokens: 2 },
    };
    store.progress("openai", input.operationId, {
      requests: 1,
      inputTokens: 10,
      outputTokens: 2,
      usageKnown: true,
      usageState: "KNOWN",
      dispatches: [known],
    });
    store.dispatch("openai", input.operationId, second);
    expect(() =>
      store.finish(
        "openai",
        input.operationId,
        {
          requests: 1,
          inputTokens: 10,
          outputTokens: 2,
          usageKnown: true,
          usageState: "KNOWN",
          dispatches: [known],
        },
        "completed",
      ),
    ).toThrow(/settlement/);
    const unknown = { ...second, usage: { state: "UNKNOWN" as const } };
    store.finish(
      "openai",
      input.operationId,
      {
        requests: 2,
        inputTokens: 10,
        outputTokens: 2,
        usageKnown: false,
        usageState: "PARTIAL",
        dispatches: [known, unknown],
      },
      "failed",
    );
    expect(new DesktopAcceptanceStore(file).list()[0]).toMatchObject({
      requests: 2,
      inputTokens: 10,
      outputTokens: 2,
      blocked: true,
    });
  });
  it("keeps the pending operation when a dispatch write fails and never acknowledges it as persisted", () => {
    const { store, file, input } = fixture();
    store.begin(input);
    const before = fs.readFileSync(file, "utf8");
    const failure = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("offline disk failure");
    });
    try {
      expect(() =>
        store.dispatch("openai", input.operationId, {
          dispatchId: "dsp_one",
          providerId: "openai",
          usage: { state: "UNKNOWN" },
        }),
      ).toThrow("offline disk failure");
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect(() => store.begin({ ...input, operationId: "retry" })).toThrow(/one acceptance/i);
      expect(new DesktopAcceptanceStore(file).list()[0]).toMatchObject({
        blocked: true,
        usageKnown: false,
      });
    } finally {
      failure.mockRestore();
    }
  });
  it("refuses fabricated known totals and response identities outside persisted dispatches", () => {
    const { store, input } = fixture();
    store.begin(input);
    const dispatch = {
      dispatchId: "dsp_one",
      providerId: "openai" as const,
      usage: { state: "UNKNOWN" as const },
    };
    store.dispatch("openai", input.operationId, dispatch);
    expect(() =>
      store.finish(
        "openai",
        input.operationId,
        {
          requests: 1,
          inputTokens: 1,
          outputTokens: 1,
          usageKnown: true,
          usageState: "KNOWN",
          dispatches: [dispatch],
        },
        "completed",
      ),
    ).toThrow(/settlement/);
    const known = {
      ...dispatch,
      usage: { state: "KNOWN" as const, inputTokens: 1, outputTokens: 1 },
    };
    expect(() =>
      store.finish(
        "openai",
        input.operationId,
        {
          requests: 1,
          inputTokens: 1,
          outputTokens: 1,
          usageKnown: true,
          usageState: "KNOWN",
          dispatches: [known],
          nativeResponseIds: [
            {
              providerId: "openai",
              kind: "response",
              id: "response_fixture",
              dispatchId: "dsp_unrelated",
            },
          ],
        },
        "completed",
      ),
    ).toThrow(/matching provider dispatch/);
    expect(() =>
      store.finish(
        "openai",
        input.operationId,
        {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          usageKnown: true,
          usageState: "NOT_DISPATCHED",
          dispatches: [],
        },
        "REFUSED_BEFORE_REQUEST",
      ),
    ).toThrow(/dispatches/);
  });
  it("requires agent round counts and validates receipt timestamps on restart", () => {
    const { store, file, input, grant } = fixture();
    store.begin({ ...input, operation: "agent", projectId: grant.projectId });
    expect(() =>
      store.finish(
        "openai",
        input.operationId,
        { requests: 1, inputTokens: 10, outputTokens: 1, usageKnown: true },
        "completed",
      ),
    ).toThrow("settlement");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.openai.receipts[0].startedAt = "invalid";
    const content = JSON.stringify(data);
    fs.writeFileSync(file, content);
    expect(() => new DesktopAcceptanceStore(file)).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe(content);
  });
});
