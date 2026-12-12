import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ProviderId } from "@ai-workspace/contracts";
import {
  inspectUsage,
  parseAcceptanceAuthorization,
  sumUsage,
  type AcceptanceAuthorization,
  type NativeResponseId,
  type ProviderDispatch,
  type UsageState,
} from "@ai-workspace/providers";
import { z } from "zod";

export const DesktopScopesSchema = z
  .array(z.enum(["CHAT", "WORK", "PROJECTS_BUILD", "WORK_RUN_COMMAND"]))
  .min(1)
  .max(4)
  .refine(
    (scopes) =>
      new Set(scopes).size === scopes.length &&
      (!scopes.includes("WORK_RUN_COMMAND") || scopes.includes("WORK")),
    "Select distinct scopes. Agent commands require Work authorization.",
  );
export type DesktopScope = z.infer<typeof DesktopScopesSchema>[number];
export interface AcceptanceUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  usageKnown: boolean;
  usageState?: UsageState;
  dispatches?: ProviderDispatch[];
  toolRounds?: number;
  nativeResponseIds?: NativeResponseId[];
}
interface Receipt extends AcceptanceUsage {
  operationId: string;
  operation: "chat" | "agent";
  operationMode?: "send" | "edit" | "regenerate";
  messageId?: string;
  startedAt: string;
  endedAt?: string;
  outcome?: string;
}
interface Entry {
  authorization: AcceptanceAuthorization;
  scopes?: DesktopScope[];
  receipts: Receipt[];
  blocked: boolean;
}
interface Operation {
  providerId: ProviderId;
  modelId: string;
  projectId?: string;
  conversationId?: string;
  dedicated?: boolean;
  trusted?: boolean;
  operation: Receipt["operation"];
  operationId: string;
  operationMode?: Receipt["operationMode"];
  messageId?: string;
}
const usageStateSchema = z.enum(["KNOWN", "PARTIAL", "UNKNOWN", "INVALID", "NOT_DISPATCHED"]);
const dispatchSchema = z
  .object({
    dispatchId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
    providerId: z.enum(["openai", "anthropic", "google"]),
    usage: z
      .object({
        state: usageStateSchema,
        inputTokens: z.number().int().nonnegative().safe().optional(),
        outputTokens: z.number().int().nonnegative().safe().optional(),
        reasoningTokens: z.number().int().nonnegative().safe().optional(),
      })
      .strict(),
  })
  .strict();
const dispatchesSchema = z.array(dispatchSchema).max(200);
const responseIdsSchema = z
  .array(
    z
      .object({
        providerId: z.enum(["openai", "anthropic", "google"]),
        kind: z.enum(["request", "response"]),
        id: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
        dispatchId: z.string().min(1).max(200).optional(),
      })
      .strict(),
  )
  .max(200);
