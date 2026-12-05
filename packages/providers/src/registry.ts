import { AppError, type ProviderId } from "@ai-workspace/contracts";
import { getModelById } from "@ai-workspace/model-registry";
import { stepCountIs, streamText } from "ai";
import { AnthropicNativeAdapter } from "./anthropic.js";
import { GoogleNativeAdapter } from "./google.js";
import { OpenAINativeAdapter } from "./openai.js";
import { withTransientRetry } from "./retry.js";
import { ProviderError } from "./transport.js";
import type {
  NativeProviderAdapter,
  NormalizedStreamEvent,
  ProviderStreamRequest,
} from "./types.js";

function integerInRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AppError("BAD_REQUEST", `Invalid ${label}`, 400);
  }
  return value;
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

    try {
      const model = adapter.createLanguageModel(req.modelId, req.apiKey);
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
            abortSignal: AbortSignal.any([signal, attempt.signal]),
            // The SDK default logs the raw API error, including request data. Never use it.
            onError: () => {},
          });
          const iterator = result.fullStream[Symbol.asyncIterator]();
          try {
            while (true) {
              const first = await iterator.next();
              signal.throwIfAborted();
              if (first.done) throw new Error("Provider stream ended without a finish event");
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
          } else if (part.type === "finish") {
            if (part.finishReason === "error") throw new Error("Provider stream failed");
            finished = true;
            yield {
              type: "finish",
              finishReason: part.finishReason,
              usage: {
                inputTokens: part.totalUsage.inputTokens ?? 0,
                outputTokens: part.totalUsage.outputTokens ?? 0,
                reasoningTokens: part.totalUsage.outputTokenDetails?.reasoningTokens ?? 0,
              },
            };
          }
          next = await iterator.next();
        }
        signal.throwIfAborted();
        if (!finished) throw new Error("Provider stream ended without a finish event");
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
      throw new ProviderError(providerId, error, failureSignal);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}
