import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AnthropicNativeAdapter,
  GoogleNativeAdapter,
  OpenAINativeAdapter,
  ProviderRegistry,
  type NativeResponseId,
  type ProviderDispatch,
  type UsageState,
  type ProviderUsage,
  ProviderError,
  isTokenCount,
} from "@ai-workspace/providers";
import {
  assertLiveTestUsage,
  createLiveTestFetch,
  isLiveProviderAuthorized,
  NATIVE_PROBE_PROMPT,
  readLiveTestBudget,
} from "../../packages/providers/src/live-test-policy.js";

/**
 * BILLABLE. A key, the legacy switches, or three numeric budgets are not a full grant.
 * Independently set RUN_LIVE_PROVIDER_TESTS=1 and RUN_LIVE_{OPENAI|ANTHROPIC|GEMINI}_TESTS=
 * I_AUTHORIZE_BILLABLE_REQUESTS, all three LIVE_* numeric budgets, and a complete
 * LIVE_*_AUTHORIZATION_JSON matching AcceptanceAuthorization (scope, model, expiry,
 * explicit cost acknowledgement, input/time limits, maxAgentToolRounds:0, no retries).
 * Numeric request/output/total limits must exactly match that grant.
 * Missing/invalid grant or key after explicit opt-in FAILS, rather than silently skipping.
 * One grant ID can start only once: its exclusive receipt persists even after failure.
 * Offline protocol/policy checks are not live API acceptance.
 */
const cases = [
  { providerId: "openai", keyName: "OPENAI_API_KEY", Adapter: OpenAINativeAdapter },
  { providerId: "anthropic", keyName: "ANTHROPIC_API_KEY", Adapter: AnthropicNativeAdapter },
  { providerId: "google", keyName: "GEMINI_API_KEY", Adapter: GoogleNativeAdapter },
] as const;

