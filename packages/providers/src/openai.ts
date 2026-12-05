import { createOpenAI } from "@ai-sdk/openai";
import { listNativeModels, nativeOptions } from "./transport.js";
import type { NativeProviderAdapter, NativeProviderOptions } from "./types.js";

export class OpenAINativeAdapter implements NativeProviderAdapter {
  readonly providerId = "openai" as const;
  private readonly options;

  constructor(options: NativeProviderOptions = {}) {
    this.options = nativeOptions(options, "https://api.openai.com/v1");
  }

  createLanguageModel(modelId: string, apiKey: string) {
    return createOpenAI({ ...this.options, apiKey }).responses(modelId);
  }

  listRemoteModels(apiKey: string, signal?: AbortSignal): Promise<string[]> {
    return listNativeModels(this.providerId, apiKey, this.options, signal);
  }
}
