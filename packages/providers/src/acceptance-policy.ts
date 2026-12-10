import { ProviderIdSchema } from "@ai-workspace/contracts";
import { z } from "zod";
import { inspectUsage, isTokenCount, type UsageState } from "./usage.js";

const boundedInteger = (maximum: number) => z.number().int().min(1).max(maximum);
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);
const nonempty = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((value) => value.trim().length > 0 && !value.includes("\0"));
const limitShape = {
  expiresAt: z.string().datetime({ offset: true }),
  maxRequests: boundedInteger(100),
  /** Cumulative input tokens, including cached input reported by the provider. */
  maxInputTokens: boundedInteger(1_000_000),
  /** Per-request output ceiling; reasoning is already included in output tokens. */
  maxOutputTokens: boundedInteger(65_536),
  maxTotalTokens: boundedInteger(1_000_000),
  maxAgentToolRounds: z.number().int().min(0).max(25),
  maxDurationMs: boundedInteger(900_000),
  retryPolicy: z.literal("NO_AUTOMATIC_RETRIES"),
};

/** Token limits do not impose a dollar cap on the provider's billing account. */
export const AcceptanceAuthorizationSchema = z
  .object({
    version: z.literal(1),
    id: identifier,
    providerId: ProviderIdSchema,
    modelId: nonempty(200),
    projectId: identifier,
    conversationId: identifier,
    approvedBy: nonempty(200),
    approvedAt: z.string().datetime({ offset: true }),
    ...limitShape,
    cost: z
      .object({
        currency: z.literal("USD"),
        approvedAmount: z.number().finite().positive(),
        limitation: z.literal("USER_MANAGED_PROVIDER_BILLING_NOT_A_HARD_CAP"),
        acknowledged: z.literal(true),
      })
      .strict(),
  })
  .strict();

export type AcceptanceAuthorization = z.infer<typeof AcceptanceAuthorizationSchema>;
/** Main supplies a fresh, exclusive remaining grant after checking the full authorization scope. */
export const AcceptanceLimitsSchema = z.object(limitShape).strict();
export type AcceptanceLimits = z.infer<typeof AcceptanceLimitsSchema>;

function validNow(now: number): void {
  if (!Number.isFinite(now)) throw new Error("Invalid acceptance clock");
}
export function parseAcceptanceLimits(value: unknown, now = Date.now()): AcceptanceLimits {
  validNow(now);
  const limits = AcceptanceLimitsSchema.parse(value);
  if (Date.parse(limits.expiresAt) <= now) throw new Error("Acceptance authorization expired");
  // Per-request/input ceilings may exceed the remaining total. reserve() clamps them.
  return limits;
}
export function parseAcceptanceAuthorization(
  value: unknown,
  now = Date.now(),
): AcceptanceAuthorization {
  validNow(now);
  const authorization = AcceptanceAuthorizationSchema.parse(value);
  const approvedAt = Date.parse(authorization.approvedAt);
  const expiresAt = Date.parse(authorization.expiresAt);
  if (approvedAt >= expiresAt) throw new Error("Acceptance expiry must follow approval");
  if (approvedAt > now) throw new Error("Acceptance approval is in the future");
  if (expiresAt <= now) throw new Error("Acceptance authorization expired");
  return authorization;
}

export interface AcceptanceBudgetSnapshot {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  usageKnown: boolean;
  usageState?: UsageState;
  blocked: boolean;
  /** Included so restoring a snapshot cannot reset tool or wall-clock consumption. */
  toolRounds: number;
  startedAt: number;
}
export interface AcceptanceUsage {
  state?: UsageState;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  reasoningTokens?: number;
}
const snapshotSchema = z
  .object({
    requests: z.number().int().nonnegative().safe(),
    inputTokens: z.number().int().nonnegative().safe(),
    outputTokens: z.number().int().nonnegative().safe(),
    usageKnown: z.boolean(),
    usageState: z.enum(["KNOWN", "PARTIAL", "UNKNOWN", "INVALID", "NOT_DISPATCHED"]).optional(),
    blocked: z.boolean(),
    toolRounds: z.number().int().nonnegative(),
    startedAt: z.number().finite(),
  })
  .strict();
const tokenCount = isTokenCount;

