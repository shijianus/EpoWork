import { AppError, type ProviderId } from "@ai-workspace/contracts";
import { getModelById } from "@ai-workspace/model-registry";
import { wrapLanguageModel } from "ai";
import { providerFailureReason, withTransientRetry } from "./retry.js";
import type {
  NativeProviderOptions,
  NativeResponseIdObserver,
  NativeUsageObserver,
  ProviderDispatch,
} from "./types.js";
import { inspectUsage, isTokenCount, isUsageRecord, type ProviderUsage } from "./usage.js";

const count = isTokenCount;
const nativeId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value);

type PartialProviderUsage = {
  state?: ProviderUsage["state"];
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
};

function nativePartialUsage(
  providerId: ProviderId,
  usage: {
    inputTokens: { total?: number };
    outputTokens: { total?: number; reasoning?: number };
    raw?: Record<string, unknown>;
  },
  complete = true,
): ProviderUsage {
  const raw = usage.raw;
  if (!raw) return { state: "UNKNOWN" };
  let invalid = false;
  const sum = (main: unknown, extras: unknown[]): number | undefined => {
    if (main !== undefined && !count(main)) invalid = true;
    if (extras.some((value) => value != null && !count(value))) invalid = true;
    if (!count(main) || extras.some((value) => value != null && !count(value))) return;
    let total = main;
    for (const value of extras) if (count(value)) total += value;
    if (!count(total)) {
      invalid = true;
      return;
    }
    return total;
  };
  let input: unknown;
  let output: unknown;
  let reasoning: unknown;
  let total: unknown;
  if (providerId === "google") {
    input = sum(raw.promptTokenCount, [raw.toolUsePromptTokenCount]);
    output = sum(raw.candidatesTokenCount, [raw.thoughtsTokenCount]);
    reasoning = raw.thoughtsTokenCount ?? undefined;
    total = raw.totalTokenCount ?? undefined;
    if (
      raw.cachedContentTokenCount != null &&
      (!count(raw.cachedContentTokenCount) || (count(input) && raw.cachedContentTokenCount > input))
    )
      invalid = true;
  } else {
    input =
      providerId === "anthropic"
        ? sum(raw.input_tokens, [raw.cache_creation_input_tokens, raw.cache_read_input_tokens])
        : raw.input_tokens;
    output = raw.output_tokens;
    const details = raw.output_tokens_details;
    reasoning = isUsageRecord(details)
      ? details[providerId === "openai" ? "reasoning_tokens" : "thinking_tokens"]
      : undefined;
    total = providerId === "openai" ? (raw.total_tokens ?? undefined) : undefined;
    if (
      providerId === "anthropic" &&
      raw.iterations != null &&
      (!Array.isArray(raw.iterations) || raw.iterations.length !== 0)
    )
      invalid = true;
    const cache = raw.input_tokens_details;
    if (providerId === "openai" && isUsageRecord(cache)) {
      const read = cache.cached_tokens;
      const write = cache.cache_write_tokens;
      if (
        [read, write].some((value) => value != null && !count(value)) ||
        (count(input) && (count(read) ? read : 0) + (count(write) ? write : 0) > input)
      )
        invalid = true;
    }
  }
  const measured = inspectUsage(
    {
      inputTokens: input,
      outputTokens: output,
      reasoningTokens: reasoning ?? undefined,
      totalTokens: total,
    },
    complete,
  );
  if (invalid) measured.state = "INVALID";
  return measured;
}

function usageUnavailable(usage?: ProviderUsage): Error {
  return Object.assign(new Error("Provider usage unavailable"), {
    code: "PROVIDER_USAGE_UNAVAILABLE",
    ...(usage ? { details: { partialUsage: usage, usageState: usage.state } } : {}),
  });
}

function validateNativeUsage(
  providerId: ProviderId,
  usage: {
    inputTokens: { total?: number; cacheRead?: number; cacheWrite?: number };
    outputTokens: { total?: number; reasoning?: number };
    raw?: Record<string, unknown>;
  },
  complete: boolean,
): ProviderUsage {
  const measured = nativePartialUsage(providerId, usage, complete);
  if (measured.state !== "KNOWN") return measured;
  const normalized = inspectUsage({
    inputTokens: usage.inputTokens.total,
    outputTokens: usage.outputTokens.total,
    reasoningTokens: usage.outputTokens.reasoning,
  });
  if (
    normalized.state !== "KNOWN" ||
    normalized.inputTokens !== measured.inputTokens ||
    normalized.outputTokens !== measured.outputTokens
  )
    measured.state = "INVALID";
  return measured;
}

