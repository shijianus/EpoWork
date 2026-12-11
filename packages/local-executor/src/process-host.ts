import path from "node:path";
import {
  ApprovalManager,
  CreateProjectInputSchema,
  ExecutionPolicy,
  NativeAgentLoop,
  OpenProjectInputSchema,
  dispatchAgentTool,
  isAgentToolName,
  parseAcceptanceLimits,
  parseAgentToolInput,
  type AcceptanceLimits,
  type AgentRunResult,
  type ApprovalBinding,
  type ApprovalDecision,
  type ExecutionPolicyMode,
  type TrustedExecutionAuthorization,
} from "@ai-workspace/agent-core";
import { ProviderIdSchema, type AgentEvent, type ProviderId } from "@ai-workspace/contracts";
import { createLoopbackTestProviders } from "@ai-workspace/agent-core";
import { redactString } from "@ai-workspace/shared";
type ProviderDispatch = NonNullable<AgentRunResult["dispatches"]>[number];
import { LocalProjectExecutor, scaffoldLocalProject } from "./executor.js";

export type ProjectOperation =
  | "create"
  | "open"
  | "list_files"
  | "read_file"
  | "grep_files"
  | "write_file"
  | "delete_file"
  | "git_status"
  | "git_diff"
  | "git_commit"
  | "run_command";
interface ExecutionAuthorization {
  executionMode?: ExecutionPolicyMode;
  trustedExecution?: TrustedExecutionAuthorization;
}
export type WorkerInboundMessage =
  | ({
      type: "start";
      runId: string;
      projectId: string;
      projectRoot: string;
      providerId: ProviderId;
      modelId: string;
      apiKey: string;
      prompt: string;
      maxSteps?: number;
      tokenBudget?: number;
      maxDurationMs?: number;
      toolTimeoutMs?: number;
      approvalTimeoutMs?: number;
      maxRepeatedToolCalls?: number;
      /** Generated from the scoped authorization by trusted Main, never copied from renderer input. */
      acceptanceLimits?: AcceptanceLimits;
      requireApprovalForWrites?: boolean;
      testProviderBaseURL?: string;
    } & ExecutionAuthorization)
  | ({
      type: "project";
      requestId: string;
      projectId: string;
      projectRoot: string;
      operation: ProjectOperation;
      input: Record<string, unknown>;
      userInitiated: true;
      timeoutMs?: number;
    } & ExecutionAuthorization)
  | {
      type: "provider.dispatch.ack";
      runId: string;
      dispatchId: string;
      ok: boolean;
      error?: string;
    }
  | { type: "approve"; approvalId: string; decision: ApprovalDecision; binding?: ApprovalBinding }
  | { type: "cancel"; runId: string };
