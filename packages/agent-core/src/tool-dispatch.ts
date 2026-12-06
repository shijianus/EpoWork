import { parseAgentToolInput, type AgentToolName } from "./tool-schemas.js";
import type { AgentToolExecutor, ToolExecutionContext } from "./types.js";

/** Low-level dispatch. The caller must authorize the exact parsed arguments first. */
export async function dispatchAgentTool(
  executor: AgentToolExecutor,
  name: AgentToolName,
  raw: unknown,
  context?: Partial<ToolExecutionContext>,
): Promise<unknown> {
  const signal = context?.signal;
  signal?.throwIfAborted();
  switch (name) {
    case "list_files": {
      const args = parseAgentToolInput(name, raw);
      const files = await executor.listFiles(args.dir, signal);
      return { files: files.slice(0, 300), total: files.length };
    }
    case "read_file": {
      const args = parseAgentToolInput(name, raw);
      return executor.readFileSnapshot(args.path, signal);
    }
    case "grep_files": {
      const args = parseAgentToolInput(name, raw);
      return { matches: await executor.grepFiles(args.pattern, args.dir, signal) };
    }
    case "write_file": {
      const args = parseAgentToolInput(name, raw);
      return executor.writeFile(args.path, args.content, {
        signal,
        expectedRevision: args.expectedRevision,
      });
    }
    case "delete_file": {
      const args = parseAgentToolInput(name, raw);
      return executor.deleteFile(args.path, signal);
    }
    case "git_status":
      parseAgentToolInput(name, raw);
      return executor.gitStatus(signal);
    case "git_diff": {
      const args = parseAgentToolInput(name, raw);
      return { diff: await executor.gitDiff(args.path, signal) };
    }
    case "git_commit": {
      const args = parseAgentToolInput(name, raw);
      return executor.gitCommit(args.message, signal);
    }
    case "run_command": {
      const args = parseAgentToolInput(name, raw);
      const result = await executor.execCommand(args.command, context?.timeoutMs ?? 60_000, signal);
      if (result.timedOut) {
        const error = new Error(
          result.stderr || "Command timed out and its process tree was terminated.",
        );
        error.name = "ProcessTimeoutError";
        throw error;
      }
      return result;
    }
  }
}
