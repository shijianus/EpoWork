/** Controlled retries before upstream output; callers own the request/total-time budget. */
export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
}

type ErrorMetadata = {
  statusCode?: number;
  status?: number;
  name?: string;
  code?: string;
  data?: unknown;
  responseBody?: string;
  responseHeaders?: Record<string, string> | Headers;
};

function nativeError(err: ErrorMetadata): Record<string, unknown> | undefined {
  let data = err.data;
  if (data == null && typeof err.responseBody === "string" && err.responseBody.length <= 16_384) {
    try {
      data = JSON.parse(err.responseBody);
    } catch {
      return undefined;
    }
  }
  if (!data || typeof data !== "object") return undefined;
  const error = (data as { error?: unknown }).error;
  return error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
}

export function providerFailureReason(err: unknown): "context" | "quota" | "model" | undefined {
  if (!err || typeof err !== "object") return;
  const meta = err as ErrorMetadata;
  const parsed = nativeError(meta) ?? meta.data;
  const native =
    parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  const details = native?.details as { error_code?: unknown } | undefined;
  const codes = [native?.type, native?.code, details?.error_code, meta.code];
  if (
    codes.some(
      (code) => code === "context_length_exceeded" || code === "model_context_window_exceeded",
    )
  )
    return "context";
  if (
    codes.some(
      (code) =>
        code === "insufficient_quota" ||
        code === "credit_balance_exhausted" ||
        code === "enforced_spend_limit_reached" ||
        code === "billing_hard_limit_reached" ||
        code === "organization_spend_limit_exceeded" ||
        code === "project_spend_limit_exceeded" ||
        code === "contract_spend_limit_reached",
    )
  )
    return "quota";
  if (
    codes.some(
      (code) =>
        code === "model_not_found" || code === "model_deprecated" || code === "model_retired",
    )
  )
    return "model";
}

function responseHeader(err: ErrorMetadata, name: string): string | undefined {
  return err.responseHeaders instanceof Headers
    ? (err.responseHeaders.get(name) ?? undefined)
    : Object.entries(err.responseHeaders ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
}

export function isRetryableProviderError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const meta = err as ErrorMetadata;
  if (
    meta.name === "AbortError" ||
    providerFailureReason(err) ||
    responseHeader(meta, "x-should-retry")?.trim().toLowerCase() === "false"
  )
    return false;
  const status = meta.statusCode ?? meta.status;
  if (typeof status === "number") {
    return [429, 500, 502, 503, 504, 529].includes(status);
  }
  return (
    meta.name === "TimeoutError" ||
    ["ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"].includes(meta.code ?? "")
  );
}

function retryAfterMs(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const raw = responseHeader(err as ErrorMetadata, "retry-after");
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
