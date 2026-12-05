import type { ProviderId } from "@ai-workspace/contracts";

type Environment = Record<string, string | undefined>;
const prefix = { openai: "OPENAI", anthropic: "ANTHROPIC", google: "GEMINI" } as const;
const approval = "I_AUTHORIZE_BILLABLE_REQUESTS";

/** A key, or the old global switch alone, never authorizes a billable request. */
export function isLiveProviderAuthorized(providerId: ProviderId, env: Environment): boolean {
  return (
    env.RUN_LIVE_PROVIDER_TESTS === "1" && env[`RUN_LIVE_${prefix[providerId]}_TESTS`] === approval
  );
}

export interface LiveTestBudget {
  providerId: ProviderId;
  maxRequests: number;
  maxOutputTokens: number;
  maxTotalTokens: number;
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
  // Reserve 256 tokens for the fixed, tiny input and protocol overhead. No tools/history.
  const maxTotalTokens = number("MAX_TOTAL_TOKENS", 256 + maxOutputTokens, 512);
  return { providerId, maxRequests, maxOutputTokens, maxTotalTokens };
}

/** Counts HTTP attempts, not test cases. No retries, redirects, models list, or tool rounds. */
export function createLiveTestFetch(
  budget: LiveTestBudget,
  transport: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  let requests = 0;
  const roots = {
    openai: "https://api.openai.com/v1/responses",
    anthropic: "https://api.anthropic.com/v1/messages",
    google:
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse",
  };
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (
      url !== roots[budget.providerId] ||
      init?.method !== "POST" ||
      typeof init.body !== "string"
    ) {
      throw new Error("Live request is outside the approved native endpoint");
    }
    if (++requests > budget.maxRequests) throw new Error("Live HTTP request budget exceeded");
    const body = JSON.parse(init.body) as Record<string, unknown>;
    const config = body.generationConfig as Record<string, unknown> | undefined;
    const outputLimit = body.max_output_tokens ?? body.max_tokens ?? config?.maxOutputTokens;
    if (outputLimit !== budget.maxOutputTokens || body.tools != null || init.body.length > 2048) {
      throw new Error("Live token/input budget or no-tools constraint violated");
    }
    return transport(input, { ...init, redirect: "error" });
  };
}
