import type { ProviderId } from "@ai-workspace/contracts";
import type { LanguageModel, ModelMessage, ToolSet } from "ai";
import type { ProviderUsage } from "./usage.js";

export interface ProviderDispatch {
  dispatchId: string;
  providerId: ProviderId;
  usage: ProviderUsage;
}

export interface NativeProviderOptions {
  /** Native API root, including its version (e.g. OpenAI /v1). */
  baseURL?: string;
  fetch?: typeof globalThis.fetch;
}

export interface NativeResponseId {
  providerId: ProviderId;
  kind: "request" | "response";
  id: string;
  dispatchId?: string;
}

export type NativeResponseIdObserver = (identity: NativeResponseId) => void;
export type NativeUsageObserver = (usage: ProviderUsage) => void;

export interface ProviderStreamRequest {
  /** Observes each supplied native request/response ID once per stream; never uses SDK fallback IDs. */
  onResponseId?: NativeResponseIdObserver;
  /** Must persist the conservative dispatch boundary before allowing the native call. */
  onDispatch?: (dispatch: ProviderDispatch) => Promise<void> | void;
  modelId: string;
  apiKey: string;
  systemPrompt?: string;
  messages: ModelMessage[];
  temperature?: number | null;
  maxTokens?: number | null;
  reasoningEffort?: "low" | "medium" | "high" | null;
  tools?: ToolSet;
  signal?: AbortSignal;
  /** Total wall-clock deadline, including tool steps and retry backoff. Default 60s. */
  timeoutMs?: number;
  /** At most two retries before any upstream output; zero disables retries. */
  maxRetries?: number;
  /** Maximum model requests with tools; default five. */
  maxSteps?: number;
}

export type NormalizedStreamEvent =
  | { type: "usage"; dispatch: ProviderDispatch; totalUsage: ProviderUsage }
  | { type: "text-delta"; delta: string }
  | { type: "reasoning-delta"; delta: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
  | { type: "tool-result"; toolCallId: string; toolName: string; output: unknown }
  | {
      type: "finish";
      finishReason: string;
      /** Validated totals across dispatches; incomplete attempts remain uncertain. */
      usage: ProviderUsage;
    };

export interface NativeProviderAdapter {
  readonly providerId: ProviderId;
  createLanguageModel(
    modelId: string,
    apiKey: string,
    onResponseId?: NativeResponseIdObserver,
    onUsage?: NativeUsageObserver,
  ): Exclude<LanguageModel, string>;
  listRemoteModels?(apiKey: string, signal?: AbortSignal): Promise<string[]>;
}
