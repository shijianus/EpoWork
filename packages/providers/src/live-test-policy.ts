import type { ProviderId } from "@ai-workspace/contracts";
import { getModelById } from "@ai-workspace/model-registry";
import { z } from "zod";
import { parseAcceptanceAuthorization, type AcceptanceAuthorization } from "./acceptance-policy.js";

type Environment = Record<string, string | undefined>;
const prefix = { openai: "OPENAI", anthropic: "ANTHROPIC", google: "GEMINI" } as const;
const approval = "I_AUTHORIZE_BILLABLE_REQUESTS";

/** Historical opt-in selector only. readLiveTestBudget must also validate the full grant. */
export function isLiveProviderAuthorized(providerId: ProviderId, env: Environment): boolean {
  return (
    env.RUN_LIVE_PROVIDER_TESTS === "1" && env[`RUN_LIVE_${prefix[providerId]}_TESTS`] === approval
  );
}

export interface LiveTestBudget {
  providerId: ProviderId;
  modelId: string;
  maxRequests: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxTotalTokens: number;
  maxDurationMs: number;
  authorization: AcceptanceAuthorization;
}

function validateBudget(budget: LiveTestBudget): AcceptanceAuthorization {
  let grant: AcceptanceAuthorization;
  try {
    grant = parseAcceptanceAuthorization(budget.authorization);
  } catch {
    throw new Error("Invalid or expired live AcceptanceAuthorization");
  }
  const model = getModelById(grant.modelId);
  if (
    grant.providerId !== budget.providerId ||
    grant.modelId !== budget.modelId ||
    !model ||
    model.providerId !== grant.providerId ||
    grant.maxRequests !== 1 ||
    grant.maxRequests !== budget.maxRequests ||
    grant.maxOutputTokens < 16 ||
    grant.maxOutputTokens > 128 ||
    grant.maxOutputTokens > model.maxOutputTokens ||
    grant.maxOutputTokens !== budget.maxOutputTokens ||
    grant.maxTotalTokens < 256 + grant.maxOutputTokens ||
    grant.maxTotalTokens > 512 ||
    grant.maxTotalTokens !== budget.maxTotalTokens ||
    grant.maxInputTokens > 256 ||
    grant.maxInputTokens !== budget.maxInputTokens ||
    grant.maxDurationMs > 15_000 ||
    grant.maxDurationMs !== budget.maxDurationMs ||
    grant.maxAgentToolRounds !== 0
  )
    throw new Error(
      "Live authorization scope or limits do not match the native single-request budget",
    );
  return grant;
}

export function readLiveTestBudget(providerId: ProviderId, env: Environment): LiveTestBudget {
  if (!isLiveProviderAuthorized(providerId, env))
    throw new Error("Live provider test is not independently authorized");
  const name = prefix[providerId];
  const number = (suffix: string, min: number, max: number) => {
    const raw = env[`LIVE_${name}_${suffix}`];
    const value = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new Error(`Invalid or missing LIVE_${name}_${suffix}`);
    return value;
  };
  const maxRequests = number("MAX_REQUESTS", 1, 1);
  const maxOutputTokens = number("MAX_OUTPUT_TOKENS", 16, 128);
  const maxTotalTokens = number("MAX_TOTAL_TOKENS", 256 + maxOutputTokens, 512);
  let authorization: AcceptanceAuthorization;
  try {
    authorization = parseAcceptanceAuthorization(
      JSON.parse(env[`LIVE_${name}_AUTHORIZATION_JSON`] ?? ""),
    );
  } catch {
    throw new Error(`Invalid or missing LIVE_${name}_AUTHORIZATION_JSON`);
  }
  const budget: LiveTestBudget = {
    providerId,
    modelId: authorization.modelId,
    maxRequests,
    maxInputTokens: authorization.maxInputTokens,
    maxOutputTokens,
    maxTotalTokens,
    maxDurationMs: authorization.maxDurationMs,
    authorization,
  };
  validateBudget(budget);
  return budget;
}