const receiptMetadataSchema = z.object({
  operationId: z.string().min(1).max(200),
  operation: z.enum(["chat", "agent"]),
  operationMode: z.enum(["send", "edit", "regenerate"]).optional(),
  messageId: z.string().min(1).max(200).optional(),
  startedAt: z.string().datetime({ offset: true }),
  endedAt: z.string().datetime({ offset: true }).optional(),
  outcome: z.string().min(1).max(1000).optional(),
});
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** An interrupted reservation remains unknown until archived under a separately approved scope. */
export class DesktopAcceptanceStore {
  private readonly entries: Partial<Record<ProviderId, Entry>> = {};
  private readonly archived: Entry[] = [];
  private readonly active = new Set<ProviderId>();
  constructor(private readonly file: string) {
    const prefix = `${path.basename(file)}.`;
    for (const name of fs.readdirSync(path.dirname(file))) {
      if (
        !name.startsWith(prefix) ||
        !/^[A-Za-z0-9_-]{1,120}\.json$/.test(name.slice(prefix.length))
      )
        continue;
      const entry = JSON.parse(
        fs.readFileSync(path.join(path.dirname(file), name), "utf8"),
      ) as Entry;
      this.validateEntry(entry);
      if (name !== `${prefix}${entry.authorization.id}.json`)
        throw new Error("Invalid archived acceptance authorization.");
      this.archived.push(entry);
    }
    if (!fs.existsSync(file)) return;
    const stored = z
      .object({
        openai: z.unknown().optional(),
        anthropic: z.unknown().optional(),
        google: z.unknown().optional(),
      })
      .strict()
      .parse(JSON.parse(fs.readFileSync(file, "utf8")));
    for (const providerId of ["openai", "anthropic", "google"] as const) {
      const entry = stored[providerId] as Entry | undefined;
      if (entry === undefined) continue;
      this.validateEntry(entry);
      if (entry.authorization.providerId !== providerId)
        throw new Error("Invalid live acceptance provider.");
      this.entries[providerId] = entry;
    }
  }
  private validateEntry(entry: Entry): void {
    parseAcceptanceAuthorization(entry.authorization, Date.parse(entry.authorization.approvedAt));
    if (entry.scopes !== undefined) DesktopScopesSchema.parse(entry.scopes);
    if (typeof entry.blocked !== "boolean" || !Array.isArray(entry.receipts))
      throw new Error("Invalid live acceptance ledger. Preserve it for review.");
    const operations = new Set<string>();
    for (const receipt of entry.receipts) {
      this.validateUsage(receipt);
      receiptMetadataSchema.parse(receipt);
      if (
        operations.has(receipt.operationId) ||
        (receipt.endedAt !== undefined) !== (receipt.outcome !== undefined) ||
        (receipt.endedAt !== undefined &&
          Date.parse(receipt.endedAt) < Date.parse(receipt.startedAt)) ||
        (receipt.operation === "agent" &&
          receipt.requests > 0 &&
          receipt.toolRounds === undefined) ||
        receipt.nativeResponseIds?.some((id) => id.providerId !== entry.authorization.providerId)
      )
        throw new Error("Invalid live acceptance receipt. Preserve it for review.");
      if (
        receipt.dispatches?.some(
          (dispatch) => dispatch.providerId !== entry.authorization.providerId,
        )
      )
        throw new Error("Invalid live acceptance dispatch provider.");
      operations.add(receipt.operationId);
    }
  }
  private save(providerId: ProviderId, entry: Entry): void {
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(
        temporary,
        JSON.stringify({ ...this.entries, [providerId]: entry }, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      fs.renameSync(temporary, this.file);
      this.entries[providerId] = entry;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  private validateUsage(usage: AcceptanceUsage): void {
    for (const value of [
      usage.requests,
      usage.inputTokens,
      usage.outputTokens,
      usage.toolRounds ?? 0,
    ])
      if (!Number.isSafeInteger(value) || value < 0)
        throw new Error("Invalid acceptance usage; further requests are blocked.");
    if (
      !Number.isSafeInteger(usage.inputTokens + usage.outputTokens) ||
      (usage.toolRounds ?? 0) > usage.requests ||
      (usage.requests === 0 && (usage.inputTokens > 0 || usage.outputTokens > 0))
    )
      throw new Error("Invalid acceptance usage; further requests are blocked.");
    if (typeof usage.usageKnown !== "boolean") throw new Error("Missing acceptance usage state.");
    if (usage.usageState !== undefined) {
      usageStateSchema.parse(usage.usageState);
      if (
        usage.usageKnown !== ["KNOWN", "NOT_DISPATCHED"].includes(usage.usageState) ||
        (usage.usageState === "NOT_DISPATCHED" && usage.requests !== 0)
      )
        throw new Error("Invalid acceptance usage state; further requests are blocked.");
    }
    if (usage.dispatches !== undefined) {
      dispatchesSchema.parse(usage.dispatches);
      const ids = new Set<string>();
      for (const dispatch of usage.dispatches) {
        if (
          ids.has(dispatch.dispatchId) ||
          dispatch.usage.state === "NOT_DISPATCHED" ||
          inspectUsage(dispatch.usage, dispatch.usage.state === "KNOWN").state !==
            dispatch.usage.state
        )
          throw new Error("Invalid acceptance dispatch usage; further requests are blocked.");
        ids.add(dispatch.dispatchId);
      }
      const total = sumUsage(usage.dispatches.map((dispatch) => dispatch.usage));
      if (
        usage.requests !== usage.dispatches.length ||
        usage.usageState !== total.state ||
        usage.inputTokens !== (total.inputTokens ?? 0) ||
        usage.outputTokens !== (total.outputTokens ?? 0)
      )
        throw new Error("Invalid acceptance dispatch settlement; further requests are blocked.");
      if (
        usage.nativeResponseIds?.some(
          (identity) => !identity.dispatchId || !ids.has(identity.dispatchId),
        )
      )
        throw new Error("Native response evidence has no matching provider dispatch.");
    }
    if (usage.nativeResponseIds !== undefined) responseIdsSchema.parse(usage.nativeResponseIds);
  }
  private totals(entry: Entry, now: number) {
    return entry.receipts.reduce(
      (sum, item) => ({
        requests: sum.requests + item.requests,
        inputTokens: sum.inputTokens + item.inputTokens,
        outputTokens: sum.outputTokens + item.outputTokens,
        toolRounds: sum.toolRounds + (item.toolRounds ?? 0),
        elapsedMs:
          sum.elapsedMs +
          Math.max(0, (item.endedAt ? Date.parse(item.endedAt) : now) - Date.parse(item.startedAt)),
        usageKnown: sum.usageKnown && item.usageKnown && !!item.endedAt,
      }),
      {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        toolRounds: 0,
        elapsedMs: 0,
        usageKnown: true,
      },
    );
  }
  list() {
    const now = Date.now();
    return Object.values(this.entries).map((entry) => {
      const used = this.totals(entry, now);
      const pending = this.active.has(entry.authorization.providerId);
      return copy({
        authorization: entry.authorization,
        scopes: entry.scopes ?? [],
        ...used,
        pending,
        blocked:
          entry.blocked ||
          !entry.scopes ||
          (!pending && !used.usageKnown) ||
          entry.receipts.some((item) => now < Date.parse(item.endedAt ?? item.startedAt)) ||
          Date.now() >= Date.parse(entry.authorization.expiresAt) ||
          used.elapsedMs >= entry.authorization.maxDurationMs ||
          used.requests >= entry.authorization.maxRequests ||
          used.toolRounds > entry.authorization.maxAgentToolRounds ||
          used.inputTokens >= entry.authorization.maxInputTokens ||
          used.inputTokens + used.outputTokens >= entry.authorization.maxTotalTokens,
        receipts: entry.receipts,
      });
    });
  }
  authorize(raw: AcceptanceAuthorization, selected: DesktopScope[]): void {
    const authorization = parseAcceptanceAuthorization(raw);
    const scopes = DesktopScopesSchema.parse(selected);
    if (this.active.has(authorization.providerId))
      throw new Error("A live acceptance operation is pending. Wait for it to finish.");
    if (
      [...Object.values(this.entries), ...this.archived].some(
        ({ authorization: prior }) =>
          prior.id === authorization.id ||
          prior.projectId === authorization.projectId ||
          prior.conversationId === authorization.conversationId,
      )
    )
      throw new Error(
        "A new authorization requires a separate acceptance project and conversation.",
      );
    const previous = this.entries[authorization.providerId];
    if (previous) {
      const archive = `${this.file}.${previous.authorization.id}.json`;
      const content = JSON.stringify(previous, null, 2) + "\n";
      if (fs.existsSync(archive)) {
        if (fs.readFileSync(archive, "utf8") !== content)
          throw new Error("The existing archived acceptance evidence differs. Review it first.");
      } else fs.writeFileSync(archive, content, { flag: "wx", mode: 0o600 });
    }
    this.save(authorization.providerId, { authorization, scopes, receipts: [], blocked: false });
    if (previous) this.archived.push(previous);
  }
  private isArchived(projectId?: string, conversationId?: string): boolean {
    return this.archived.some(
      ({ authorization }) =>
        authorization.projectId === projectId || authorization.conversationId === conversationId,
    );
  }
  projectBuild(projectId: string, dedicated: boolean): boolean {
    const entry = Object.values(this.entries).find(
      ({ authorization }) => authorization.projectId === projectId,
    );
    if (!entry && !dedicated && !this.isArchived(projectId)) return false;
    if (!entry?.scopes?.includes("PROJECTS_BUILD"))
      throw new Error("This acceptance project requires PROJECTS_BUILD authorization.");
    parseAcceptanceAuthorization(entry.authorization);
    return true;
  }
  handoffConversation(runId: string): string | undefined {
    return [...Object.values(this.entries), ...this.archived].find((entry) =>
      entry.receipts.some(
        (receipt) => receipt.operation === "agent" && receipt.operationId === runId,
      ),
    )?.authorization.conversationId;
  }
  check(input: Operation): AcceptanceAuthorization | undefined {
    const entry = this.entries[input.providerId];
    const owner = Object.values(this.entries).find(
      ({ authorization }) =>
        authorization.projectId === input.projectId ||
        authorization.conversationId === input.conversationId,
    );
    if (this.isArchived(input.projectId, input.conversationId) || (owner && owner !== entry))
      throw new Error(
        "Live acceptance is restricted to its approved provider, model, project and conversation.",
      );
    if (!entry) {
      if (input.dedicated)
        throw new Error("This acceptance scope requires explicit authorization in Settings.");
      return;
    }
    if (this.active.has(input.providerId))
      throw new Error("Only one acceptance operation per provider may run at a time.");
    const grant = entry.authorization;
    if (
      grant.modelId !== input.modelId ||
      (input.conversationId !== undefined && grant.conversationId !== input.conversationId) ||
      (input.projectId !== undefined && grant.projectId !== input.projectId) ||
      (input.operation === "chat" && grant.conversationId !== input.conversationId) ||
      (input.operation === "agent" && grant.projectId !== input.projectId)
    )
      throw new Error(
        "Live acceptance is restricted to its approved model, project and conversation.",
      );
    const scope = input.operation === "chat" ? "CHAT" : "WORK";
    if (
      !entry.scopes?.includes(scope) ||
      (input.trusted && !entry.scopes.includes("WORK_RUN_COMMAND"))
    )
      throw new Error(
        `This operation requires ${input.trusted ? "WORK and WORK_RUN_COMMAND" : scope} authorization.`,
      );
    const state = this.list().find((item) => item.authorization.providerId === input.providerId)!;
    if (state.blocked || !state.usageKnown)
      throw new Error("BUDGET_EXHAUSTED: live acceptance requires usage and authorization review.");
    parseAcceptanceAuthorization(grant);
    return copy({
      ...grant,
      maxRequests: grant.maxRequests - state.requests,
      maxInputTokens: grant.maxInputTokens - state.inputTokens,
      maxAgentToolRounds: Math.max(0, grant.maxAgentToolRounds - state.toolRounds),
      maxTotalTokens: grant.maxTotalTokens - state.inputTokens - state.outputTokens,
      maxDurationMs: Math.min(
        grant.maxDurationMs - state.elapsedMs,
        Date.parse(grant.expiresAt) - Date.now(),
      ),
    });
  }
  begin(input: Operation): AcceptanceAuthorization | undefined {
    const remaining = this.check(input);
    if (!remaining) return;
    const entry = this.entries[input.providerId]!;
    if (
      !input.operationId ||
      entry.receipts.some((receipt) => receipt.operationId === input.operationId)
    )
      throw new Error("Duplicate or invalid acceptance operation.");
    const receipt: Receipt = {
      operationId: input.operationId,
      operation: input.operation,
      startedAt: new Date().toISOString(),
      ...(input.operationMode ? { operationMode: input.operationMode } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      requests: input.operation === "chat" ? 1 : 0,
      inputTokens: 0,
      outputTokens: 0,
      toolRounds: 0,
      usageKnown: false,
    };
    receiptMetadataSchema.parse(receipt);
    this.save(input.providerId, { ...entry, receipts: [...entry.receipts, receipt] });
    this.active.add(input.providerId);
    return remaining;
  }
  /** Persist before transport; a crash leaves this exact dispatch unresolved and blocks the grant. */
  dispatch(providerId: ProviderId, operationId: string, dispatch: ProviderDispatch): void {
    const entry = this.entries[providerId];
    const receipt = entry?.receipts.find((item) => item.operationId === operationId);
    if (
      !entry ||
      !receipt ||
      receipt.endedAt ||
      !this.active.has(providerId) ||
      dispatch.providerId !== providerId ||
      dispatch.usage.state !== "UNKNOWN" ||
      dispatch.usage.inputTokens !== undefined ||
      dispatch.usage.outputTokens !== undefined ||
      dispatch.usage.reasoningTokens !== undefined ||
      receipt.dispatches?.some((prior) => prior.usage.state !== "KNOWN") ||
      !/^[A-Za-z0-9_-]{1,200}$/.test(dispatch.dispatchId) ||
      entry.receipts.some((item) =>
        item.dispatches?.some((prior) => prior.dispatchId === dispatch.dispatchId),
      )
    )
      throw new Error("Invalid or duplicate provider dispatch; request refused.");
    dispatchSchema.parse(dispatch);
    const dispatches = [...(receipt.dispatches ?? []), copy(dispatch)];
    const total = sumUsage(dispatches.map((item) => item.usage));
    const next: Receipt = {
      ...receipt,
      requests: dispatches.length,
      dispatches,
      inputTokens: total.inputTokens ?? 0,
      outputTokens: total.outputTokens ?? 0,
      usageKnown: total.state === "KNOWN",
      usageState: total.state,
    };
    if (
      this.totals(
        { ...entry, receipts: entry.receipts.map((item) => (item === receipt ? next : item)) },
        Date.now(),
      ).requests > entry.authorization.maxRequests
    )
      throw new Error("Acceptance provider request limit exceeded before dispatch.");
    this.save(providerId, {
      ...entry,
      receipts: entry.receipts.map((item) => (item === receipt ? next : item)),
    });
  }
  /** Persist settled dispatch lower bounds before allowing another request in this operation. */
  progress(providerId: ProviderId, operationId: string, usage: AcceptanceUsage): void {
    const entry = this.entries[providerId];
    const receipt = entry?.receipts.find((item) => item.operationId === operationId);
    if (!entry || !receipt || receipt.endedAt || !this.active.has(providerId))
      throw new Error("Acceptance receipt is missing or already closed.");
    this.validateSettlement(providerId, receipt, usage);
    const next: Receipt = { ...receipt, ...copy(usage) };
    this.save(providerId, {
      ...entry,
      receipts: entry.receipts.map((item) => (item === receipt ? next : item)),
    });
  }
  private validateSettlement(
    providerId: ProviderId,
    receipt: Receipt,
    usage: AcceptanceUsage,
  ): void {
    this.validateUsage(usage);
    if (
      usage.dispatches?.some((dispatch) => dispatch.providerId !== providerId) ||
      usage.nativeResponseIds?.some((identity) => identity.providerId !== providerId)
    )
      throw new Error("Invalid acceptance settlement provider.");
    if (receipt.dispatches !== undefined) {
      if (!usage.dispatches || usage.dispatches.length !== receipt.dispatches.length)
        throw new Error("Invalid acceptance settlement; persisted dispatches must be preserved.");
      for (const [index, prior] of receipt.dispatches.entries()) {
        const next = usage.dispatches[index];
        if (
          !next ||
          next.dispatchId !== prior.dispatchId ||
          next.providerId !== prior.providerId ||
          (prior.usage.state === "KNOWN" && next.usage.state !== "KNOWN") ||
          (prior.usage.state === "INVALID" && next.usage.state !== "INVALID") ||
          ["inputTokens", "outputTokens", "reasoningTokens"].some((key) => {
            const field = key as "inputTokens" | "outputTokens" | "reasoningTokens";
            return (
              prior.usage[field] !== undefined && (next.usage[field] ?? -1) < prior.usage[field]!
            );
          })
        )
          throw new Error("Invalid acceptance settlement; provider usage cannot be refunded.");
      }
    }
  }
  finish(
    providerId: ProviderId,
    operationId: string,
    usage: AcceptanceUsage,
    outcome: string,
    budgetBlocked = false,
  ): void {
    const entry = this.entries[providerId];
    const receipt = entry?.receipts.find((item) => item.operationId === operationId);
    if (!entry || !receipt || receipt.endedAt || !this.active.has(providerId))
      throw new Error("Acceptance receipt is missing or already closed.");
    this.validateSettlement(providerId, receipt, usage);
    if (
      (usage.requests < receipt.requests &&
        !(outcome === "REFUSED_BEFORE_REQUEST" && usage.usageKnown && usage.requests === 0)) ||
      (receipt.operation === "agent" && usage.requests > 0 && usage.toolRounds === undefined) ||
      usage.nativeResponseIds?.some((id) => id.providerId !== providerId)
    )
      throw new Error("Invalid acceptance settlement; the pending reservation is preserved.");
    const ended: Receipt = {
      ...receipt,
      requests: usage.requests,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      usageKnown: usage.usageKnown,
      usageState:
        usage.usageState ??
        (usage.usageKnown ? (usage.requests ? "KNOWN" : "NOT_DISPATCHED") : "UNKNOWN"),
      ...(usage.dispatches ? { dispatches: copy(usage.dispatches) } : {}),
      toolRounds: usage.toolRounds ?? 0,
      endedAt: new Date().toISOString(),
      outcome,
      ...(usage.nativeResponseIds?.length
        ? { nativeResponseIds: copy(usage.nativeResponseIds) }
        : {}),
    };
    receiptMetadataSchema.parse(ended);
    if (Date.parse(ended.endedAt!) < Date.parse(ended.startedAt))
      throw new Error("Acceptance clock moved backwards; the pending reservation is preserved.");
    const next = {
      ...entry,
      receipts: entry.receipts.map((item) => (item === receipt ? ended : item)),
    };
    const used = this.totals(next, Date.now());
    const grant = entry.authorization;
    next.blocked =
      entry.blocked ||
      !usage.usageKnown ||
      (budgetBlocked && usage.requests > 0) ||
      used.requests > grant.maxRequests ||
      used.inputTokens > grant.maxInputTokens ||
      used.inputTokens + used.outputTokens > grant.maxTotalTokens ||
      used.toolRounds > grant.maxAgentToolRounds ||
      usage.outputTokens > usage.requests * grant.maxOutputTokens ||
      used.elapsedMs >= grant.maxDurationMs;
    this.save(providerId, next);
    this.active.delete(providerId);
  }
}
