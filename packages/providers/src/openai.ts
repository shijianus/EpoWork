import { createOpenAI } from "@ai-sdk/openai";
import { listNativeModels, nativeOptions, nativeStreamModel } from "./transport.js";
import type {
  NativeProviderAdapter,
  NativeProviderOptions,
  NativeResponseIdObserver,
} from "./types.js";

export class OpenAINativeAdapter implements NativeProviderAdapter {
  readonly providerId = "openai" as const;
  private readonly options;

  constructor(options: NativeProviderOptions = {}) {
    this.options = nativeOptions(options, "https://api.openai.com/v1");
  }

  createLanguageModel(modelId: string, apiKey: string, onResponseId?: NativeResponseIdObserver) {
    return nativeStreamModel(
      this.providerId,
      createOpenAI({ ...this.options, apiKey }).responses(modelId),
      onResponseId,
    );
  }

  listRemoteModels(apiKey: string, signal?: AbortSignal): Promise<string[]> {
    return listNativeModels(this.providerId, apiKey, this.options, signal);
  }
}
