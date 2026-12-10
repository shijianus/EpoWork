import {
  UnsupportedCapabilityError,
  type ModelCapabilities,
  type ModelDefinition,
  type ProviderId,
} from "@ai-workspace/contracts";

export type ReasoningEffort = "low" | "medium" | "high";

export interface ExtendedModelDefinition extends ModelDefinition {
  supportsTemperature: boolean;
  maxOutputTokens: number;
  reasoningEfforts: readonly ReasoningEffort[];
  lifecycle: {
    status: "active" | "deprecated" | "retired";
    checkedOn: string;
    deprecatedOn?: string;
    shutdownOn?: string;
    sources: readonly string[];
  };
  /** Public documentation verification, NOT an account entitlement or live API check. */
  verification: {
    status: "official-docs" | "unverified";
    checkedOn: string;
    sources: readonly string[];
  };
}

const efforts = ["low", "medium", "high"] as const;
const checkedOn = "2026-12-09";
const deprecations: Record<ProviderId, string> = {
  openai: "https://developers.openai.com/api/docs/deprecations",
  anthropic: "https://platform.claude.com/docs/en/about-claude/model-deprecations",
  google: "https://aistudio.google.com/docs/deprecations",
};
const capabilities = (
  contextWindow: number,
  fileInput: boolean,
  reasoningControl: boolean,
): ModelCapabilities => ({
  streaming: true,
  toolCalling: true,
  structuredOutput: true,
  imageInput: true,
  imageGeneration: false,
  fileInput,
  reasoningControl,
  contextWindow,
});

function model(
  id: string,
  providerId: ProviderId,
  displayName: string,
  contextWindow: number,
  maxOutputTokens: number,
  supportsTemperature: boolean,
  fileInput: boolean,
  reasoningControl: boolean,
  sources: string[],
): ExtendedModelDefinition {
  return {
    id,
    providerId,
    displayName,
    supportsTemperature,
    maxOutputTokens,
    capabilities: capabilities(contextWindow, fileInput, reasoningControl),
    reasoningEfforts: reasoningControl ? efforts : [],
    lifecycle: {
      status: id === "gpt-4o" || id === "gpt-4o-mini" ? "deprecated" : "active",
      checkedOn,
      ...(id === "gpt-4o" || id === "gpt-4o-mini"
        ? { deprecatedOn: "2026-10-14", shutdownOn: "2027-01-14" }
        : {}),
      sources: [deprecations[providerId]],
    },
    verification: { status: "official-docs", checkedOn, sources },
  };
}

const openai = (id: string) => [
  `https://developers.openai.com/api/docs/models/${id}`,
  "https://developers.openai.com/api/docs/guides/reasoning",
];
const anthropic = [
  "https://platform.claude.com/docs/en/models/overview",
  "https://platform.claude.com/docs/en/build-with-claude/effort",
];
const google = (id: string) => [
  `https://aistudio.google.com/docs/models/${id}`,
  "https://aistudio.google.com/docs/thinking",
];

/**
 * A conservative selectable subset of officially documented IDs, not a claim to be exhaustive.
 * Capability flags describe the exposed adapter path. Reasoning controls expose a verified
 * low/medium/high subset, including Terra, Luna, and Flash-Lite on the installed SDK.
 * OpenAI file formats are not assumed. Deprecated GPT-4o aliases remain explicit legacy
 * choices with shutdown metadata; they are never defaults.
 * Gemini 4 Argon is excluded: the official index marks it deprecated, with a Carbon redirect
 * starting 2026-12-15 (https://aistudio.google.com/docs/models).
 */
