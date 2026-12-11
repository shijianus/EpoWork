import { isUsageRecord } from "./usage.js";

/** Controlled retries before upstream output; callers own the request/total-time budget. */
export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
}

function nativeError(err: Record<string, unknown>): Record<string, unknown> | undefined {
  let data = err.data;
  if (data == null && typeof err.responseBody === "string" && err.responseBody.length <= 16_384) {
    try {
      data = JSON.parse(err.responseBody);
    } catch {
      return undefined;
    }
  }
  if (!isUsageRecord(data)) return undefined;
  if (isUsageRecord(data.error)) return data.error;
  if (isUsageRecord(data.response) && isUsageRecord(data.response.error))
    return data.response.error;
  return data;
}

export function providerFailureReason(
  err: unknown,
): "context" | "quota" | "model" | "permission" | "credential" | "account" | undefined {
  if (!isUsageRecord(err)) return;
  const native = nativeError(err);
  const details = native?.details;
  const codes: unknown[] = [native?.type, native?.code, native?.status, err.code];
  if (isUsageRecord(details)) codes.push(details.error_code);
  if (Array.isArray(details)) {
    for (const detail of details) {
      if (isUsageRecord(detail) && detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo")
        codes.push(detail.reason);
    }
  }
  if (
    codes.some((code) =>
      ["context_length_exceeded", "model_context_window_exceeded"].includes(String(code)),
    )
  )
    return "context";
  if (
    codes.some((code) =>
      [
        "insufficient_quota",
        "credit_balance_exhausted",
        "enforced_spend_limit_reached",
        "billing_hard_limit_reached",
        "organization_spend_limit_exceeded",
        "project_spend_limit_exceeded",
        "contract_spend_limit_reached",
        "QUOTA_EXCEEDED",
        "BILLING_DISABLED",
      ].includes(String(code)),
    )
  )
    return "quota";
  if (
    codes.some((code) =>
      ["model_not_found", "model_deprecated", "model_retired", "NOT_FOUND"].includes(String(code)),
    )
  )
    return "model";
  if (
    codes.some((code) =>
      ["invalid_api_key", "authentication_error", "API_KEY_INVALID", "UNAUTHENTICATED"].includes(
        String(code),
      ),
    )
  )
    return "credential";
  if (
    codes.some((code) =>
      [
        "permission_denied",
        "permission_error",
        "model_access_denied",
        "PERMISSION_DENIED",
        "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
        "API_KEY_SERVICE_BLOCKED",
        "SERVICE_DISABLED",
      ].includes(String(code)),
    )
  )
    return "permission";
  if (
    codes.some((code) =>
      [
        "account_deactivated",
        "organization_deactivated",
        "account_disabled",
        "CONSUMER_INVALID",
      ].includes(String(code)),
    )
  )
    return "account";
}

function responseHeader(err: Record<string, unknown>, name: string): string | undefined {
  const headers = err.responseHeaders;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (!isUsageRecord(headers)) return undefined;
  const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return typeof value === "string" ? value : undefined;
}

export function isRetryableProviderError(err: unknown): boolean {
  if (!isUsageRecord(err)) return false;
  if (
    err.name === "AbortError" ||
    err.isRetryable === false ||
    providerFailureReason(err) ||
    responseHeader(err, "x-should-retry")?.trim().toLowerCase() === "false"
  )
    return false;
  const status = err.statusCode ?? err.status;
  return typeof status === "number" && [429, 500, 502, 503, 504, 529].includes(status);
}

function retryAfterMs(err: unknown): number | undefined {
  if (!isUsageRecord(err)) return undefined;
  const raw = responseHeader(err, "retry-after");
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const value = raw.trim();
  const delay = /^\d+(?:\.\d+)?$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay >= 0 && delay <= Number.MAX_SAFE_INTEGER
    ? delay
    : undefined;
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  // Split long Retry-After values instead of overflowing Node's timer into a 1ms retry.
  let remaining = ms;
  while (remaining > 0) {
    const delay = Math.min(remaining, 2_147_483_647);
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delay);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    remaining -= delay;
  }
}

export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const requestedRetries = options.maxRetries ?? 2;
  const maxRetries = Number.isFinite(requestedRetries)
    ? Math.min(2, Math.max(0, Math.floor(requestedRetries)))
    : 2;
  const requestedDelay = options.baseDelayMs ?? 300;
  const baseDelayMs = Number.isFinite(requestedDelay)
    ? Math.min(30_000, Math.max(0, requestedDelay))
    : 300;

  let attempt = 0;
  while (true) {
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableProviderError(err)) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 100);
      const delay = Math.max(baseDelayMs * 2 ** attempt, retryAfterMs(err) ?? 0) + jitter;
      attempt += 1;
      await sleepWithAbort(delay, options.signal);
    }
  }
}
