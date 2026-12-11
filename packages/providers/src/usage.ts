export type UsageState = "KNOWN" | "PARTIAL" | "UNKNOWN" | "INVALID" | "NOT_DISPATCHED";

export interface UsageCounts {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

/** Counts are verified lower bounds unless state is KNOWN. Reasoning is included in output. */
export interface ProviderUsage extends UsageCounts {
  state: UsageState;
}

export function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isUsageRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sumUsage(values: readonly ProviderUsage[]): ProviderUsage {
  if (!values.length) return { state: "NOT_DISPATCHED" };
  const totals: UsageCounts = {};
  for (const value of values) {
    for (const key of ["inputTokens", "outputTokens", "reasoningTokens"] as const) {
      const count = value[key];
      if (count !== undefined) totals[key] = (totals[key] ?? 0) + count;
    }
  }
  const result = inspectUsage(
    totals,
    values.every((value) => value.state === "KNOWN"),
  );
  if (values.some((value) => value.state === "INVALID")) result.state = "INVALID";
  return result;
}

export function inspectUsage(value: unknown, complete = true): ProviderUsage {
  if (!isUsageRecord(value)) return { state: "UNKNOWN" };
  const input = value.inputTokens;
  const output = value.outputTokens;
  const reasoning = value.reasoningTokens;
  const total = value.totalTokens;
  const result: ProviderUsage = { state: "UNKNOWN" };
  if (isTokenCount(input)) result.inputTokens = input;
  if (isTokenCount(output)) result.outputTokens = output;
  if (isTokenCount(reasoning) && (!isTokenCount(output) || reasoning <= output))
    result.reasoningTokens = reasoning;
  if (
    [input, output, reasoning, total].some(
      (count) => count !== undefined && !isTokenCount(count),
    ) ||
    (isTokenCount(input) && isTokenCount(output) && !isTokenCount(input + output)) ||
    (isTokenCount(reasoning) && isTokenCount(output) && reasoning > output) ||
    (isTokenCount(total) && isTokenCount(input) && isTokenCount(output) && total !== input + output)
  ) {
    result.state = "INVALID";
    return result;
  }
  const stateAllowsComplete = value.state === undefined || value.state === "KNOWN";
  result.state =
    value.state === "INVALID"
      ? "INVALID"
      : value.state === "UNKNOWN"
        ? "UNKNOWN"
        : complete && stateAllowsComplete && isTokenCount(input) && isTokenCount(output)
          ? "KNOWN"
          : result.inputTokens !== undefined || result.outputTokens !== undefined
            ? "PARTIAL"
            : "UNKNOWN";
  return result;
}