export const VERIFIED_MODELS: readonly ExtendedModelDefinition[] = [
  model(
    "gpt-6-astra",
    "openai",
    "GPT-6 Astra",
    1_050_000,
    128_000,
    false,
    false,
    true,
    openai("gpt-6-astra"),
  ),
  model(
    "gpt-6.1-sol",
    "openai",
    "GPT-6.1 Sol",
    1_050_000,
    128_000,
    false,
    false,
    true,
    openai("gpt-6.1-sol"),
  ),
  model(
    "gpt-6.1-terra",
    "openai",
    "GPT-6.1 Terra",
    1_050_000,
    128_000,
    false,
    false,
    true,
    openai("gpt-6.1-terra"),
  ),
  model(
    "gpt-6-luna",
    "openai",
    "GPT-6 Luna",
    1_050_000,
    128_000,
    false,
    false,
    true,
    openai("gpt-6-luna"),
  ),
  model("gpt-4o", "openai", "GPT-4o", 128_000, 16_384, true, false, false, openai("gpt-4o")),
  model(
    "gpt-4o-mini",
    "openai",
    "GPT-4o mini",
    128_000,
    16_384,
    true,
    false,
    false,
    openai("gpt-4o-mini"),
  ),
  model(
    "claude-fable-5-2",
    "anthropic",
    "Claude Fable 5.2",
    1_000_000,
    128_000,
    false,
    true,
    true,
    anthropic,
  ),
  model(
    "claude-opus-5-5",
    "anthropic",
    "Claude Opus 5.5",
    1_000_000,
    128_000,
    false,
    true,
    true,
    anthropic,
  ),
  model(
    "claude-sonnet-5-5",
    "anthropic",
    "Claude Sonnet 5.5",
    1_000_000,
    128_000,
    false,
    true,
    true,
    anthropic,
  ),
  model(
    "claude-haiku-5-5",
    "anthropic",
    "Claude Haiku 5.5",
    1_000_000,
    128_000,
    false,
    true,
    true,
    anthropic,
  ),
  model(
    "gemini-4-carbon",
    "google",
    "Gemini 4 Carbon",
    1_048_576,
    65_536,
    true,
    true,
    true,
    google("gemini-4-carbon"),
  ),
  model(
    "gemini-4-hydrogen",
    "google",
    "Gemini 4 Hydrogen",
    1_048_576,
    65_536,
    true,
    true,
    true,
    google("gemini-4-hydrogen"),
  ),
  model(
    "gemini-3.8-flash",
    "google",
    "Gemini 3.8 Flash",
    1_048_576,
    65_536,
    true,
    true,
    true,
    google("gemini-3.8-flash"),
  ),
  model(
    "gemini-3.5-flash-lite",
    "google",
    "Gemini 3.5 Flash-Lite",
    1_048_576,
    65_536,
    true,
    true,
    true,
    google("gemini-3.5-flash-lite"),
  ),
];

export const DEFAULT_MODELS: Readonly<Record<ProviderId, string>> = {
  openai: "gpt-6.1-sol",
  anthropic: "claude-sonnet-5-5",
  google: "gemini-4-hydrogen",
};

export function isModelSelectable(model: ExtendedModelDefinition, now = Date.now()): boolean {
  return (
    model.verification.status === "official-docs" &&
    model.verification.sources.length > 0 &&
    model.lifecycle.status !== "retired" &&
    (model.lifecycle.shutdownOn === undefined || now < Date.parse(model.lifecycle.shutdownOn))
  );
}

export function listModels(providerId?: ProviderId): ExtendedModelDefinition[] {
  return VERIFIED_MODELS.filter(
    (m) => (!providerId || m.providerId === providerId) && isModelSelectable(m),
  );
}

export function getModelById(modelId: string): ExtendedModelDefinition | undefined {
  return VERIFIED_MODELS.find((m) => m.id === modelId && isModelSelectable(m));
}

export function getCapabilitiesForModel(modelId: string): ModelCapabilities {
  return (
    getModelById(modelId)?.capabilities ?? {
      streaming: false,
      toolCalling: false,
      structuredOutput: false,
      imageInput: false,
      imageGeneration: false,
      fileInput: false,
      reasoningControl: false,
      contextWindow: 0,
    }
  );
}

export function assertModelCapability(
  modelId: string,
  capability: keyof Omit<ModelCapabilities, "contextWindow">,
): void {
  if (!getCapabilitiesForModel(modelId)[capability]) {
    throw new UnsupportedCapabilityError(capability, modelId);
  }
}
