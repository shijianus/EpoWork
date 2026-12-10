import { describe, expect, it } from "vitest";
import { UnsupportedCapabilityError } from "@ai-workspace/contracts";
import {
  assertModelCapability,
  DEFAULT_MODELS,
  getCapabilitiesForModel,
  getModelById,
  isModelSelectable,
  listModels,
  VERIFIED_MODELS,
} from "./index.js";

describe("documented selectable model catalog", () => {
  it("lists unique, sourced models across all three providers without claiming live entitlement", () => {
    for (const provider of ["openai", "anthropic", "google"] as const) {
      expect(listModels(provider).length).toBeGreaterThanOrEqual(4);
      expect(getModelById(DEFAULT_MODELS[provider])?.providerId).toBe(provider);
    }
    const models = listModels();
    expect(new Set(models.map((model) => model.id)).size).toBe(models.length);
    for (const model of models) {
      expect(model.verification.status).toBe("official-docs");
      expect(model.verification.checkedOn).toBe("2026-12-09");
      expect(model.lifecycle.checkedOn).toBe("2026-12-09");
      expect(model.lifecycle.sources.length).toBeGreaterThan(0);
      expect(model.verification.sources.length).toBeGreaterThan(0);
      for (const source of model.verification.sources) {
        expect(["developers.openai.com", "platform.claude.com", "aistudio.google.com"]).toContain(
          new URL(source).hostname,
        );
      }
      expect(model.capabilities.reasoningControl).toBe(model.reasoningEfforts.length > 0);
    }
  });

  it("excludes deprecated Argon and never advertises unknown models as capable", () => {
    expect(listModels().some((model) => model.id === "gemini-4-argon")).toBe(false);
    expect(getModelById("unverified-invented-model")).toBeUndefined();
    expect(getCapabilitiesForModel("unverified-invented-model")).toEqual({
      streaming: false,
      toolCalling: false,
      structuredOutput: false,
      imageInput: false,
      imageGeneration: false,
      fileInput: false,
      reasoningControl: false,
      contextWindow: 0,
    });
    expect(() => assertModelCapability("unverified-invented-model", "toolCalling")).toThrow(
      UnsupportedCapabilityError,
    );
  });

  it("reflects current Claude effort and sampling constraints including Haiku", () => {
    for (const model of listModels("anthropic")) {
      expect(model.supportsTemperature).toBe(false);
      expect(model.reasoningEfforts).toEqual(["low", "medium", "high"]);
      expect(model.maxOutputTokens).toBe(128_000);
      expect(model.capabilities.contextWindow).toBe(1_000_000);
    }
  });

  it("uses documented numeric context and synchronous output limits", () => {
    expect(getModelById("gpt-6.1-sol")).toMatchObject({
      maxOutputTokens: 128_000,
      capabilities: { contextWindow: 1_050_000 },
    });
    expect(getModelById("gpt-4o-mini")).toMatchObject({
      maxOutputTokens: 16_384,
      capabilities: { contextWindow: 128_000 },
    });
    for (const model of listModels("google")) {
      expect(model.capabilities.contextWindow).toBe(1_048_576);
      expect(model.maxOutputTokens).toBe(65_536);
    }
  });

  it("marks legacy GPT-4o aliases deprecated without making them defaults", () => {
    for (const id of ["gpt-4o", "gpt-4o-mini"]) {
      expect(getModelById(id)?.lifecycle).toMatchObject({
        status: "deprecated",
        deprecatedOn: "2026-10-14",
        shutdownOn: "2027-01-14",
      });
      expect(Object.values(DEFAULT_MODELS)).not.toContain(id);
    }
  });

  it.each(["gpt-4o", "gpt-4o-mini"])(
    "stops selecting %s exactly at the documented shutdown",
    (id) => {
      const model = VERIFIED_MODELS.find((entry) => entry.id === id)!;
      const shutdown = Date.parse("2027-01-14T00:00:00Z");
      expect(isModelSelectable(model, shutdown - 1)).toBe(true);
      expect(isModelSelectable(model, shutdown)).toBe(false);
      expect(isModelSelectable(model, shutdown + 1)).toBe(false);
      expect(
        isModelSelectable(
          { ...model, verification: { ...model.verification, status: "unverified" } },
          shutdown - 1,
        ),
      ).toBe(false);
    },
  );

  it("exposes the documented reasoning subset on SDK-supported models", () => {
    for (const id of ["gpt-6.1-terra", "gpt-6-luna", "gemini-3.5-flash-lite"]) {
      expect(getModelById(id)?.reasoningEfforts).toEqual(["low", "medium", "high"]);
      expect(() => assertModelCapability(id, "reasoningControl")).not.toThrow();
    }
    expect(getModelById("gpt-4o-mini")?.reasoningEfforts).toEqual([]);
    expect(() => assertModelCapability("gpt-4o-mini", "reasoningControl")).toThrow(
      UnsupportedCapabilityError,
    );
  });

  it("rejects unsupported file generation/input capabilities explicitly", () => {
    expect(() => assertModelCapability("gpt-6-luna", "fileInput")).toThrow(
      UnsupportedCapabilityError,
    );
    expect(() => assertModelCapability("gemini-4-hydrogen", "imageGeneration")).toThrow(
      UnsupportedCapabilityError,
    );
    expect(getCapabilitiesForModel("gpt-6.1-sol").toolCalling).toBe(true);
  });
});
