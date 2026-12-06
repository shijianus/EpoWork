import { createId } from "@ai-workspace/shared";
import type { ApprovalBinding, ApprovalDecision, ApprovalRequest, ToolRiskLevel } from "./types.js";

export function canonicalToolArguments(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalToolArguments).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalToolArguments(v)}`)
    .join(",")}}`;
}
function snapshot<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function bindingKey(binding: ApprovalBinding): string {
  return canonicalToolArguments(binding);
}
interface PendingEntry {
  request: ApprovalRequest;
  promise: Promise<{ request: ApprovalRequest; decision: ApprovalDecision }>;
  settle: (decision?: ApprovalDecision, error?: Error) => void;
}
interface Grant {
  request: ApprovalRequest;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort: () => void;
}

/** Decisions are one-use capabilities, never reusable idempotency-key caches. */
export class ApprovalManager {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly grants = new Map<string, Grant>();
  private readonly usedCalls = new Map<string, Set<string>>();
  private readonly closedRuns = new Set<string>();

  requestApproval(
    input: {
      runId: string;
      projectId?: string;
      toolCallId?: string;
      toolName: string;
      riskLevel: ToolRiskLevel;
      summary: string;
      payload: Record<string, unknown>;
      idempotencyKey: string;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
    onCreated: (req: ApprovalRequest) => Promise<void> | void,
  ): Promise<{ request: ApprovalRequest; decision: ApprovalDecision }> {
    if (this.closedRuns.has(input.runId))
      return Promise.reject(new Error("Run has ended; approvals are invalid"));
    if (input.signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
    const binding: ApprovalBinding = {
      runId: input.runId,
      projectId: input.projectId ?? input.runId,
      toolCallId: input.toolCallId ?? input.idempotencyKey,
      toolName: input.toolName,
      payload: snapshot(input.payload),
    };
    const key = bindingKey(binding);
    for (const entry of this.pending.values()) {
      if (
        entry.request.runId === binding.runId &&
        entry.request.toolCallId === binding.toolCallId
      ) {
        if (bindingKey(this.binding(entry.request)) !== key)
          return Promise.reject(new Error("Approval binding mismatch"));
        return entry.promise;
      }
    }
    let used = this.usedCalls.get(input.runId);
    if (!used) {
      used = new Set();
      this.usedCalls.set(input.runId, used);
    }
    if (used.has(binding.toolCallId))
      return Promise.reject(new Error("Tool call approval cannot be replayed"));
    if (used.size >= 1000) return Promise.reject(new Error("Approval limit exceeded"));
    used.add(binding.toolCallId);
    const timeoutMs = Math.min(300_000, Math.max(1, input.timeoutMs ?? 120_000));
    const request: ApprovalRequest = {
      ...binding,
      id: createId("apr"),
      riskLevel: input.riskLevel,
      summary: input.summary,
      idempotencyKey: input.idempotencyKey,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + timeoutMs).toISOString(),
    };
    let resolve!: (value: { request: ApprovalRequest; decision: ApprovalDecision }) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<{ request: ApprovalRequest; decision: ApprovalDecision }>(
      (res, rej) => {
        resolve = res;
        reject = rej;
      },
    );
    const onAbort = () =>
      this.pending.get(request.id)?.settle(undefined, new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(
      () => this.pending.get(request.id)?.settle(undefined, new Error("Approval timed out")),
      timeoutMs,
    );
    const settle = (decision?: ApprovalDecision, error?: Error) => {
      this.pending.delete(request.id);
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      if (error) {
        reject(error);
        return;
      }
      if (decision === "approve_once") {
        const grantOnAbort = () => this.removeGrant(request.id);
        const grantTimer = setTimeout(
          () => this.removeGrant(request.id),
          Math.max(1, Date.parse(request.expiresAt) - Date.now()),
        );
        this.grants.set(request.id, {
          request,
          timer: grantTimer,
          signal: input.signal,
          onAbort: grantOnAbort,
        });
        input.signal?.addEventListener("abort", grantOnAbort, { once: true });
      }
      resolve({ request: snapshot(request), decision: decision ?? "reject" });
    };
    this.pending.set(request.id, { request, promise, settle });
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      Promise.resolve(onCreated(snapshot(request))).catch((error: unknown) =>
        this.pending
          .get(request.id)
          ?.settle(undefined, error instanceof Error ? error : new Error(String(error))),
      );
    } catch (error) {
      settle(undefined, error instanceof Error ? error : new Error(String(error)));
    }
    return promise;
  }

  resolve(
    approvalId: string,
    decision: ApprovalDecision,
    binding?: ApprovalBinding,
  ): ApprovalRequest | null {
    if (decision !== "approve_once" && decision !== "reject") return null;
    // An ID identifies a dialog, not the operation the user actually reviewed.
    // Rejections may remain ID-only, but a grant requires the complete exact binding.
    if (decision === "approve_once" && !binding) return null;
    const entry = this.pending.get(approvalId);
    if (!entry) return null;
    if (Date.parse(entry.request.expiresAt) <= Date.now()) {
      entry.settle(undefined, new Error("Approval timed out"));
      return null;
    }
    if (binding && bindingKey(this.binding(entry.request)) !== bindingKey(binding)) return null;
    entry.settle(decision);
    return snapshot(entry.request);
  }

  consume(approvalId: string, binding: ApprovalBinding): boolean {
    const grant = this.grants.get(approvalId);
    if (!grant) return false;
    // A tampered attempt burns the capability as well.
    this.removeGrant(approvalId);
    return (
      !this.closedRuns.has(binding.runId) &&
      !grant.signal?.aborted &&
      Date.parse(grant.request.expiresAt) > Date.now() &&
      bindingKey(this.binding(grant.request)) === bindingKey(binding)
    );
  }
  private binding(request: ApprovalRequest): ApprovalBinding {
    const { runId, projectId, toolCallId, toolName, payload } = request;
    return { runId, projectId, toolCallId, toolName, payload };
  }
  private removeGrant(id: string): void {
    const grant = this.grants.get(id);
    if (!grant) return;
    clearTimeout(grant.timer);
    grant.signal?.removeEventListener("abort", grant.onAbort);
    this.grants.delete(id);
  }
  rejectAllForRun(runId: string): void {
    for (const entry of [...this.pending.values()])
      if (entry.request.runId === runId) entry.settle("reject");
    for (const [id, grant] of this.grants) if (grant.request.runId === runId) this.removeGrant(id);
  }
  finishRun(runId: string): void {
    this.rejectAllForRun(runId);
    this.usedCalls.delete(runId);
    this.closedRuns.add(runId);
    // Host/loop also reject reused run IDs. Keep this bounded for long-running hosts.
    if (this.closedRuns.size > 4096)
      this.closedRuns.delete(this.closedRuns.values().next().value as string);
  }
  listPending(runId?: string): ApprovalRequest[] {
    return [...this.pending.values()]
      .map((entry) => snapshot(entry.request))
      .filter((request) => !runId || request.runId === runId);
  }
}