export type WorkerOutboundMessage =
  | { type: "provider.dispatch"; runId: string; dispatch: ProviderDispatch }
  | { type: "event"; event: AgentEvent }
  | { type: "done"; result: AgentRunResult }
  | { type: "error"; runId: string; message: string }
  | { type: "project.started"; requestId: string }
  | { type: "project.result"; requestId: string; ok: true; result: unknown }
  | {
      type: "project.result";
      requestId: string;
      ok: false;
      error: string;
      cancelled?: boolean;
      interrupted?: boolean;
      timedOut?: boolean;
    };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function requiredString(value: unknown, name: string, maximum = 1024): asserts value is string {
  if (typeof value !== "string" || !value.length || value.length > maximum || value.includes("\0"))
    throw new Error(`Invalid ${name}`);
}
function validateBudget(value: unknown, name: string, maximum: number): void {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > maximum)
  )
    throw new Error(`Invalid ${name}`);
}
function validateEnvelope(raw: unknown): WorkerInboundMessage {
  if (!record(raw)) throw new Error("Invalid worker message");
  if (raw.type === "provider.dispatch.ack") {
    requiredString(raw.runId, "runId", 200);
    requiredString(raw.dispatchId, "dispatchId", 200);
    if (typeof raw.ok !== "boolean") throw new Error("Invalid dispatch acknowledgement");
    if (raw.error !== undefined) requiredString(raw.error, "dispatch error", 2000);
  } else if (raw.type === "approve") {
    requiredString(raw.approvalId, "approvalId");
    if (raw.decision !== "approve_once" && raw.decision !== "reject")
      throw new Error("Invalid approval decision");
    if (raw.binding !== undefined && !record(raw.binding))
      throw new Error("Invalid approval binding");
  } else if (raw.type === "cancel") requiredString(raw.runId, "runId");
  else if (raw.type === "start" || raw.type === "project") {
    const id = raw.type === "start" ? raw.runId : raw.requestId;
    requiredString(id, "request/run ID");
    requiredString(raw.projectId, "projectId");
    requiredString(raw.projectRoot, "projectRoot", 4096);
    if (!path.isAbsolute(raw.projectRoot))
      throw new Error("Absolute trusted project root required");
    if (
      raw.executionMode !== undefined &&
      raw.executionMode !== "controlled" &&
      raw.executionMode !== "trusted_project"
    )
      throw new Error("Invalid executionMode");
    if (raw.trustedExecution !== undefined) {
      const auth = raw.trustedExecution;
      if (
        !record(auth) ||
        auth.runId !== id ||
        auth.projectId !== raw.projectId ||
        auth.confirmedByUser !== true
      )
        throw new Error("Trusted execution authorization must bind this run/request and project");
    }
    if (raw.executionMode === "trusted_project" && raw.trustedExecution === undefined)
      throw new Error("Explicit user authorization is required for trusted execution");
    if (raw.type === "start") {
      ProviderIdSchema.parse(raw.providerId);
      requiredString(raw.modelId, "modelId", 200);
      requiredString(raw.apiKey, "apiKey", 4096);
      requiredString(raw.prompt, "prompt", 100_000);
      validateBudget(raw.maxSteps, "maxSteps", 25);
      validateBudget(raw.tokenBudget, "tokenBudget", 1_000_000);
      validateBudget(raw.maxDurationMs, "maxDurationMs", 900_000);
      validateBudget(raw.toolTimeoutMs, "toolTimeoutMs", 120_000);
      validateBudget(raw.approvalTimeoutMs, "approvalTimeoutMs", 300_000);
      validateBudget(raw.maxRepeatedToolCalls, "maxRepeatedToolCalls", 10);
      if (raw.acceptanceLimits !== undefined)
        raw.acceptanceLimits = parseAcceptanceLimits(raw.acceptanceLimits);
    } else {
      if (raw.acceptanceLimits !== undefined)
        throw new Error("Acceptance limits are only allowed for a main-authorized agent start");
      if (raw.userInitiated !== true)
        throw new Error("Projects RPC requires a main-validated user operation");
      if (!record(raw.input)) throw new Error("Invalid project input");
      if (raw.operation === "create") CreateProjectInputSchema.parse(raw.input);
      else if (raw.operation === "open") OpenProjectInputSchema.parse(raw.input);
      else if (typeof raw.operation === "string" && isAgentToolName(raw.operation))
        parseAgentToolInput(raw.operation, raw.input);
      else throw new Error("Unknown project operation");
      validateBudget(raw.timeoutMs, "timeoutMs", 300_000);
    }
  } else throw new Error("Unknown worker message");
  return raw as unknown as WorkerInboundMessage;
}
function testProviders(
  baseURL: string | undefined,
): ReturnType<typeof createLoopbackTestProviders> | undefined {
  if (baseURL === undefined) return undefined;
  if (!process.argv.includes("--executor-test-provider"))
    throw new Error("Test provider endpoint is disabled in this host");
  const url = new URL(baseURL);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["/", "/v1", "/v1/"].includes(url.pathname)
  )
    throw new Error("Only a strict loopback HTTP test endpoint is allowed");
  return createLoopbackTestProviders(baseURL);
}
interface ActiveWork {
  controller: AbortController;
  executor?: LocalProjectExecutor;
  completion?: Promise<void>;
  cancelQueued?: () => void;
}

