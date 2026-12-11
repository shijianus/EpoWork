import { describe, expect, it } from "vitest";
import { inspectUsage } from "./usage.js";

describe("provider usage evidence", () => {
  it("keeps explicit zero distinct from missing counters and optional reasoning", () => {
    expect(inspectUsage({ inputTokens: 0, outputTokens: 0 })).toEqual({
      state: "KNOWN",
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(inspectUsage({ inputTokens: 0 })).toEqual({ state: "PARTIAL", inputTokens: 0 });
    expect(inspectUsage({})).toEqual({ state: "UNKNOWN" });
    expect(inspectUsage({ inputTokens: 12, outputTokens: 5 }, false)).toEqual({
      state: "PARTIAL",
      inputTokens: 12,
      outputTokens: 5,
    });
  });
  it.each(["PARTIAL", "UNKNOWN", "INVALID"])("never upgrades explicit %s evidence", (state) => {
    expect(inspectUsage({ state, inputTokens: 12, outputTokens: 5 })).toEqual({
      state,
      inputTokens: 12,
      outputTokens: 5,
    });
  });
  it.each([-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid counts without erasing the other verified side: %s",
    (inputTokens) => {
      expect(inspectUsage({ inputTokens, outputTokens: 7 })).toEqual({
        state: "INVALID",
        outputTokens: 7,
      });
    },
  );
  it("rejects contradictory totals, unsafe sums and reasoning greater than output", () => {
    expect(inspectUsage({ inputTokens: 12, outputTokens: 5, totalTokens: 18 }).state).toBe(
      "INVALID",
    );
    expect(inspectUsage({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }).state).toBe(
      "INVALID",
    );
    expect(inspectUsage({ inputTokens: 12, outputTokens: 5, reasoningTokens: 6 })).toEqual({
      state: "INVALID",
      inputTokens: 12,
      outputTokens: 5,
    });
    expect(
      inspectUsage({ inputTokens: 12, outputTokens: 5, reasoningTokens: 3, totalTokens: 17 }),
    ).toEqual({ state: "KNOWN", inputTokens: 12, outputTokens: 5, reasoningTokens: 3 });
  });
});
