import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { listNativeModels, nativeOptions, nativeStreamModel } from "./transport.js";
import type {
  NativeProviderAdapter,
  NativeProviderOptions,
  NativeResponseIdObserver,
  NativeUsageObserver,
} from "./types.js";

export class GoogleNativeAdapter implements NativeProviderAdapter {
  readonly providerId = "google" as const;
  private readonly options;

  constructor(options: NativeProviderOptions = {}) {
    this.options = nativeOptions(options, "https://generativelanguage.googleapis.com/v1beta");
  }

  createLanguageModel(
    modelId: string,
    apiKey: string,
    onResponseId?: NativeResponseIdObserver,
    onUsage?: NativeUsageObserver,
  ) {
    const fetch = this.options.fetch ?? globalThis.fetch;
    const sdk = createGoogleGenerativeAI({
      ...this.options,
      apiKey,
      fetch: (input, init) => {
        // The SDK follows CONTINUATION inside one doStream. This adapter exposes only synchronous output.
        if (
          typeof init?.body === "string" &&
          Object.hasOwn(JSON.parse(init.body), "continuationToken")
        )
          throw Object.assign(new Error("Unapproved Gemini long-decode continuation"), {
            code: "PROVIDER_STREAM_INCOMPLETE",
          });
        return fetch(input, init);
      },
    });
    return nativeStreamModel(this.providerId, sdk(modelId), onResponseId, onUsage);
  }

  listRemoteModels(apiKey: string, signal?: AbortSignal): Promise<string[]> {
    return listNativeModels(this.providerId, apiKey, this.options, signal);
  }
}
