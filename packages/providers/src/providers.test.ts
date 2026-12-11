import { describe, expect, it, vi } from "vitest";
import { ProviderRegistry, isRetryableProviderError, withTransientRetry } from "./index.js";

describe("providers registry and retry policy", () => {
  it("registers native OpenAI, Anthropic, and Google adapters", () => {
    const registry = new ProviderRegistry();
    expect(registry.get("openai").providerId).toBe("openai");
    expect(registry.get("anthropic").providerId).toBe("anthropic");
    expect(registry.get("google").providerId).toBe("google");

    expect(registry.get("openai").createLanguageModel("gpt-6.1-sol", "sk-test")).toBeTruthy();
    expect(
      registry.get("anthropic").createLanguageModel("claude-sonnet-5-5", "sk-ant-test"),
    ).toBeTruthy();
    expect(
      registry.get("google").createLanguageModel("gemini-4-hydrogen", "AIzaTest"),
    ).toBeTruthy();
  });

  it("retries transient 503/429 errors up to maxRetries and never retries 401 or AbortError", async () => {
    let attempts = 0;
    const ok = await withTransientRetry(
      async () => {
        attempts += 1;
        if (attempts < 2) {
          const err = new Error("Service Unavailable") as Error & { statusCode: number };
          err.statusCode = 503;
          throw err;
        }
        return "recovered";
      },
      { maxRetries: 2, baseDelayMs: 5 },
    );
    expect(ok).toBe("recovered");
    expect(attempts).toBe(2);

    let authAttempts = 0;
    await expect(
      withTransientRetry(
        async () => {
          authAttempts += 1;
          const err = new Error("Unauthorized") as Error & { statusCode: number };
          err.statusCode = 401;
          throw err;
        },
        { maxRetries: 2, baseDelayMs: 5 },
      ),
    ).rejects.toThrow("Unauthorized");
    expect(authAttempts).toBe(1);
    expect(isRetryableProviderError(new DOMException("Aborted", "AbortError"))).toBe(false);
  });

  it.each([
    { error: { code: "credit_balance_exhausted" } },
    { error: { type: "insufficient_quota" } },
    { error: { code: "insufficient_quota" } },
    { error: { details: { error_code: "enforced_spend_limit_reached" } } },
    { error: { code: "organization_spend_limit_exceeded" } },
    { error: { code: "project_spend_limit_exceeded" } },
    { error: { details: { error_code: "contract_spend_limit_reached" } } },
    { type: "response.failed", response: { error: { code: "project_spend_limit_exceeded" } } },
    {
      error: {
        status: "RESOURCE_EXHAUSTED",
        details: [
          { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXCEEDED" },
        ],
      },
    },
    { error: { status: "PERMISSION_DENIED" } },
    { error: { code: "account_deactivated" } },
    { error: { code: "invalid_api_key" } },
  ])("never retries quota/credit/spend errors: %j", async (data) => {
    const failure = Object.assign(new Error("private upstream message"), { statusCode: 429, data });
    const attempt = vi.fn().mockRejectedValue(failure);
    await expect(withTransientRetry(attempt, { baseDelayMs: 0 })).rejects.toBe(failure);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(isRetryableProviderError({ statusCode: 429, responseBody: JSON.stringify(data) })).toBe(
      false,
    );
  });

  it("honors SDK retry refusal and never replays an ambiguous network failure", () => {
    expect(isRetryableProviderError({ statusCode: 429, isRetryable: false })).toBe(false);
    for (const code of ["ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"])
      expect(isRetryableProviderError({ code })).toBe(false);
    expect(isRetryableProviderError({ name: "TimeoutError" })).toBe(false);
    expect(
      isRetryableProviderError({
        statusCode: 429,
        data: {
          error: {
            status: "RESOURCE_EXHAUSTED",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "RATE_LIMIT_EXCEEDED",
              },
            ],
          },
        },
      }),
    ).toBe(true);
  });

  it.each([500, 529])(
    "recognizes transient HTTP %i without overriding disabled retries",
    async (statusCode) => {
      const failure = Object.assign(new Error("transient"), { statusCode });
      expect(isRetryableProviderError(failure)).toBe(true);
      const attempt = vi.fn().mockRejectedValue(failure);
      await expect(withTransientRetry(attempt, { maxRetries: 0 })).rejects.toBe(failure);
      expect(attempt).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["seconds", "date"])("honors Retry-After %s as a minimum", async (kind) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
      const retryAfter = kind === "seconds" ? "2" : "Tue, 08 Dec 2026 00:00:02 GMT";
      const failure = Object.assign(new Error("temporary"), {
        statusCode: 429,
        responseHeaders: { "Retry-After": retryAfter },
      });
      const attempt = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue("ok");
      const result = withTransientRetry(attempt, { baseDelayMs: 0 });
      await vi.advanceTimersByTimeAsync(1999);
      expect(attempt).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(101);
      await expect(result).resolves.toBe("ok");
      expect(attempt).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a long Retry-After without opening another attempt", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const failure = Object.assign(new Error("temporary"), {
        statusCode: 529,
        responseHeaders: { "retry-after": "3600" },
      });
      const attempt = vi.fn().mockRejectedValue(failure);
      const result = withTransientRetry(attempt, { signal: controller.signal });
      const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await rejected;
      expect(attempt).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