/** Trusted main IPC boundary. No renderer/network endpoint is exposed here. */
export function startWorkerMessageLoop(
  options: {
    // Trusted embedding hook; never accepted from worker IPC or the production entry point.
    beforeProjectStart?: (requestId: string, signal: AbortSignal) => Promise<void>;
  } = {},
): { close: () => Promise<void> } {
  const approvals = new ApprovalManager();
  const active = new Map<string, ActiveWork>();
  const usedIds = new Set<string>();
  const projectQueues = new Map<string, Promise<void>>();
  const dispatchAcks = new Map<string, { runId: string; settle: (error?: Error) => void }>();
  let closing = false;
  const send = (message: WorkerOutboundMessage) => {
    if (typeof process.send === "function" && process.connected)
      process.send(message, () => undefined);
  };
  const awaitDispatch = (runId: string, dispatch: ProviderDispatch, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      if (dispatchAcks.has(dispatch.dispatchId)) throw new Error("Duplicate provider dispatch");
      const settle = (error?: Error) => {
        dispatchAcks.delete(dispatch.dispatchId);
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      const abort = () =>
        settle(
          new DOMException("Provider dispatch cancelled before acknowledgement", "AbortError"),
        );
      const timer = setTimeout(
        () => settle(new Error("Provider dispatch persistence acknowledgement timed out")),
        30_000,
      );
      dispatchAcks.set(dispatch.dispatchId, { runId, settle });
      signal.addEventListener("abort", abort, { once: true });
      if (typeof process.send !== "function" || !process.connected)
        settle(new Error("Executor IPC disconnected before provider dispatch"));
      else
        process.send(
          { type: "provider.dispatch", runId, dispatch } satisfies WorkerOutboundMessage,
          (error) => {
            if (error) settle(error);
          },
        );
    });
  const remember = (id: string) => {
    if (active.has(id) || usedIds.has(id)) throw new Error("Duplicate run/request ID");
    if (usedIds.size >= 100_000) throw new Error("Host request limit reached; restart executor");
    usedIds.add(id);
  };
  const close = async () => {
    if (closing) return;
    closing = true;
    for (const [id, work] of active) {
      work.controller.abort(new DOMException("Executor is shutting down", "AbortError"));
      work.cancelQueued?.();
      approvals.rejectAllForRun(id);
    }
    await Promise.allSettled([...active.values()].map((work) => work.completion));
    await Promise.allSettled([...active.values()].map((work) => work.executor?.cleanup()));
    process.removeListener("message", handleMessage);
    process.removeListener("disconnect", handleDisconnect);
  };
  const handleDisconnect = () => {
    void close().finally(() => {
      process.exitCode = 0;
    });
  };
  const projectOperation = async (
    message: Extract<WorkerInboundMessage, { type: "project" }>,
    work: ActiveWork,
  ) => {
    const signal = work.controller.signal;
    let error: unknown;
    let result: unknown;
    let cleanupFailed = false;
    let timedOut = false;
    const timeoutMs = message.timeoutMs ?? 90_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await options.beforeProjectStart?.(message.requestId, signal);
      signal.throwIfAborted();
      send({ type: "project.started", requestId: message.requestId });
      timer = setTimeout(() => {
        timedOut = true;
        work.controller.abort(new Error("Project operation timed out"));
      }, timeoutMs);
      if (message.operation === "create") {
        const input = CreateProjectInputSchema.parse(message.input);
        await scaffoldLocalProject(message.projectRoot, input.name, input.template, signal);
        result = { rootPath: message.projectRoot };
      } else {
        const executor = new LocalProjectExecutor(message.projectRoot);
        work.executor = executor;
        if (message.operation === "open") result = { rootPath: executor.rootPath };
        else {
          if (!isAgentToolName(message.operation)) throw new Error("Unknown project tool");
          const input = parseAgentToolInput(message.operation, message.input) as Record<
            string,
            unknown
          >;
          const policy = new ExecutionPolicy(message);
          const decision = policy.evaluate(message.operation, input, {
            runId: message.requestId,
            projectId: message.projectId,
          });
          if (decision.action === "deny") throw new Error(decision.reason);
          // User initiated save/create is already authorized by main's sender-validated UI handler.
          // A shell command additionally requires the explicit, one-request trusted authorization.
          if (message.operation === "read_file")
            result = await executor.readFileSnapshot(String(input.path), signal);
          else
            result = await dispatchAgentTool(executor, message.operation, input, {
              runId: message.requestId,
              projectId: message.projectId,
              toolCallId: message.requestId,
              signal,
              timeoutMs,
            });
        }
      }
      signal.throwIfAborted();
    } catch (caught) {
      // Process cleanup may replace the abort cause; retain the host's timeout reason.
      error =
        timedOut && caught instanceof Error && caught.name === "AbortError"
          ? signal.reason
          : caught;
    } finally {
      clearTimeout(timer);
      try {
        await work.executor?.cleanup();
      } catch (caught) {
        cleanupFailed = true;
        error = caught;
      }
      active.delete(message.requestId);
    }
    if (error)
      send({
        type: "project.result",
        requestId: message.requestId,
        ok: false,
        error: redactString(error instanceof Error ? error.message : String(error)),
        cancelled:
          signal.aborted &&
          !timedOut &&
          !cleanupFailed &&
          error instanceof Error &&
          error.name === "AbortError",
        interrupted:
          cleanupFailed ||
          (error instanceof Error &&
            ["WindowsJobInterruptedError", "FileWriteCleanupError"].includes(error.name)),
        timedOut: timedOut || (error instanceof Error && error.name === "ProcessTimeoutError"),
      });
    else send({ type: "project.result", requestId: message.requestId, ok: true, result });
  };
  const handleMessage = (raw: unknown) => {
    let message: WorkerInboundMessage;
    try {
      message = validateEnvelope(raw);
    } catch (error) {
      const safe = redactString(error instanceof Error ? error.message : "Invalid worker message");
      if (record(raw) && typeof raw.requestId === "string")
        send({ type: "project.result", requestId: raw.requestId, ok: false, error: safe });
      else if (record(raw) && typeof raw.runId === "string" && raw.type === "start")
        send({ type: "error", runId: raw.runId, message: safe });
      return;
    }
    if (message.type === "provider.dispatch.ack") {
      const pending = dispatchAcks.get(message.dispatchId);
      if (pending?.runId === message.runId)
        pending.settle(
          message.ok
            ? undefined
            : new Error(message.error ?? "Provider dispatch persistence refused"),
        );
      return;
    }
    if (message.type === "approve") {
      approvals.resolve(message.approvalId, message.decision, message.binding);
      return;
    }
    if (message.type === "cancel") {
      const work = active.get(message.runId);
      work?.controller.abort(new DOMException("Cancelled by user", "AbortError"));
      work?.cancelQueued?.();
      approvals.rejectAllForRun(message.runId);
      return;
    }
    const id = message.type === "start" ? message.runId : message.requestId;
    try {
      if (closing) throw new Error("Executor is shutting down");
      remember(id);
      const work: ActiveWork = { controller: new AbortController() };
      active.set(id, work);
      if (message.type === "project") {
        const key = path.resolve(message.projectRoot).toLowerCase();
        const previous = projectQueues.get(key) ?? Promise.resolve();
        work.cancelQueued = () => {
          work.cancelQueued = undefined;
          active.delete(id);
          send({
            type: "project.result",
            requestId: id,
            ok: false,
            error: "Cancelled before execution",
            cancelled: true,
          });
        };
        const operation = previous
          .catch(() => undefined)
          .then(() => {
            work.cancelQueued = undefined;
            // Preserve the queue slot, but never execute an already settled cancellation.
            if (work.controller.signal.aborted) return;
            return projectOperation(message, work);
          });
        work.completion = operation;
        projectQueues.set(key, operation);
        void operation
          .finally(() => {
            if (projectQueues.get(key) === operation) projectQueues.delete(key);
          })
          .catch(() => undefined);
      } else {
        work.completion = (async () => {
          try {
            const providers = testProviders(message.testProviderBaseURL);
            const executor = new LocalProjectExecutor(message.projectRoot);
            work.executor = executor;
            const agent = new NativeAgentLoop({ executor, approvals, providers });
            const result = await agent.run({
              ...message,
              signal: work.controller.signal,
              onDispatch: (dispatch) =>
                awaitDispatch(message.runId, dispatch, work.controller.signal),
              onEvent: (event) => send({ type: "event", event }),
            });
            send({ type: "done", result });
          } catch (error) {
            await work.executor?.cleanup();
            send({
              type: "error",
              runId: message.runId,
              message: redactString(error instanceof Error ? error.message : String(error)),
            });
          } finally {
            approvals.finishRun(message.runId);
            active.delete(message.runId);
          }
        })();
        void work.completion.catch((error: unknown) => {
          send({
            type: "error",
            runId: message.runId,
            message: error instanceof Error ? error.message : "Executor cleanup failed",
          });
          active.delete(message.runId);
        });
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (message.type === "project")
        send({ type: "project.result", requestId: id, ok: false, error: text });
      else send({ type: "error", runId: id, message: text });
    }
  };
  process.on("message", handleMessage);
  process.once("disconnect", handleDisconnect);
  return { close };
}