/** In-memory accounting only. A request reservation is never refunded after error or cancellation. */
export class AcceptanceBudget {
  private readonly limits: AcceptanceLimits;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly deadline: number;
  private requests = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private toolRounds = 0;
  private usageKnown = true;
  private usageState: UsageState = "NOT_DISPATCHED";
  private blocked = false;
  private pending?: { inputUpperBound: number; maxOutputTokens: number };
  private toolRoundAvailable = false;

  constructor(
    authorization: AcceptanceAuthorization | AcceptanceLimits,
    options: { snapshot?: AcceptanceBudgetSnapshot; now?: () => number } = {},
  ) {
    this.now = options.now ?? Date.now;
    const now = this.now();
    const parsed =
      "version" in authorization
        ? parseAcceptanceAuthorization(authorization, now)
        : parseAcceptanceLimits(authorization, now);
    this.limits = AcceptanceLimitsSchema.parse({
      expiresAt: parsed.expiresAt,
      maxRequests: parsed.maxRequests,
      maxInputTokens: parsed.maxInputTokens,
      maxOutputTokens: parsed.maxOutputTokens,
      maxTotalTokens: parsed.maxTotalTokens,
      maxAgentToolRounds: parsed.maxAgentToolRounds,
      maxDurationMs: parsed.maxDurationMs,
      retryPolicy: parsed.retryPolicy,
    });
    const snapshot = options.snapshot ? snapshotSchema.parse(options.snapshot) : undefined;
    if (
      snapshot &&
      (snapshot.startedAt > now ||
        snapshot.toolRounds > snapshot.requests ||
        (snapshot.requests === 0 &&
          (snapshot.inputTokens > 0 || snapshot.outputTokens > 0 || !snapshot.usageKnown)))
    )
      throw new Error("Invalid acceptance budget snapshot");
    this.startedAt = snapshot?.startedAt ?? now;
    this.deadline = Math.min(
      Date.parse(this.limits.expiresAt),
      this.startedAt + this.limits.maxDurationMs,
    );
    if (snapshot) {
      this.requests = snapshot.requests;
      this.inputTokens = snapshot.inputTokens;
      this.outputTokens = snapshot.outputTokens;
      this.toolRounds = snapshot.toolRounds;
      this.usageKnown = snapshot.usageKnown;
      this.usageState =
        snapshot.usageState ??
        (snapshot.usageKnown ? (snapshot.requests ? "KNOWN" : "NOT_DISPATCHED") : "UNKNOWN");
      if (snapshot.usageKnown !== ["KNOWN", "NOT_DISPATCHED"].includes(this.usageState))
        throw new Error("Invalid acceptance usage state");
      this.blocked = snapshot.blocked || !snapshot.usageKnown;
      if (
        this.requests > this.limits.maxRequests ||
        this.inputTokens > this.limits.maxInputTokens ||
        this.inputTokens + this.outputTokens > this.limits.maxTotalTokens ||
        this.toolRounds > this.limits.maxAgentToolRounds
      )
        this.blocked = true;
    }
  }

