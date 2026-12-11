import { createAnthropic } from "@ai-sdk/anthropic";
import { listNativeModels, nativeOptions, nativeStreamModel } from "./transport.js";
import type {
  NativeProviderAdapter,
  NativeProviderOptions,
  NativeResponseIdObserver,
  NativeUsageObserver,
} from "./types.js";

export class AnthropicNativeAdapter implements NativeProviderAdapter {
  readonly providerId = "anthropic" as const;
  private readonly options;

  constructor(options: NativeProviderOptions = {}) {
    this.options = nativeOptions(options, "https://api.anthropic.com/v1");
  }

  createLanguageModel(
    modelId: string,
    apiKey: string,
    onResponseId?: NativeResponseIdObserver,
    onUsage?: NativeUsageObserver,
  ) {
    return nativeStreamModel(
      this.providerId,
      createAnthropic({ ...this.options, apiKey })(modelId),
      onResponseId,
      onUsage,
    );
  }

  listRemoteModels(apiKey: string, signal?: AbortSignal): Promise<string[]> {
    return listNativeModels(this.providerId, apiKey, this.options, signal);
  }
}
