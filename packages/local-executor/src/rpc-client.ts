import type { ChildProcess } from "node:child_process";
import type { AgentEvent } from "@ai-workspace/contracts";
import type { AgentRunResult, ApprovalBinding, ApprovalDecision } from "@ai-workspace/agent-core";
import type { WorkerInboundMessage, WorkerOutboundMessage } from "./process-host.js";

export interface WorkerRpcCrash {
  runIds: string[];
  requestIds: string[];
  message: string;
}
export interface WorkerRpcClientOptions {
  onEvent?: (event: AgentEvent) => void;
  /** Resolve only after the embedding host has persisted the dispatch boundary. */
  onDispatch?: (
    runId: string,
    dispatch: NonNullable<AgentRunResult["dispatches"]>[number],
  ) => Promise<void> | void;
  onDone?: (result: AgentRunResult) => void;
  onCrash?: (info: WorkerRpcCrash) => void;
}
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  detach: () => void;
}
/** Correlates actual child responses. A crash is reported as interruption, never successful cancellation. */
export class WorkerRpcClient {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly runs = new Set<string>();
  private readonly acceptanceRuns = new Set<string>();
  private unavailable = false;
  constructor(
    private readonly child: ChildProcess,
    private readonly options: WorkerRpcClientOptions = {},
  ) {
    child.on("message", this.onMessage);
    child.once("error", this.onError);
    child.once("exit", this.onExit);
    child.once("disconnect", this.onDisconnect);
  }
  private readonly onMessage = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const message = raw as WorkerOutboundMessage;
    if (message.type === "provider.dispatch") {
      if (!this.runs.has(message.runId)) return;
      void (async () => {
        let error: string | undefined;
        try {
          if (this.acceptanceRuns.has(message.runId) && !this.options.onDispatch)
            throw new Error("Acceptance dispatch persistence is unavailable");
          await this.options.onDispatch?.(message.runId, message.dispatch);
        } catch (caught) {
          error = caught instanceof Error ? caught.message : "Provider dispatch persistence failed";
        }
        this.send({
          type: "provider.dispatch.ack",
          runId: message.runId,
          dispatchId: message.dispatch.dispatchId,
          ok: error === undefined,
          ...(error ? { error: error.slice(0, 2000) } : {}),
        });
      })().catch((error: unknown) =>
        this.fail(
          error instanceof Error ? error.message : "Provider dispatch acknowledgement failed",
        ),
      );
    } else if (message.type === "project.result") {
      const pending = this.pending.get(message.requestId);
      if (!pending) return;
      this.pending.delete(message.requestId);
      pending.detach();
      if (message.ok) pending.resolve(message.result);
      else {
        const error = new Error(message.error);
        if (message.interrupted === true) error.name = "InterruptedError";
        else if (message.timedOut === true) error.name = "TimeoutError";
        else if (message.cancelled === true) error.name = "AbortError";
        pending.reject(error);
      }
    } else if (message.type === "event") this.options.onEvent?.(message.event);
    else if (message.type === "done") {
      this.runs.delete(message.result.runId);
      this.acceptanceRuns.delete(message.result.runId);
      this.options.onDone?.(message.result);
    } else if (message.type === "error") {
      if (this.runs.delete(message.runId))
        this.options.onDone?.({
          runId: message.runId,
          status: "interrupted",
          finalMessage: "",
          inputTokens: 0,
          outputTokens: 0,
          errorMessage: message.message,
        });
    }
  };
  private readonly onError = (error: Error) => this.fail(error.message);
  private readonly onExit = (code: number | null, signal: NodeJS.Signals | null) =>
    this.fail(`Executor exited (${code ?? signal ?? "unknown"})`);
  private readonly onDisconnect = () => this.fail("Executor IPC disconnected");
  private fail(message: string): void {
    if (this.unavailable) return;
    this.unavailable = true;
    const info = { runIds: [...this.runs], requestIds: [...this.pending.keys()], message };
    for (const pending of this.pending.values()) {
      pending.detach();
      pending.reject(new Error(message));
    }
    this.pending.clear();
    this.runs.clear();
    this.acceptanceRuns.clear();
    this.detach();
    this.options.onCrash?.(info);
  }
  private send(message: WorkerInboundMessage): void {
    if (this.unavailable || !this.child.connected) throw new Error("Executor is unavailable");
    this.child.send(message, (error) => {
      if (error) this.fail(error.message);
    });
  }
  requestProject(
    message: Extract<WorkerInboundMessage, { type: "project" }>,
    options: { signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (options.signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
    if (this.pending.has(message.requestId) || this.runs.has(message.requestId))
      return Promise.reject(new Error("Duplicate request ID"));
    return new Promise((resolve, reject) => {
      const abort = () => {
        try {
          this.cancel(message.requestId);
        } catch (error) {
          this.fail(error instanceof Error ? error.message : String(error));
        }
      };
      const detach = () => options.signal?.removeEventListener("abort", abort);
      this.pending.set(message.requestId, { resolve, reject, detach });
      options.signal?.addEventListener("abort", abort, { once: true });
      try {
        this.send(message);
      } catch (error) {
        this.pending.delete(message.requestId);
        detach();
        reject(error);
      }
    });
  }
  startRun(message: Extract<WorkerInboundMessage, { type: "start" }>): void {
    if (this.runs.has(message.runId) || this.pending.has(message.runId))
      throw new Error("Duplicate run ID");
    this.runs.add(message.runId);
    if (message.acceptanceLimits) this.acceptanceRuns.add(message.runId);
    try {
      this.send(message);
    } catch (error) {
      this.runs.delete(message.runId);
      this.acceptanceRuns.delete(message.runId);
      throw error;
    }
  }
  approve(approvalId: string, decision: ApprovalDecision, binding?: ApprovalBinding): void {
    this.send({ type: "approve", approvalId, decision, binding });
  }
  cancel(runId: string): void {
    this.send({ type: "cancel", runId });
  }
  private detach(): void {
    this.child.removeListener("message", this.onMessage);
    this.child.removeListener("error", this.onError);
    this.child.removeListener("exit", this.onExit);
    this.child.removeListener("disconnect", this.onDisconnect);
  }
  dispose(): void {
    if (this.unavailable) return;
    for (const id of [...this.runs, ...this.pending.keys()]) {
      try {
        this.cancel(id);
      } catch {
        break;
      }
    }
    this.fail("Executor RPC client disposed; active work interrupted");
  }
}
