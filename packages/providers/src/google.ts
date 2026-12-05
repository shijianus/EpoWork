import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { listNativeModels, nativeOptions } from "./transport.js";
import type { NativeProviderAdapter, NativeProviderOptions } from "./types.js";

export class GoogleNativeAdapter implements NativeProviderAdapter {
  readonly providerId = "google" as const;
  private readonly options;

  constructor(options: NativeProviderOptions = {}) {
    this.options = nativeOptions(options, "https://generativelanguage.googleapis.com/v1beta");
  }

  createLanguageModel(modelId: string, apiKey: string) {
    return createGoogleGenerativeAI({ ...this.options, apiKey })(modelId);
  }

  listRemoteModels(apiKey: string, signal?: AbortSignal): Promise<string[]> {
    return listNativeModels(this.providerId, apiKey, this.options, signal);
  }
}
