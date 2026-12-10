import { AppError, type ProviderId } from "@ai-workspace/contracts";
import { getModelById } from "@ai-workspace/model-registry";
import { wrapLanguageModel } from "ai";
import { providerFailureReason, withTransientRetry } from "./retry.js";
import type { NativeProviderOptions, NativeResponseIdObserver } from "./types.js";

const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const nativeId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value);

type PartialProviderUsage = {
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
): PartialProviderUsage | undefined {
  const raw = usage.raw;
  const partial: PartialProviderUsage = {};
  const optionalCount = (value: unknown) => value == null || count(value);
  if (providerId === "google" && raw) {
    const prompt = raw.promptTokenCount;
    const toolPrompt = raw.toolUsePromptTokenCount;
    const candidates = raw.candidatesTokenCount;
    const thoughts = raw.thoughtsTokenCount;
    if (count(prompt) && optionalCount(toolPrompt)) {
      const input = prompt + Number(toolPrompt ?? 0);
      if (count(input)) partial.inputTokens = input;
    }
    if (count(candidates) && optionalCount(thoughts)) {
      const output = candidates + Number(thoughts ?? 0);
      if (count(output)) partial.outputTokens = output;
    }
    if (count(thoughts)) partial.reasoningTokens = thoughts;
  } else if (providerId === "anthropic" && raw) {
    const input = raw.input_tokens;
    const cacheCreate = raw.cache_creation_input_tokens;
    const cacheRead = raw.cache_read_input_tokens;
    const output = raw.output_tokens;
    const details = raw.output_tokens_details;
    const reasoning =
      details && typeof details === "object"
        ? (details as Record<string, unknown>).thinking_tokens
        : undefined;
    if (count(input) && optionalCount(cacheCreate) && optionalCount(cacheRead)) {
      const totalInput = input + Number(cacheCreate ?? 0) + Number(cacheRead ?? 0);
      if (count(totalInput)) partial.inputTokens = totalInput;
    }
    if (count(output)) partial.outputTokens = output;
    if (count(reasoning)) partial.reasoningTokens = reasoning;
  }
  return Object.keys(partial).length ? partial : undefined;
}

function usageUnavailable(partialUsage?: PartialProviderUsage): Error {
  return Object.assign(new Error("Provider usage unavailable"), {
    code: "PROVIDER_USAGE_UNAVAILABLE",
    ...(partialUsage ? { details: { partialUsage } } : {}),
  });
}

function validateNativeUsage(
  providerId: ProviderId,
  usage: {
    inputTokens: { total?: number; cacheRead?: number; cacheWrite?: number };
    outputTokens: { total?: number; reasoning?: number };
    raw?: Record<string, unknown>;
  },
): void {
  const input = usage.inputTokens.total;
  const output = usage.outputTokens.total;
  const reasoning = usage.outputTokens.reasoning;
  const raw = usage.raw;
  const optionalCount = (value: unknown) => value == null || count(value);
  let valid =
    count(input) &&
    count(output) &&
    count(input + output) &&
    [usage.inputTokens.cacheRead, usage.inputTokens.cacheWrite].every(optionalCount) &&
    Number(usage.inputTokens.cacheRead ?? 0) + Number(usage.inputTokens.cacheWrite ?? 0) <= input &&
    (reasoning === undefined || (count(reasoning) && reasoning <= output));
  if (valid && providerId === "google") {
    valid =
      !!raw &&
      count(raw.promptTokenCount) &&
      count(raw.candidatesTokenCount) &&
      [raw.thoughtsTokenCount, raw.toolUsePromptTokenCount, raw.cachedContentTokenCount].every(
        optionalCount,
      ) &&
      input === Number(raw.promptTokenCount) + Number(raw.toolUsePromptTokenCount ?? 0) &&
      output === Number(raw.candidatesTokenCount) + Number(raw.thoughtsTokenCount ?? 0) &&
      (raw.cachedContentTokenCount == null || Number(raw.cachedContentTokenCount) <= input!);
  } else if (valid && providerId === "anthropic") {
    valid =
      !!raw &&
      count(raw.input_tokens) &&
      count(raw.output_tokens) &&
      [raw.cache_creation_input_tokens, raw.cache_read_input_tokens].every(optionalCount) &&
      input ===
        Number(raw.input_tokens) +
          Number(raw.cache_creation_input_tokens ?? 0) +
          Number(raw.cache_read_input_tokens ?? 0) &&
      output === raw.output_tokens &&
      // Compaction/advisor/fallback iterations need separate model and billing attribution.
      // They are not part of this adapter's exposed single-model path.
      (raw.iterations == null || (Array.isArray(raw.iterations) && raw.iterations.length === 0));
  } else if (valid && providerId === "openai") {
    valid =
      !!raw &&
      count(raw.input_tokens) &&
      count(raw.output_tokens) &&
      input === raw.input_tokens &&
      output === raw.output_tokens;
  }
  const total =
    providerId === "google"
      ? raw?.totalTokenCount
      : providerId === "openai"
        ? raw?.total_tokens
        : undefined;
  if (!valid || (total != null && (!count(total) || total !== input! + output!))) {
    throw usageUnavailable(nativePartialUsage(providerId, usage));
  }
}

/** Validate the native SDK stream before the AI SDK generates fallback metadata or starts a tool follow-up. */
export function nativeStreamModel(
  providerId: ProviderId,
  model: Parameters<typeof wrapLanguageModel>[0]["model"],
  onResponseId?: NativeResponseIdObserver,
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
              if (
                part.type === "finish" &&
                !["error", "interrupted", "other"].includes(part.finishReason.unified)
              ) {
                validateNativeUsage(providerId, part.usage);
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
    | "PROVIDER_MODEL_UNAVAILABLE";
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
    if (this.code === "PROVIDER_USAGE_UNAVAILABLE" && error && typeof error === "object") {
      const details = (error as { details?: unknown }).details;
      const candidate =
        details && typeof details === "object"
          ? (details as { partialUsage?: unknown }).partialUsage
          : undefined;
      if (candidate && typeof candidate === "object") {
        const partialUsage: PartialProviderUsage = {};
        const source = candidate as Record<string, unknown>;
        for (const key of ["inputTokens", "outputTokens", "reasoningTokens"] as const) {
          const value = source[key];
          if (count(value)) partialUsage[key] = value;
        }
        if (Object.keys(partialUsage).length) this.details = { partialUsage };
      }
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
