import type { AgentEvent, ProviderId, RunStatus } from "@ai-workspace/contracts";

export type AgentExecutionMode = "local_desktop" | "work_lite" | "sandbox_work";
/** A separate process is not an OS sandbox. Trusted execution has the user's OS permissions. */
export type ExecutionPolicyMode = "controlled" | "trusted_project";
export interface TrustedExecutionAuthorization {
  runId: string;
  projectId: string;
  confirmedByUser: true;
}
export interface ToolExecutionContext {
  runId: string;
  projectId: string;
  toolCallId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface FileWriteOptions {
  signal?: AbortSignal;
  /** Exact SHA-256 returned by readFileSnapshot. Omitted/null/empty means create only. */
  expectedRevision?: string | null;
}
export interface FileWriteResult {
  created: boolean;
  bytes: number;
  revision: string;
}
export interface FileReadSnapshot {
  path: string;
  content: string;
  revision: string;
}
export type ToolRiskLevel = "read" | "write" | "exec" | "git_write" | "external";
export interface AgentCapabilities {
  executionMode: AgentExecutionMode;
  streaming: boolean;
  fileTools: boolean;
  gitRead: boolean;
  gitWrite: boolean;
  shellExec: boolean;
  approvals: boolean;
  cancel: boolean;
  resume: boolean;
}
export interface AgentToolExecutor {
  readonly rootPath: string;
  listFiles(dir?: string, signal?: AbortSignal): Promise<string[]>;
  readFile(path: string, signal?: AbortSignal): Promise<string>;
  readFileSnapshot(path: string, signal?: AbortSignal): Promise<FileReadSnapshot>;
  writeFile(path: string, content: string, options?: FileWriteOptions): Promise<FileWriteResult>;
  deleteFile(path: string, signal?: AbortSignal): Promise<{ deleted: boolean }>;
  grepFiles(
    pattern: string,
    dir?: string,
    signal?: AbortSignal,
  ): Promise<Array<{ path: string; line: number; text: string }>>;
  gitStatus(signal?: AbortSignal): Promise<{ stdout: string; clean: boolean }>;
  gitDiff(path?: string, signal?: AbortSignal): Promise<string>;
  gitCommit(message: string, signal?: AbortSignal): Promise<{ stdout: string; exitCode: number }>;
  execCommand(
    command: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut?: boolean }>;
  /** Resolves only after all owned command process trees have been terminated. */
  cleanup?(reason?: string): Promise<void>;
}
export interface ApprovalBinding {
  runId: string;
  projectId: string;
  toolCallId: string;
  toolName: string;
  payload: Record<string, unknown>;
}
export interface ApprovalRequest extends ApprovalBinding {
  id: string;
  riskLevel: ToolRiskLevel;
  summary: string;
  idempotencyKey: string;
  createdAt: string;
  expiresAt: string;
}
export type ApprovalDecision = "approve_once" | "reject";
export interface StartAgentRunInput {
  runId: string;
  projectId: string;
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
  executionMode?: ExecutionPolicyMode;
  trustedExecution?: TrustedExecutionAuthorization;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => Promise<void> | void;
}
export interface AgentRunResult {
  runId: string;
  status: RunStatus;
  finalMessage: string;
  inputTokens: number;
  outputTokens: number;
  errorMessage?: string;
}
export interface AgentAdapter {
  readonly id: string;
  capabilities(): AgentCapabilities;
  run(input: StartAgentRunInput): Promise<AgentRunResult>;
}