export function assertLiveTestUsage(
  budget: LiveTestBudget,
  usage: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number },
  elapsedMs: number,
): void {
  validateBudget(budget);
  const input = usage.inputTokens;
  const output = usage.outputTokens;
  if (
    input == null ||
    output == null ||
    !Number.isSafeInteger(input) ||
    !Number.isSafeInteger(output) ||
    input < 0 ||
    output < 0 ||
    input > budget.maxInputTokens ||
    output > budget.maxOutputTokens ||
    input + output > budget.maxTotalTokens ||
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0 ||
    elapsedMs >= budget.maxDurationMs ||
    (usage.reasoningTokens != null &&
      (!Number.isSafeInteger(usage.reasoningTokens) ||
        usage.reasoningTokens < 0 ||
        usage.reasoningTokens > output))
  )
    throw new Error(
      "Live usage is unknown or exceeds the authorized input/output/total/time limits",
    );
}

export const NATIVE_PROBE_PROMPT = "Reply with OK only.";

function probeBody(grant: AcceptanceAuthorization) {
  const role = z.literal("user");
  const text = z.literal(NATIVE_PROBE_PROMPT);
  const limit = z.literal(grant.maxOutputTokens);
  const model = z.literal(grant.modelId);
  if (grant.providerId === "google")
    return z
      .object({
        contents: z.tuple([
          z.object({ role, parts: z.tuple([z.object({ text }).strict()]) }).strict(),
        ]),
        generationConfig: z.object({ maxOutputTokens: limit }).strict(),
      })
      .strict();
  if (grant.providerId === "anthropic")
    return z
      .object({
        model,
        stream: z.literal(true),
        max_tokens: limit,
        messages: z.tuple([
          z
            .object({
              role,
              content: z.tuple([z.object({ type: z.literal("text"), text }).strict()]),
            })
            .strict(),
        ]),
      })
      .strict();
  return z
    .object({
      model,
      stream: z.literal(true),
      store: z.literal(false),
      max_output_tokens: limit,
      include: z.tuple([z.literal("reasoning.encrypted_content")]).optional(),
      input: z.tuple([
        z
          .object({
            type: z.literal("message").optional(),
            role,
            content: z.tuple([z.object({ type: z.literal("input_text"), text }).strict()]),
          })
          .strict(),
      ]),
    })
    .strict();
}

/** Claims one actual HTTP attempt with a fixed, single-turn native body. */
export function createLiveTestFetch(
  candidate: LiveTestBudget,
  transport: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  const grant = validateBudget(candidate);
  const budget = { ...candidate, authorization: grant };
  const expectedBody = probeBody(grant);
  const startedAt = Date.now();
  const deadline = Math.min(startedAt + budget.maxDurationMs, Date.parse(grant.expiresAt));
  let requests = 0;
  const roots = {
    openai: "https://api.openai.com/v1/responses",
    anthropic: "https://api.anthropic.com/v1/messages",
    google: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(budget.modelId)}:streamGenerateContent?alt=sse`,
  };
  return async (input, init) => {
    validateBudget(budget);
    if (Date.now() < startedAt || Date.now() >= deadline)
      throw new Error("Live authorization time limit reached");
    const url = input instanceof Request ? input.url : String(input);
    if (
      url !== roots[budget.providerId] ||
      init?.method !== "POST" ||
      typeof init.body !== "string"
    )
      throw new Error("Live request is outside the approved native endpoint");
    if (requests >= budget.maxRequests) throw new Error("Live HTTP request budget exceeded");
    if (new TextEncoder().encode(init.body).byteLength > budget.maxInputTokens)
      throw new Error("Live UTF-8 input budget constraint violated");
    let body: unknown;
    try {
      body = JSON.parse(init.body);
    } catch {
      throw new Error("Live native request body constraint violated");
    }
    if (!expectedBody.safeParse(body).success)
      throw new Error("Live native model, prompt or token constraint violated");
    const remainingMs = deadline - Date.now();
    if (remainingMs < 1) throw new Error("Live authorization time limit reached");
    const timeout = AbortSignal.timeout(remainingMs);
    const callerSignal = init.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    signal.throwIfAborted();
    requests++;
    return transport(input, { ...init, signal, redirect: "error" });
  };
}