  private fail(message: string): never {
    this.blocked = true;
    throw new Error(message);
  }
  assertActive(options: { allowPendingUsage?: boolean } = {}): void {
    const now = this.now();
    if (!Number.isFinite(now) || now < this.startedAt || now >= this.deadline)
      this.fail("Acceptance time limit or expiry reached");
    if (this.blocked) throw new Error("Acceptance budget is blocked");
    if (!this.usageKnown && !(options.allowPendingUsage && this.pending))
      this.fail("Acceptance provider usage is unknown");
  }
  /** Call once before executing the first tool in each provider request that asks for tools. */
  assertToolRound(): void {
    this.assertActive({ allowPendingUsage: true });
    if (this.toolRounds >= this.limits.maxAgentToolRounds)
      this.fail("Acceptance agent tool-round limit exceeded");
    if (!this.toolRoundAvailable) this.fail("Acceptance tool round has no new provider request");
    this.toolRoundAvailable = false;
    this.toolRounds += 1;
  }
  reserve(
    inputUpperBound: number,
    options: { maxOutputTokens?: number } = {},
  ): { maxOutputTokens: number } {
    this.assertActive();
    if (!tokenCount(inputUpperBound)) this.fail("Invalid acceptance input upper bound");
    if (
      options.maxOutputTokens !== undefined &&
      (!tokenCount(options.maxOutputTokens) || options.maxOutputTokens < 1)
    )
      this.fail("Invalid acceptance per-request output upper bound");
    if (this.requests >= this.limits.maxRequests)
      this.fail("Acceptance provider request limit exceeded");
    if (this.inputTokens + inputUpperBound > this.limits.maxInputTokens)
      this.fail("Acceptance input-token budget exceeded");
    const maxOutputTokens = Math.min(
      this.limits.maxOutputTokens,
      options.maxOutputTokens ?? this.limits.maxOutputTokens,
      this.limits.maxTotalTokens - this.inputTokens - this.outputTokens - inputUpperBound,
    );
    if (maxOutputTokens < 1) this.fail("Acceptance total-token budget exceeded");
    this.requests += 1;
    this.usageKnown = false;
    this.usageState = "UNKNOWN";
    this.pending = { inputUpperBound, maxOutputTokens };
    this.toolRoundAvailable = true;
    return { maxOutputTokens };
  }
  hasPendingUsage(): boolean {
    return this.pending !== undefined;
  }
  private settle(usage: AcceptanceUsage, complete: boolean): void {
    const pending = this.pending;
    if (!pending) this.fail("Acceptance usage has no pending provider request");
    this.pending = undefined;
    const measured = inspectUsage(usage, complete);
    if (usage.state === "INVALID") measured.state = "INVALID";
    const { inputTokens, outputTokens } = measured;
    if (inputTokens !== undefined) {
      if (!tokenCount(this.inputTokens + inputTokens)) this.fail("Invalid acceptance input total");
      this.inputTokens += inputTokens;
    }
    if (outputTokens !== undefined) {
      if (!tokenCount(this.outputTokens + outputTokens))
        this.fail("Invalid acceptance output total");
      this.outputTokens += outputTokens;
    }
    this.usageState = measured.state;
    this.usageKnown = measured.state === "KNOWN";
    if (!this.usageKnown) this.blocked = true;
    if (measured.state === "INVALID") {
      if (
        usage.reasoningTokens !== undefined &&
        (!tokenCount(usage.reasoningTokens) ||
          (outputTokens !== undefined && usage.reasoningTokens > outputTokens))
      )
        this.fail("Invalid acceptance reasoning-token detail");
      this.fail(
        complete
          ? "Acceptance provider usage is unknown or invalid"
          : "Acceptance provider partial usage is invalid",
      );
    }
    if (
      (inputTokens !== undefined && inputTokens > pending.inputUpperBound) ||
      (outputTokens !== undefined && outputTokens > pending.maxOutputTokens) ||
      this.inputTokens > this.limits.maxInputTokens ||
      !tokenCount(this.inputTokens + this.outputTokens) ||
      this.inputTokens + this.outputTokens > this.limits.maxTotalTokens
    )
      this.fail(
        complete
          ? "Acceptance provider usage exceeded the reserved token budget"
          : "Acceptance provider partial usage exceeded the reserved token budget",
      );
    if (complete && !this.usageKnown) this.fail("Acceptance provider usage is unknown or invalid");
    if (complete) this.assertActive();
  }
  recordUsage(usage: AcceptanceUsage): void {
    this.settle(usage, true);
  }
  /** Preserve validated lower bounds once; an incomplete response permanently blocks this grant. */
  recordIncompleteUsage(usage: AcceptanceUsage): void {
    this.settle(usage, false);
  }
  snapshot(): AcceptanceBudgetSnapshot {
    const now = this.now();
    return {
      requests: this.requests,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      usageKnown: this.usageKnown,
      usageState: this.usageState,
      blocked:
        this.blocked ||
        !this.usageKnown ||
        !Number.isFinite(now) ||
        now < this.startedAt ||
        now >= this.deadline ||
        this.requests >= this.limits.maxRequests ||
        this.inputTokens >= this.limits.maxInputTokens ||
        this.inputTokens + this.outputTokens >= this.limits.maxTotalTokens,
      toolRounds: this.toolRounds,
      startedAt: this.startedAt,
    };
  }
}
