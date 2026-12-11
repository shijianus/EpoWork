import { AppError, type ProviderId } from "@ai-workspace/contracts";
import { getModelById } from "@ai-workspace/model-registry";
import { stepCountIs, streamText, wrapLanguageModel } from "ai";
import { createId } from "@ai-workspace/shared";
import { inspectUsage, isUsageRecord, sumUsage } from "./usage.js";
import { AnthropicNativeAdapter } from "./anthropic.js";
import { GoogleNativeAdapter } from "./google.js";
import { OpenAINativeAdapter } from "./openai.js";
import { withTransientRetry } from "./retry.js";
import { ProviderError } from "./transport.js";
import type {
  NativeProviderAdapter,
  ProviderDispatch,
  NormalizedStreamEvent,
  ProviderStreamRequest,
} from "./types.js";

function integerInRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AppError("BAD_REQUEST", `Invalid ${label}`, 400);
  }
  return value;
}

function hasTokenCounts(usage: {
  inputTokens?: unknown;
  outputTokens?: unknown;
}): usage is { inputTokens: number; outputTokens: number } {
  return (
    typeof usage.inputTokens === "number" &&
    typeof usage.outputTokens === "number" &&
    Number.isSafeInteger(usage.inputTokens) &&
    Number.isSafeInteger(usage.outputTokens) &&
    usage.inputTokens >= 0 &&
    usage.outputTokens >= 0
  );
}

function incompleteStream(): Error {
  return Object.assign(new Error("Provider stream ended without a valid completion"), {
    code: "PROVIDER_STREAM_INCOMPLETE",
  });
}

function usageUnavailable(): Error {
  return Object.assign(new Error("Provider usage unavailable"), {
    code: "PROVIDER_USAGE_UNAVAILABLE",
  });
}

export class ProviderRegistry {
  private readonly adapters = new Map<ProviderId, NativeProviderAdapter>();

  /** Pass adapters to use an isolated native endpoint in protocol/E2E tests. */
  constructor(adapters?: readonly NativeProviderAdapter[]) {
    for (const adapter of adapters ?? [
      new OpenAINativeAdapter(),
      new AnthropicNativeAdapter(),
      new GoogleNativeAdapter(),
    ]) {
      this.register(adapter);
    }
  }

  register(adapter: NativeProviderAdapter): void {
    this.adapters.set(adapter.providerId, adapter);
  }

  get(providerId: ProviderId): NativeProviderAdapter {
    const adapter = this.adapters.get(providerId);
    if (!adapter) throw new AppError("BAD_REQUEST", "Unsupported provider", 400);
    return adapter;
  }

