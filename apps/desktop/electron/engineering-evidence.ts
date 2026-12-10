import { createHash } from "node:crypto";
import type { AgentEvent } from "@ai-workspace/contracts";

export function createEngineeringEvidence(input: {
  appVersion: string;
  run: {
    id: string;
    project_id: string | null;
    status: string;
    model_id: string;
    prompt: string;
    error_message: string | null;
  };
  project: { id: string; name: string; root_path: string } | null;
  events: AgentEvent[];
  fileSnapshots: Array<{ path: string; revision?: string; error?: string }>;
}) {
  if (!["completed", "failed", "cancelled", "interrupted"].includes(input.run.status))
    throw new Error("Only settled terminal tasks can be exported.");
  const tools = new Map(
    input.events
      .filter((event) => event.type === "tool.started")
      .map((event) => [event.payload.toolCallId, event.payload]),
  );
  const commands = input.events
    .filter((event) => event.type === "tool.completed" && event.payload.toolName === "run_command")
    .map((event) => ({
      toolCallId: event.payload.toolCallId,
      command: tools.get(event.payload.toolCallId)?.args,
      output: event.payload.output,
      observedAt: event.timestamp,
      interpretation:
        "Recorded command output and exit code; no independent test verdict is inferred.",
    }));
  return {
    format: "epocanvas-engineering-evidence-v1",
    exportedAt: new Date().toISOString(),
    applicationVersion: input.appVersion,
    project: input.project,
    task: input.run,
    actualTerminalState: input.run.status.toUpperCase(),
    projectVersion: {
      kind: "CHANGED_FILE_REVISIONS_AT_EXPORT",
      sha256: createHash("sha256").update(JSON.stringify(input.fileSnapshots)).digest("hex"),
      files: input.fileSnapshots,
    },
    changedFiles: input.events.filter((event) => event.type.startsWith("file.")),
    approvals: input.events.filter((event) => event.type.startsWith("approval.")),
    testResults: {
      status: commands.length ? "COMMAND_RESULTS_RECORDED" : "NOT_RUN_OR_NOT_RECORDED",
      commands,
    },
    events: input.events,
    knownLimitations: [
      "Export contains local project identity, task text, approval parameters and tool output; review before sharing.",
      "File revisions describe changed paths at export time, not a full source archive or original Git commit.",
      "Current project files may include later edits; events are the recorded task history.",
      "A natural-language completion claim does not override the persisted terminal state.",
      "Command success does not establish an independent test, Live Provider or installed-product acceptance.",
      "This local evidence export is not a signed audit certificate or EpoProof platform.",
    ],
  };
}
