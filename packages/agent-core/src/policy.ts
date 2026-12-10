import { isAgentToolName, parseAgentToolInput } from "./tool-schemas.js";
import type { ExecutionPolicyMode, ToolRiskLevel, TrustedExecutionAuthorization } from "./types.js";

export const ACCEPTANCE_TEST_COMMAND = "node --test src/index.test.mjs";

export type PolicyDecision =
  | { action: "allow" }
  | { action: "require_approval"; reason: string; riskLevel: ToolRiskLevel }
  | { action: "deny"; reason: string };
const DANGEROUS_COMMAND_PATTERNS: readonly RegExp[] = [
  /\brm\s+-rf\s+\/(?:\s|$)/i,
  /\brm\s+-rf\s+[A-Za-z]:[\\/]/i,
  /\b(?:mkfs|shutdown|reboot)\b/i,
  /\bformat\s+[A-Za-z]:/i,
  /\breg\s+delete\b/i,
  /\b(?:curl|wget)\b.*\|\s*(?:sh|bash)\b/i,
  /\bpowershell\b.*-enc(?:odedcommand)?\b/i,
  /\b(?:sudo|su|runas)\b/i,
  /\bnpm\s+install\s+-g\b/i,
  /\bpnpm\s+add\s+-g\b/i,
];
export interface ExecutionPolicyOptions {
  /** Retained for old callers. False no longer bypasses ordinary write approvals. */
  requireApprovalForWrites?: boolean;
  executionMode?: ExecutionPolicyMode;
  trustedExecution?: TrustedExecutionAuthorization;
}
export interface PolicyContext {
  runId: string;
  projectId: string;
}
export class ExecutionPolicy {
  constructor(private readonly options: ExecutionPolicyOptions = {}) {}

  canExecuteShell(context?: PolicyContext): boolean {
    const auth = this.options.trustedExecution;
    return (
      this.options.executionMode === "trusted_project" &&
      auth?.confirmedByUser === true &&
      !!context &&
      auth.runId === context.runId &&
      auth.projectId === context.projectId
    );
  }

  evaluate(
    toolName: string,
    args: Record<string, unknown>,
    context?: PolicyContext,
  ): PolicyDecision {
    if (!isAgentToolName(toolName)) return { action: "deny", reason: `Unknown tool: ${toolName}` };
    try {
      parseAgentToolInput(toolName, args);
    } catch {
      return { action: "deny", reason: `Invalid or protected arguments for ${toolName}` };
    }
    switch (toolName) {
      case "list_files":
      case "read_file":
      case "grep_files":
      case "git_status":
      case "git_diff":
        return { action: "allow" };
      case "write_file":
        return {
          action: "require_approval",
          riskLevel: "write",
          reason: "write_file requires approval for this exact path, content and expected revision",
        };
      case "delete_file":
        return {
          action: "require_approval",
          riskLevel: "write",
          reason: `${toolName} requires approval for this exact path`,
        };
      case "git_commit":
        return {
          action: "require_approval",
          riskLevel: "git_write",
          reason: "Creating a local Git commit requires approval",
        };
      case "run_command": {
        if (!this.canExecuteShell(context))
          return {
            action: "deny",
            reason:
              "Shell is disabled in controlled mode; explicit user authorization for this run and project is required",
          };
        const command = String(args.command);
        if (DANGEROUS_COMMAND_PATTERNS.some((pattern) => pattern.test(command)))
          return { action: "deny", reason: "Command is blocked by execution policy" };
        return {
          action: "require_approval",
          riskLevel: "exec",
          reason: `Execute with your OS permissions (not sandboxed): ${command}`,
        };
      }
    }
  }
}