  async *streamChat(
    providerId: ProviderId,
    req: ProviderStreamRequest,
  ): AsyncGenerator<NormalizedStreamEvent> {
    const adapter = this.get(providerId);
    const meta = getModelById(req.modelId);
    if (!meta || meta.providerId !== providerId) {
      throw new AppError(
        "BAD_REQUEST",
        "Model is not in the documented selectable provider catalog",
        400,
      );
    }
    if (!req.apiKey.trim()) throw new AppError("BAD_REQUEST", "Provider API key is required", 400);
    if (req.reasoningEffort != null && !meta.reasoningEfforts.includes(req.reasoningEffort)) {
      throw new AppError(
        "BAD_REQUEST",
        "Reasoning effort is not supported by this model adapter",
        400,
      );
    }
    if (
      req.temperature != null &&
      (!Number.isFinite(req.temperature) || req.temperature < 0 || req.temperature > 2)
    ) {
      throw new AppError("BAD_REQUEST", "Invalid temperature", 400);
    }
    const maxOut = integerInRange(
      req.maxTokens ?? Math.min(4096, meta.maxOutputTokens),
      1,
      meta.maxOutputTokens,
      "maxTokens",
    );
    const maxSteps = integerInRange(req.maxSteps ?? 5, 1, 5, "maxSteps");
    const maxRetries = integerInRange(req.maxRetries ?? 2, 0, 2, "maxRetries");
    const timeoutMs = integerInRange(req.timeoutMs ?? 60_000, 1, 300_000, "timeoutMs");
    const controller = new AbortController();
    const signal = req.signal
      ? AbortSignal.any([req.signal, controller.signal])
      : controller.signal;
    const timer = setTimeout(
      () => controller.abort(new DOMException("Provider deadline exceeded", "TimeoutError")),
      timeoutMs,
    );
    const providerOptions = {
      openai: {
        store: false,
        ...(req.reasoningEffort
          ? { reasoningEffort: req.reasoningEffort, reasoningSummary: "auto" }
          : {}),
      },
      ...(providerId === "anthropic" && req.reasoningEffort
        ? { anthropic: { effort: req.reasoningEffort } }
        : {}),
      ...(providerId === "google" && req.reasoningEffort
        ? {
            google: {
              thinkingConfig: { thinkingLevel: req.reasoningEffort, includeThoughts: true },
            },
          }
        : {}),
    };

    const dispatches: ProviderDispatch[] = [];
    let currentDispatch: ProviderDispatch | undefined;
    let publishedUsage = 0;
    const totalUsage = () => sumUsage(dispatches.map(dispatch => dispatch.usage));
    try {
      const native = adapter.createLanguageModel(req.modelId, req.apiKey, (identity) =>
        req.onResponseId?.({ ...identity, ...(currentDispatch ? { dispatchId: currentDispatch.dispatchId } : {}) }),
      );
      const model = wrapLanguageModel({
        model: native,
        middleware: {
          wrapStream: async ({ doStream }) => {
            signal.throwIfAborted();
            const dispatch: ProviderDispatch = { dispatchId: createId("dsp"), providerId, usage: { state: "UNKNOWN" } };
            await req.onDispatch?.(dispatch);
            signal.throwIfAborted();
            currentDispatch = dispatch;
            dispatches.push(dispatch);
            return doStream();
          },
        },
      });
      // streamText is lazy: retry the first actual stream read, not its synchronous factory.
      // SDK retries are disabled so there is exactly one retry owner. Once any provider
      // output arrives, never replay the stream (especially after a tool side effect).
      const { iterator, first } = await withTransientRetry(
        async () => {
          signal.throwIfAborted();
          const attempt = new AbortController();
          const result = streamText({
            model,
            system: req.systemPrompt,
            messages: req.messages,
            ...(meta.supportsTemperature && req.temperature != null
              ? { temperature: req.temperature }
              : {}),
            maxOutputTokens: maxOut,
            ...(req.tools ? { tools: req.tools, stopWhen: stepCountIs(maxSteps) } : {}),
            providerOptions,
            maxRetries: 0,
            streamRetries: 0,
            onLanguageModelCallEnd: (step) => {
              if (!currentDispatch) throw incompleteStream();
              currentDispatch.usage = inspectUsage({ inputTokens: step.usage.inputTokens, outputTokens: step.usage.outputTokens, reasoningTokens: step.usage.outputTokenDetails?.reasoningTokens });
              if (currentDispatch.usage.state !== "KNOWN") throw usageUnavailable();
            },
            abortSignal: AbortSignal.any([signal, attempt.signal]),
            // The SDK default logs the raw API error, including request data. Never use it.
            onError: () => {},
          });
          const iterator = result.fullStream[Symbol.asyncIterator]();
          try {
            while (true) {
              const first = await iterator.next();
              signal.throwIfAborted();
              if (first.done) throw incompleteStream();
              if (first.value.type === "error") throw first.value.error;
              if (first.value.type === "start" || first.value.type === "start-step") continue;
              return { iterator, first };
            }
          } catch (error) {
            attempt.abort();
            await iterator.return?.();
            throw error;
          }
        },
        { maxRetries, signal },
      );

      let next: Awaited<ReturnType<typeof iterator.next>> = first;
      let finished = false;
      try {
        while (!next.done) {
          signal.throwIfAborted();
          const part = next.value;
          if (part.type === "text-delta" || part.type === "reasoning-delta") {
            yield { type: part.type, delta: part.text };
          } else if (part.type === "tool-call") {
            yield {
              type: "tool-call",
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: part.input,
            };
          } else if (part.type === "tool-result") {
            yield {
              type: "tool-result",
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              output: part.output,
            };
          } else if (part.type === "error" || part.type === "tool-error") {
            throw part.error;
          } else if (part.type === "abort") {
            throw new DOMException("Aborted", "AbortError");
          } else if (part.type === "finish-step") {
            if (["error", "interrupted", "unknown", "other"].includes(part.finishReason)) {
              throw incompleteStream();
            }
            if (!hasTokenCounts(part.usage)) throw usageUnavailable();
            // The Google SDK fills omitted native counters with zero. Validate the raw
            // per-request metadata so an absent counter never becomes known zero usage.
            if (providerId === "google") {
              const raw = part.providerMetadata?.google?.usageMetadata;
              if (!isUsageRecord(raw) || !hasTokenCounts({ inputTokens: raw.promptTokenCount, outputTokens: raw.candidatesTokenCount }))
                throw usageUnavailable();
            }
            while (publishedUsage < dispatches.length) {
              const dispatch = dispatches[publishedUsage];
              if (!dispatch || dispatch.usage.state !== "KNOWN") break;
              publishedUsage += 1;
              yield { type: "usage", dispatch, totalUsage: sumUsage(dispatches.slice(0, publishedUsage).map(item => item.usage)) };
            }
          } else if (part.type === "finish") {
            if (["error", "interrupted", "unknown", "other"].includes(part.finishReason)) {
              throw incompleteStream();
            }
            if (!hasTokenCounts(part.totalUsage) || totalUsage().state !== "KNOWN") throw usageUnavailable();
            finished = true;
            yield {
              type: "finish",
              finishReason: part.finishReason,
              usage: {
                inputTokens: part.totalUsage.inputTokens,
                outputTokens: part.totalUsage.outputTokens,
                reasoningTokens: part.totalUsage.outputTokenDetails?.reasoningTokens ?? 0,
              },
            };
          }
          next = await iterator.next();
        }
        signal.throwIfAborted();
        if (!finished) throw incompleteStream();
      } finally {
        controller.abort();
        await iterator.return?.();
      }
    } catch (error) {
      const failureSignal = req.signal?.aborted
        ? req.signal
        : controller.signal.reason instanceof Error &&
            controller.signal.reason.name === "TimeoutError"
          ? controller.signal
          : undefined;
      const failure = new ProviderError(providerId, error, failureSignal);
      if (currentDispatch?.usage.state !== "KNOWN" && currentDispatch) {
        const partial = isUsageRecord(error) && isUsageRecord(error.details) ? error.details.partialUsage : undefined;
        const measured = inspectUsage(partial, false);
        if (isUsageRecord(partial) && partial.state === "INVALID") measured.state = "INVALID";
        currentDispatch.usage = measured;
      }
      failure.usage = totalUsage();
      throw failure;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}