/** Validate the native SDK stream before the AI SDK generates fallback metadata or starts a tool follow-up. */
export function nativeStreamModel(
  providerId: ProviderId,
  model: Parameters<typeof wrapLanguageModel>[0]["model"],
  onResponseId?: NativeResponseIdObserver,
  onUsage?: NativeUsageObserver,
) {
  if (getModelById(model.modelId)?.providerId !== providerId)
    throw new AppError(
      "BAD_REQUEST",
      "Provider model is unavailable in the documented catalog",
      400,
    );
  return wrapLanguageModel({
    model,
    middleware: {
      wrapStream: async ({ doStream }) => {
        const result = await doStream();
        const headers = result.response?.headers;
        const header =
          providerId === "openai"
            ? headers?.["x-request-id"]
            : providerId === "anthropic"
              ? headers?.["request-id"]
              : undefined;
        if (onResponseId && nativeId(header))
          onResponseId({ providerId, kind: "request", id: header });
        let responseObserved = false;
        const stream = result.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              if (
                onResponseId &&
                !responseObserved &&
                part.type === "response-metadata" &&
                nativeId(part.id)
              ) {
                responseObserved = true;
                onResponseId({ providerId, kind: "response", id: part.id });
              }
              if (part.type === "finish") {
                const complete = !["error", "interrupted", "other", "unknown"].includes(
                  part.finishReason.unified,
                );
                const measured = validateNativeUsage(providerId, part.usage, complete);
                onUsage?.(measured);
                if (complete && measured.state !== "KNOWN") throw usageUnavailable(measured);
              }
              controller.enqueue(part);
            },
          }),
        );
        return { ...result, stream };
      },
    },
  });
}

/** Deliberately excludes upstream bodies, headers, URL, request data, and error causes. */
export class ProviderError extends Error {
  readonly statusCode?: number;
  usage?: ProviderUsage;
  dispatches?: ProviderDispatch[];
  readonly details?: { partialUsage?: PartialProviderUsage };
  readonly code:
    | "PROVIDER_HTTP_ERROR"
    | "PROVIDER_ERROR"
    | "PROVIDER_TIMEOUT"
    | "PROVIDER_ABORTED"
    | "PROVIDER_USAGE_UNAVAILABLE"
    | "PROVIDER_STREAM_INCOMPLETE"
    | "PROVIDER_CONTEXT_LIMIT"
    | "PROVIDER_QUOTA_EXHAUSTED"
    | "PROVIDER_MODEL_UNAVAILABLE"
    | "PROVIDER_PERMISSION_DENIED"
    | "PROVIDER_INVALID_CREDENTIAL"
    | "PROVIDER_ACCOUNT_DISABLED";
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
    const code =
      error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
    const reason = providerFailureReason(error);
    const failures = {
      context: ["PROVIDER_CONTEXT_LIMIT", "model context limit exceeded"],
      quota: ["PROVIDER_QUOTA_EXHAUSTED", "provider quota or credit exhausted"],
      model: ["PROVIDER_MODEL_UNAVAILABLE", "requested model unavailable"],
      permission: ["PROVIDER_PERMISSION_DENIED", "provider permission denied"],
      credential: ["PROVIDER_INVALID_CREDENTIAL", "provider credential rejected"],
      account: ["PROVIDER_ACCOUNT_DISABLED", "provider account disabled"],
    } as const;
    let failure: readonly [ProviderError["code"], string];
    if (timeout) failure = ["PROVIDER_TIMEOUT", "request timed out"];
    else if (abort) failure = ["PROVIDER_ABORTED", "request aborted"];
    else if (code === "PROVIDER_USAGE_UNAVAILABLE") failure = [code, "usage unavailable"];
    else if (code === "PROVIDER_STREAM_INCOMPLETE")
      failure = [code, "stream ended without a valid completion"];
    else if (reason) failure = failures[reason];
    else if (statusCode) failure = ["PROVIDER_HTTP_ERROR", `API returned HTTP ${statusCode}`];
    else failure = ["PROVIDER_ERROR", "provider request failed"];
    super(`${providerId} ${failure[1]}`);
    this.name = timeout ? "TimeoutError" : abort ? "AbortError" : "ProviderError";
    this.statusCode = statusCode;
    this.code = failure[0];
    if (
      this.code === "PROVIDER_USAGE_UNAVAILABLE" &&
      isUsageRecord(error) &&
      isUsageRecord(error.details) &&
      isUsageRecord(error.details.partialUsage)
    ) {
      const source = error.details.partialUsage;
      const partialUsage: PartialProviderUsage = {};
      for (const key of ["inputTokens", "outputTokens", "reasoningTokens"] as const) {
        const value = source[key];
        if (count(value)) partialUsage[key] = value;
      }
      if (source.state === "INVALID" || source.state === "PARTIAL" || source.state === "UNKNOWN")
        partialUsage.state = source.state;
      if (Object.keys(partialUsage).length) this.details = { partialUsage };
    }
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
            const responseBody = (await response.text()).slice(0, 16_384);
            throw Object.assign(new Error("Provider model listing failed"), {
              statusCode: response.status,
              responseHeaders: Object.fromEntries(response.headers),
              responseBody,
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
