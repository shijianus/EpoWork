import type { ProviderId } from "@ai-workspace/contracts";
import { withTransientRetry } from "./retry.js";
import type { NativeProviderOptions } from "./types.js";

/** Deliberately excludes upstream bodies, headers, URL, request data, and error causes. */
export class ProviderError extends Error {
  readonly statusCode?: number;
  readonly code: "PROVIDER_HTTP_ERROR" | "PROVIDER_ERROR" | "PROVIDER_TIMEOUT" | "PROVIDER_ABORTED";
  constructor(providerId: ProviderId, error: unknown, signal?: AbortSignal) {
    const status =
      error && typeof error === "object"
        ? ((error as { statusCode?: unknown; status?: unknown }).statusCode ??
          (error as { status?: unknown }).status)
        : undefined;
    const statusCode =
      typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
        ? status
        : undefined;
    const timeout =
      signal?.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError";
    const abort = signal?.aborted || (error instanceof Error && error.name === "AbortError");
    super(
      timeout
        ? `${providerId} request timed out`
        : abort
          ? `${providerId} request aborted`
          : statusCode
            ? `${providerId} API returned HTTP ${statusCode}`
            : `${providerId} provider request failed`,
    );
    this.name = timeout ? "TimeoutError" : abort ? "AbortError" : "ProviderError";
    this.statusCode = statusCode;
    this.code = timeout
      ? "PROVIDER_TIMEOUT"
      : abort
        ? "PROVIDER_ABORTED"
        : statusCode
          ? "PROVIDER_HTTP_ERROR"
          : "PROVIDER_ERROR";
  }
}

export function nativeOptions(
  options: NativeProviderOptions,
  defaultURL: string,
): NativeProviderOptions & { baseURL: string } {
  const url = new URL(options.baseURL ?? defaultURL);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid native provider API root");
  }
  return { ...options, baseURL: url.toString().replace(/\/$/, "") };
}

export async function listNativeModels(
  providerId: ProviderId,
  apiKey: string,
  options: NativeProviderOptions & { baseURL: string },
  parentSignal?: AbortSignal,
): Promise<string[]> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
  const headers: Record<string, string> =
    providerId === "openai"
      ? { Authorization: `Bearer ${apiKey}` }
      : providerId === "anthropic"
        ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
        : { "x-goog-api-key": apiKey };
  const ids = new Set<string>();
  let cursor: string | undefined;
  try {
    for (let page = 0; page < 20; page++) {
      const url = new URL(`${options.baseURL}/models`);
      if (cursor)
        url.searchParams.set(providerId === "anthropic" ? "after_id" : "pageToken", cursor);
      const body = await withTransientRetry(
        async () => {
          const response = await (options.fetch ?? globalThis.fetch)(url, { headers, signal });
          if (!response.ok) {
            await response.body?.cancel();
            throw Object.assign(new Error("Provider model listing failed"), {
              statusCode: response.status,
            });
          }
          return (await response.json()) as {
            data?: { id: string }[];
            models?: { name: string }[];
            has_more?: boolean;
            last_id?: string;
            nextPageToken?: string;
          };
        },
        { signal, maxRetries: 2 },
      );
      for (const entry of providerId === "google" ? (body.models ?? []) : (body.data ?? [])) {
        const id = "name" in entry ? entry.name.replace(/^models\//, "") : entry.id;
        if (typeof id !== "string" || !id) throw new Error("Invalid model listing");
        ids.add(id);
      }
      const next =
        providerId === "anthropic" && body.has_more
          ? body.last_id
          : providerId === "google"
            ? body.nextPageToken
            : undefined;
      if (!next) {
        if (body.has_more) throw new Error("Missing model listing cursor");
        return [...ids].sort();
      }
      if (next === cursor) throw new Error("Repeated model listing cursor");
      cursor = next;
    }
    throw new Error("Model listing page limit exceeded");
  } catch (error) {
    throw new ProviderError(providerId, error, signal);
  }
}
