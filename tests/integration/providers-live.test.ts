import { describe, expect, it } from "vitest";
import type { ProviderId } from "@ai-workspace/contracts";
import {
  AnthropicNativeAdapter,
  GoogleNativeAdapter,
  OpenAINativeAdapter,
  ProviderRegistry,
} from "@ai-workspace/providers";
import {
  createLiveTestFetch,
  isLiveProviderAuthorized,
  readLiveTestBudget,
} from "../../packages/providers/src/live-test-policy.js";

/**
 * BILLABLE, never enabled by merely possessing a key or setting the old global switch.
 * Each provider needs its OWN explicit approval AND all three budgets, e.g. OpenAI:
 * RUN_LIVE_PROVIDER_TESTS=1
 * RUN_LIVE_OPENAI_TESTS=I_AUTHORIZE_BILLABLE_REQUESTS
 * LIVE_OPENAI_MAX_REQUESTS=1 LIVE_OPENAI_MAX_OUTPUT_TOKENS=32 LIVE_OPENAI_MAX_TOTAL_TOKENS=288
 * OPENAI_API_KEY=... (use a separately authorized credential; never print it).
 * Anthropic uses ANTHROPIC, Google uses GEMINI in the independent variable names.
 * Missing keys/budgets after explicit approval FAIL; they never silently pass.
 * Local HTTP protocol tests in providers-protocol.test.ts are NOT live API acceptance.
 */
const cases = [
  {
    providerId: "openai",
    modelId: "gpt-4o-mini",
    keyName: "OPENAI_API_KEY",
    Adapter: OpenAINativeAdapter,
  },
  {
    providerId: "anthropic",
    modelId: "claude-haiku-5-5",
    keyName: "ANTHROPIC_API_KEY",
    Adapter: AnthropicNativeAdapter,
  },
  {
    providerId: "google",
    modelId: "gemini-3.5-flash-lite",
    keyName: "GEMINI_API_KEY",
    Adapter: GoogleNativeAdapter,
  },
] as const;

for (const { providerId, modelId, keyName, Adapter } of cases) {
  describe.skipIf(!isLiveProviderAuthorized(providerId, process.env))(
    `P2 BILLABLE ${providerId} API acceptance`,
    () => {
      it("streams one bounded request with reported token usage", async () => {
        const budget = readLiveTestBudget(providerId, process.env);
        const apiKey = process.env[keyName];
        if (!apiKey?.trim()) throw new Error(`Explicit authorization requires ${keyName}`);
        const registry = new ProviderRegistry([
          new Adapter({ fetch: createLiveTestFetch(budget) }),
        ]);
        let text = "";
        let finishes = 0;
        for await (const ev of registry.streamChat(providerId as ProviderId, {
          modelId,
          apiKey,
          messages: [{ role: "user", content: "Reply with OK only." }],
          maxTokens: budget.maxOutputTokens,
          maxRetries: 0,
          maxSteps: 1,
          timeoutMs: 15_000,
        })) {
          if (ev.type === "text-delta") text += ev.delta;
          if (ev.type === "finish") {
            finishes++;
            expect(ev.usage.inputTokens).toBeGreaterThan(0);
            expect(ev.usage.outputTokens).toBeGreaterThan(0);
            expect(ev.usage.outputTokens).toBeLessThanOrEqual(budget.maxOutputTokens);
            expect(ev.usage.inputTokens + ev.usage.outputTokens).toBeLessThanOrEqual(
              budget.maxTotalTokens,
            );
          }
        }
        expect(finishes).toBe(1);
        expect(text.trim().toLowerCase()).toContain("ok");
      }, 20_000);
    },
  );
}