for (const { providerId, keyName, Adapter } of cases) {
  describe.skipIf(!isLiveProviderAuthorized(providerId, process.env))(
    `P2 BILLABLE ${providerId} API acceptance`,
    () => {
      it("streams one fully authorized request and archives a secret-free receipt", async () => {
        const budget = readLiveTestBudget(providerId, process.env);
        const apiKey = process.env[keyName];
        if (!apiKey?.trim()) throw new Error(`Explicit authorization requires ${keyName}`);
        const startedAt = Date.now();
        const directory = resolve("test-results", "provider-native-acceptance");
        const receiptPath = resolve(directory, `${providerId}-${budget.authorization.id}.json`);
        const receipt = {
          version: 1,
          mode: "live-native" as const,
          providerId,
          modelId: budget.modelId,
          protocol: { openai: "Responses", anthropic: "Messages", google: "streamGenerateContent" }[
            providerId
          ],
          nativeResponseIds: [] as NativeResponseId[],
          dispatches: [] as ProviderDispatch[],
          usageState: "NOT_DISPATCHED" as UsageState,
          authorizationId: budget.authorization.id,
          scope: {
            projectId: budget.authorization.projectId,
            conversationId: budget.authorization.conversationId,
          },
          approvedAt: budget.authorization.approvedAt,
          expiresAt: budget.authorization.expiresAt,
          cost: budget.authorization.cost,
          limits: {
            maxRequests: budget.maxRequests,
            maxInputTokens: budget.maxInputTokens,
            maxOutputTokens: budget.maxOutputTokens,
            maxTotalTokens: budget.maxTotalTokens,
            maxDurationMs: budget.maxDurationMs,
            maxAgentToolRounds: 0,
            retryPolicy: "NO_AUTOMATIC_RETRIES",
          },
          startedAt: new Date(startedAt).toISOString(),
          status: "UNKNOWN" as "UNKNOWN" | "PASS" | "FAIL",
          requests: 0,
          usageKnown: true,
          usage: null as (ProviderUsage & { totalTokens?: number }) | null,
          elapsedMs: 0,
        };
        await mkdir(directory, { recursive: true });
        // No keys, raw authorization, request/response text, URL or upstream errors are archived.
        await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
        try {
          const guardedFetch = createLiveTestFetch(budget, (input, init) => {
            receipt.requests++;
            return globalThis.fetch(input, init);
          });
          const registry = new ProviderRegistry([new Adapter({ fetch: guardedFetch })]);
          const timeoutMs = Math.min(
            budget.maxDurationMs - (Date.now() - startedAt),
            Date.parse(budget.authorization.expiresAt) - Date.now(),
          );
          if (timeoutMs < 1) throw new Error("Live authorization expired before request");
          let text = "";
          let finishes = 0;
          for await (const ev of registry.streamChat(providerId, {
            modelId: budget.modelId,
            apiKey,
            messages: [{ role: "user", content: NATIVE_PROBE_PROMPT }],
            onResponseId: (identity) => {
              if (
                identity.providerId !== providerId ||
                !["request", "response"].includes(identity.kind) ||
                !/^[A-Za-z0-9._:-]{1,200}$/.test(identity.id) ||
                !identity.dispatchId ||
                !receipt.dispatches.some((dispatch) => dispatch.dispatchId === identity.dispatchId)
              )
                throw new Error("Invalid native response identity");
              if (
                !receipt.nativeResponseIds.some(
                  (item) => item.kind === identity.kind && item.id === identity.id,
                )
              )
                receipt.nativeResponseIds.push({
                  providerId,
                  kind: identity.kind,
                  id: identity.id,
                  dispatchId: identity.dispatchId,
                });
            },
            onDispatch: async (dispatch) => {
              if (receipt.dispatches.length)
                throw new Error("Live acceptance dispatch budget exceeded");
              receipt.dispatches.push(dispatch);
              receipt.usageState = "UNKNOWN";
              receipt.usageKnown = false;
              await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
            },
            maxTokens: budget.maxOutputTokens,
            maxRetries: 0,
            maxSteps: 1,
            timeoutMs,
          })) {
            if (ev.type === "text-delta") text += ev.delta;
            if (ev.type === "usage") {
              const dispatch = receipt.dispatches.find(
                (item) => item.dispatchId === ev.dispatch.dispatchId,
              );
              if (!dispatch) throw new Error("Usage has no live dispatch receipt");
              dispatch.usage = ev.dispatch.usage;
            }
            if (ev.type === "finish") {
              finishes++;
              receipt.usageState = ev.usage.state;
              const { inputTokens, outputTokens } = ev.usage;
              if (
                ev.usage.state === "KNOWN" &&
                isTokenCount(inputTokens) &&
                isTokenCount(outputTokens)
              ) {
                receipt.usageKnown = true;
                receipt.usage = {
                  state: "KNOWN",
                  inputTokens,
                  outputTokens,
                  totalTokens: inputTokens + outputTokens,
                };
              }
              // Preserve valid reported usage even when a later budget/time check fails.
              assertLiveTestUsage(budget, ev.usage, Date.now() - startedAt);
              expect(inputTokens).toBeGreaterThan(0);
              expect(outputTokens).toBeGreaterThan(0);
            }
          }
          expect(receipt.requests).toBe(1);
          expect(finishes).toBe(1);
          expect(receipt.nativeResponseIds.some((item) => item.kind === "response")).toBe(true);
          expect(text.trim().toLowerCase()).toBe("ok");
          assertLiveTestUsage(budget, receipt.usage ?? {}, Date.now() - startedAt);
          receipt.status = "PASS";
        } catch (error) {
          receipt.status = "FAIL";
          if (error instanceof ProviderError) {
            if (error.dispatches) receipt.dispatches = error.dispatches;
            if (error.usage) {
              receipt.usageState = error.usage.state;
              receipt.usage = { ...error.usage };
              receipt.usageKnown = error.usage.state === "KNOWN";
            }
          }
          // Never propagate upstream bodies, request headers, actual text or key-bearing errors.
          throw new Error(
            `Native ${providerId} acceptance failed; review the secret-free receipt.`,
          );
        } finally {
          receipt.elapsedMs = Date.now() - startedAt;
          await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
        }
      }, 20_000);
    },
  );
}
