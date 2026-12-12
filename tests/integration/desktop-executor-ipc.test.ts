import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WorkerRpcClient,
  buildSafeChildEnv,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from "@ai-workspace/local-executor";
import type { ApprovalBinding } from "@ai-workspace/agent-core";
import type { AgentEvent } from "@ai-workspace/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const hosts: Host[] = [];
const providers: OfflineProvider[] = [];
let workerPath: string;
function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "epowork-ipc-test-"));
  tempDirs.push(dir);
  return dir;
}
async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Timed out waiting for actual worker/process evidence");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Only model responses are deterministic. The provider HTTP adapter, bundled worker,
// IPC, approvals, filesystem mutations and Windows process termination are real.
type ToolStep = { tool: string; input: Record<string, unknown> };
type Step = ToolStep | { tools: ToolStep[] } | { text: string; hold?: boolean; usage?: number };
class OfflineProvider {
  readonly requests: Record<string, unknown>[] = [];
  readonly failures: string[] = [];
  private next = 0;
  readonly server = http.createServer((request, response) => {
    void this.respond(request, response).catch((error: unknown) => {
      this.failures.push(String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  url = "";
  constructor(private readonly steps: Step[]) {
    providers.push(this);
  }
  async start(): Promise<this> {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback address");
    this.url = `http://127.0.0.1:${address.port}/v1`;
    return this;
  }
  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
  private async respond(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    if (
      request.url !== "/v1/responses" ||
      request.headers.authorization !== "Bearer offline-fixture-key"
    )
      throw new Error("Unexpected fixture endpoint/key");
    let raw = "";
    for await (const chunk of request) {
      raw += String(chunk);
      if (raw.length > 2_000_000) throw new Error("Fixture body limit");
    }
    const body = JSON.parse(raw) as Record<string, unknown>;
    this.requests.push(body);
    const step = this.steps[this.next++];
    if (!step) throw new Error("Unexpected extra model step");
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let sequence = 0;
    const emit = (type: string, payload: Record<string, unknown>) =>
      response.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...payload })}\n\n`,
      );
    const id = `resp_${randomUUID()}`;
    const itemId = `item_${randomUUID()}`;
    const base = {
      id,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      model: body.model,
    };
    emit("response.created", { response: { ...base, status: "in_progress" } });
    const output: Record<string, unknown>[] = [];
    if ("tool" in step || "tools" in step) {
      const calls = "tools" in step ? step.tools : [step];
      for (const [outputIndex, call] of calls.entries()) {
        const item = {
          id: `item_${randomUUID()}`,
          type: "function_call",
          call_id: `call_${randomUUID()}`,
          name: call.tool,
        };
        const args = JSON.stringify(call.input);
        emit("response.output_item.added", {
          output_index: outputIndex,
          item: { ...item, arguments: "", status: "in_progress" },
        });
        emit("response.function_call_arguments.delta", {
          output_index: outputIndex,
          item_id: item.id,
          delta: args,
        });
        emit("response.function_call_arguments.done", {
          output_index: outputIndex,
          item_id: item.id,
          arguments: args,
        });
        const completed = { ...item, arguments: args, status: "completed" };
        output.push(completed);
        emit("response.output_item.done", { output_index: outputIndex, item: completed });
      }
    } else {
      const item = { id: itemId, type: "message", role: "assistant" };
      emit("response.output_item.added", {
        output_index: 0,
        item: { ...item, content: [], status: "in_progress" },
      });
      emit("response.content_part.added", {
        output_index: 0,
        item_id: itemId,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
      emit("response.output_text.delta", {
        output_index: 0,
        item_id: itemId,
        content_index: 0,
        delta: step.text,
      });
      if (step.hold) return;
      emit("response.output_text.done", {
        output_index: 0,
        item_id: itemId,
        content_index: 0,
        text: step.text,
      });
      const completed = {
        ...item,
        status: "completed",
        content: [{ type: "output_text", text: step.text, annotations: [] }],
      };
      output.push(completed);
      emit("response.output_item.done", { output_index: 0, item: completed });
    }
    const used = "usage" in step ? (step.usage ?? 8) : 8;
    emit("response.completed", {
      response: {
        ...base,
        status: "completed",
        output,
        usage: {
          input_tokens: 12,
          output_tokens: used,
          total_tokens: 12 + used,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    });
    response.end();
  }
}
class Host {
  readonly messages: WorkerOutboundMessage[] = [];
  readonly child: ChildProcess;
  readonly client: WorkerRpcClient;
  stderr = "";
  constructor(testProvider = true) {
    this.child = fork(
      workerPath,
      ["process-host", ...(testProvider ? ["--executor-test-provider"] : [])],
      {
        cwd: os.tmpdir(),
        env: buildSafeChildEnv(),
        execArgv: [],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      },
    );
    this.child.on("message", (message: WorkerOutboundMessage) => this.messages.push(message));
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
    this.client = new WorkerRpcClient(this.child);
    hosts.push(this);
  }
  project(
    root: string,
    operation: Extract<WorkerInboundMessage, { type: "project" }>["operation"],
    input: Record<string, unknown> = {},
    extra: Partial<Extract<WorkerInboundMessage, { type: "project" }>> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const requestId = randomUUID();
    return this.client.requestProject(
      {
        type: "project",
        requestId,
        projectId: "project_1",
        projectRoot: root,
        operation,
        input,
        userInitiated: true,
        ...extra,
      },
      { signal },
    );
  }
  start(
    root: string,
    provider: OfflineProvider,
    extra: Partial<Extract<WorkerInboundMessage, { type: "start" }>> = {},
  ): string {
    const runId = randomUUID();
    this.client.startRun({
      type: "start",
      runId,
      projectId: "project_1",
      projectRoot: root,
      providerId: "openai",
      modelId: "gpt-6-luna",
      apiKey: "offline-fixture-key",
      prompt: "Offline integration fixture: inspect project tools.",
      testProviderBaseURL: provider.url,
      ...extra,
    });
    return extra.runId ?? runId;
  }
  async message(
    predicate: (message: WorkerOutboundMessage) => boolean,
  ): Promise<WorkerOutboundMessage> {
    await waitFor(() => this.messages.some(predicate));
    return this.messages.find(predicate)!;
  }
  async done(runId: string) {
    const message = await this.message(
      (item) =>
        (item.type === "done" && item.result.runId === runId) ||
        (item.type === "error" && item.runId === runId),
    );
    if (message.type !== "done")
      throw new Error(`Worker did not complete: ${JSON.stringify(message)} ${this.stderr}`);
    return message.result;
  }
  async approval(runId: string) {
    const message = await this.message(
      (item) =>
        item.type === "event" &&
        item.event.runId === runId &&
        item.event.type === "approval.required",
    );
    if (message.type !== "event") throw new Error("Missing approval");
    return message.event;
  }
  approve(event: AgentEvent): void {
    const { projectId, toolCallId, toolName, payload } = event.payload;
    const binding: ApprovalBinding = {
      runId: event.runId,
      projectId: String(projectId),
      toolCallId: String(toolCallId),
      toolName: toolName as ApprovalBinding["toolName"],
      payload: payload as Record<string, unknown>,
    };
    this.client.approve(String(event.payload.approvalId), "approve_once", binding);
  }
  async close() {
    if (!this.child.connected) return;
    this.client.dispose();
    this.child.disconnect();
    const exited = once(this.child, "exit");
    const timer = setTimeout(() => this.child.kill(), 3000);
    await exited;
    clearTimeout(timer);
  }
}
beforeAll(async () => {
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const desktopRequire = createRequire(path.join(repo, "apps/desktop/package.json"));
  const bundlerRequire = createRequire(desktopRequire.resolve("tsup"));
  const esbuild = bundlerRequire("esbuild") as {
    build: (options: Record<string, unknown>) => Promise<unknown>;
  };
  const output = temp();
  workerPath = path.join(output, "electron/process-host.cjs");
  if (process.platform === "win32") {
    fs.mkdirSync(path.join(output, "native"), { recursive: true });
    fs.copyFileSync(
      path.join(repo, "apps/desktop/dist/native/epowork-job.exe"),
      path.join(output, "native/epowork-job.exe"),
    );
  }
  await esbuild.build({
    entryPoints: [path.join(repo, "apps/desktop/electron/executor-host.ts")],
    outfile: workerPath,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    logLevel: "silent",
  });
}, 30_000);
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const provider of providers.splice(0)) await provider.close();
});
afterAll(() => {
  for (const directory of tempDirs.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

describe("Desktop bundled LocalExecutor RPC and actual approval-gated tool execution", () => {
  it("rejects revision-free overwrites through the real child while allowing new-file creation", async () => {
    const host = new Host();
    const root = temp();
    fs.writeFileSync(path.join(root, "existing.txt"), "external contents\n");
    await expect(
      host.project(root, "write_file", { path: "existing.txt", content: "lost update" }),
    ).rejects.toThrow("REVISION_CONFLICT");
    await expect(
      host.project(root, "write_file", {
        path: "existing.txt",
        content: "create must not replace",
        expectedRevision: null,
      }),
    ).rejects.toThrow("REVISION_CONFLICT");
    await host.project(root, "write_file", { path: "new.txt", content: "new contents\n" });
    expect(fs.readFileSync(path.join(root, "existing.txt"), "utf8")).toBe("external contents\n");
    expect(fs.readFileSync(path.join(root, "new.txt"), "utf8")).toBe("new contents\n");
  });
  it("does not execute an approve_once IPC message that omits the complete binding", async () => {
    const host = new Host();
    const root = temp();
    const provider = await new OfflineProvider([
      { tool: "write_file", input: { path: "unbound.txt", content: "must require binding" } },
      { text: "Written only with binding" },
    ]).start();
    const runId = host.start(root, provider);
    const approval = await host.approval(runId);
    host.client.approve(String(approval.payload.approvalId), "approve_once");
    // A subsequent real child round trip orders the malformed approval before this assertion.
    await host.project(root, "list_files");
    expect(fs.existsSync(path.join(root, "unbound.txt"))).toBe(false);
    expect(
      host.messages.some((message) => message.type === "done" && message.result.runId === runId),
    ).toBe(false);
    host.approve(approval);
    expect((await host.done(runId)).status).toBe("completed");
    expect(fs.readFileSync(path.join(root, "unbound.txt"), "utf8")).toBe("must require binding");
  });
  it("creates only new roots, opens existing roots, and performs revision-checked project tools in the child", async () => {
    const host = new Host();
    const root = path.join(temp(), "new-project");
    await host.project(root, "create", { name: "IPC Test App", template: "node-ts" });
    await host.project(root, "open");
    const files = (await host.project(root, "list_files")) as { files: string[] };
    expect(files.files).toContain("src/index.mjs");
    const original = (await host.project(root, "read_file", { path: "src/index.mjs" })) as {
      content: string;
      revision: string;
    };
    expect(original.content).toContain("greet");
    expect(original.revision).toMatch(/^[a-f0-9]{64}$/);
    await host.project(root, "write_file", {
      path: "src/index.mjs",
      content: "console.log('changed');\n",
      expectedRevision: original.revision,
    });
    await expect(
      host.project(root, "write_file", {
        path: "src/index.mjs",
        content: "lost",
        expectedRevision: original.revision,
      }),
    ).rejects.toThrow("REVISION_CONFLICT");
    await expect(
      host.project(root, "create", { name: "No overwrite", template: "blank" }),
    ).rejects.toThrow("PROJECT_EXISTS");
    expect(fs.readFileSync(path.join(root, "src/index.mjs"), "utf8")).toBe(
      "console.log('changed');\n",
    );
    const requestId = randomUUID();
    const build = (await host.project(
      root,
      "run_command",
      { command: "npm run build" },
      {
        requestId,
        executionMode: "trusted_project",
        trustedExecution: { runId: requestId, projectId: "project_1", confirmedByUser: true },
      },
    )) as { stdout: string; exitCode: number };
    expect(build.exitCode).toBe(0);
    expect(build.stdout).toContain("Build check OK");
    expect(
      host.messages.some(
        (message) => message.type === "event" && message.event.type === "approval.required",
      ),
    ).toBe(false);
  }, 20_000);
  it("serializes two revision-bound editor saves so only one stale tab can win", async () => {
    const host = new Host();
    const root = temp();
    fs.writeFileSync(path.join(root, "shared.txt"), "base\n");
    const first = (await host.project(root, "read_file", { path: "shared.txt" })) as {
      content: string;
      revision: string;
    };
    const second = (await host.project(root, "read_file", { path: "shared.txt" })) as {
      content: string;
      revision: string;
    };
    expect(second.revision).toBe(first.revision);
    const saves = await Promise.allSettled([
      host.project(root, "write_file", {
        path: "shared.txt",
        content: "first tab\n",
        expectedRevision: first.revision,
      }),
      host.project(root, "write_file", {
        path: "shared.txt",
        content: "second tab\n",
        expectedRevision: second.revision,
      }),
    ]);
    expect(saves.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(saves.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toMatch(
      /^(first|second) tab\n$/,
    );
  });
  it("settles queued cancellation immediately, skips its write, and starts read timeout after dequeue", async () => {
    const host = new Host();
    const root = temp();
    const buildId = randomUUID();
    const readId = randomUUID();
    const cancelledId = randomUUID();
    fs.writeFileSync(path.join(root, "read.txt"), "queued snapshot\n");
    fs.writeFileSync(
      path.join(root, "queue.cjs"),
      "const fs=require('node:fs');fs.writeFileSync('running.txt',String(process.pid));const timer=setInterval(()=>{if(fs.existsSync('release.txt')){clearInterval(timer);process.stdout.write('queue released');}},20);",
    );
    const running = host.project(
      root,
      "run_command",
      { command: `"${process.execPath}" queue.cjs` },
      {
        requestId: buildId,
        executionMode: "trusted_project",
        trustedExecution: { runId: buildId, projectId: "project_1", confirmedByUser: true },
      },
    );
    await waitFor(() => fs.existsSync(path.join(root, "running.txt")));
    const queuedRead = host.project(
      root,
      "read_file",
      { path: "read.txt" },
      { requestId: readId, timeoutMs: 50 },
    );
    const controller = new AbortController();
    const queuedWrite = host.project(
      root,
      "write_file",
      { path: "MUST_NOT_WRITE.txt", content: "cancelled queue slot" },
      { requestId: cancelledId },
      controller.signal,
    );
    const cancelled = expect(queuedWrite).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await cancelled;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(host.child.connected).toBe(true);
    expect(fs.existsSync(path.join(root, "release.txt"))).toBe(false);
    expect(host.messages).not.toContainEqual({ type: "project.started", requestId: readId });
    fs.writeFileSync(path.join(root, "release.txt"), "release");
    expect(await running).toMatchObject({ stdout: "queue released", exitCode: 0 });
    expect(await queuedRead).toMatchObject({ content: "queued snapshot\n" });
    // A later request proves the cancelled slot was traversed without executing it.
    await host.project(root, "list_files");
    expect(host.messages).toContainEqual({ type: "project.started", requestId: readId });
    expect(host.messages).not.toContainEqual({ type: "project.started", requestId: cancelledId });
    expect(
      host.messages.filter(
        (message) => message.type === "project.result" && message.requestId === cancelledId,
      ),
    ).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "MUST_NOT_WRITE.txt"))).toBe(false);
  }, 20_000);
  it("reports a real Projects command timeout separately from user cancellation", async () => {
    const host = new Host();
    const root = temp();
    const requestId = randomUUID();
    fs.writeFileSync(
      path.join(root, "timeout.cjs"),
      "const fs=require('node:fs');fs.writeFileSync('timeout-pid.txt',String(process.pid));setTimeout(()=>fs.writeFileSync('LATE_TIMEOUT_WRITE.txt','forbidden'),15000);setInterval(()=>{},1000);",
    );
    const running = host.project(
      root,
      "run_command",
      { command: `"${process.execPath}" timeout.cjs` },
      {
        requestId,
        timeoutMs: 3000,
        executionMode: "trusted_project",
        trustedExecution: { runId: requestId, projectId: "project_1", confirmedByUser: true },
      },
    );
    const timedOut = expect(running).rejects.toThrow(/timed out|timeout/i);
    await waitFor(() => fs.existsSync(path.join(root, "timeout-pid.txt")));
    const pid = Number(fs.readFileSync(path.join(root, "timeout-pid.txt"), "utf8"));
    await timedOut;
    expect(host.messages).toContainEqual(
      expect.objectContaining({
        type: "project.result",
        requestId,
        ok: false,
        timedOut: true,
        cancelled: false,
        interrupted: false,
      }),
    );
    await waitFor(() => !alive(pid));
    expect(fs.existsSync(path.join(root, "LATE_TIMEOUT_WRITE.txt"))).toBe(false);
  }, 20_000);
  it("denies malformed, protected, unknown, non-user and controlled shell project RPCs", async () => {
    const host = new Host();
    const root = temp();
    for (const file of [
      "../outside",
      "C:\\Windows\\win.ini",
      "\\\\server\\share",
      "file.txt:ads",
      ".env.local",
      ".git/config",
    ])
      await expect(host.project(root, "read_file", { path: file })).rejects.toThrow();
    await expect(
      host.project(root, "write_file", { path: "a", content: "bad", projectRoot: "/outside" }),
    ).rejects.toThrow();
    await expect(
      host.project(root, "open", {}, { userInitiated: false as unknown as true }),
    ).rejects.toThrow("main-validated");
    await expect(host.project(root, "unknown" as "open")).rejects.toThrow("Unknown project");
    await expect(
      host.project(root, "run_command", { command: "node -e \"console.log('forbidden')\"" }),
    ).rejects.toThrow("Shell is disabled");
    await expect(
      host.project(
        root,
        "run_command",
        { command: "node -e \"console.log('forbidden')\"" },
        {
          executionMode: "trusted_project",
          trustedExecution: { runId: "different", projectId: "project_1", confirmedByUser: true },
        },
      ),
    ).rejects.toThrow("bind");
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it("cancels a Projects build by requestId and responds only after its real process tree exits", async () => {
    const host = new Host();
    const root = temp();
    const requestId = randomUUID();
    const controller = new AbortController();
    fs.writeFileSync(
      path.join(root, "tree.cjs"),
      "const fs=require('node:fs');const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync('pids.json',JSON.stringify([process.pid,c.pid]));setInterval(()=>{},1000);",
    );
    const running = host.project(
      root,
      "run_command",
      { command: `"${process.execPath}" tree.cjs` },
      {
        requestId,
        executionMode: "trusted_project",
        trustedExecution: { runId: requestId, projectId: "project_1", confirmedByUser: true },
      },
      controller.signal,
    );
    const cancelled = expect(running).rejects.toMatchObject({ name: "AbortError" });
    await waitFor(() => fs.existsSync(path.join(root, "pids.json")));
    const pids = JSON.parse(fs.readFileSync(path.join(root, "pids.json"), "utf8")) as number[];
    controller.abort();
    await cancelled;
    await waitFor(() => pids.every((pid) => !alive(pid)));
    expect(host.messages).toContainEqual(
      expect.objectContaining({ type: "project.result", requestId, ok: false, cancelled: true }),
    );
  }, 20_000);
  it("requires exact ordinary Work write approval, executes once, and emits monotonic real events", async () => {
    const root = temp();
    const host = new Host();
    const provider = await new OfflineProvider([
      { tool: "write_file", input: { path: "approved.txt", content: "exact approved contents" } },
      { text: "Written" },
    ]).start();
    const runId = host.start(root, provider, { requireApprovalForWrites: false });
    const approval = await host.approval(runId);
    expect(fs.existsSync(path.join(root, "approved.txt"))).toBe(false);
    expect(approval.payload).toMatchObject({
      projectId: "project_1",
      payload: { path: "approved.txt", content: "exact approved contents" },
    });
    host.approve(approval);
    expect((await host.done(runId)).status).toBe("completed");
    expect(fs.readFileSync(path.join(root, "approved.txt"), "utf8")).toBe(
      "exact approved contents",
    );
    host.approve(approval);
    const events = host.messages
      .filter((message) => message.type === "event" && message.event.runId === runId)
      .map((message) => (message.type === "event" ? message.event : neverEvent()));
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
    expect(events.filter((event) => event.type === "file.created")).toHaveLength(1);
    expect(provider.failures).toEqual([]);
  }, 20_000);
  it("rejects an approved agent write if the file revision changes while approval is pending", async () => {
    const root = temp();
    const host = new Host();
    const original = "before approval\\n";
    const revision = createHash("sha256").update(original).digest("hex");
    const file = path.join(root, "approval-revision.txt");
    fs.writeFileSync(file, original);
    const provider = await new OfflineProvider([
      {
        tool: "write_file",
        input: {
          path: "approval-revision.txt",
          content: "agent overwrite\\n",
          expectedRevision: revision,
        },
      },
      { text: "The write was rejected because the file changed." },
    ]).start();
    const runId = host.start(root, provider);
    const approval = await host.approval(runId);
    expect(approval.payload.payload).toMatchObject({
      path: "approval-revision.txt",
      content: "agent overwrite\\n",
      expectedRevision: revision,
    });
    fs.writeFileSync(file, "external edit\\n");
    host.approve(approval);
    expect((await host.done(runId)).status).toBe("failed");
    expect(fs.readFileSync(file, "utf8")).toBe("external edit\\n");
    expect(host.messages).toContainEqual(
      expect.objectContaining({
        type: "event",
        event: expect.objectContaining({
          type: "tool.failed",
          payload: expect.objectContaining({
            toolName: "write_file",
            error: expect.stringContaining("REVISION_CONFLICT"),
          }),
        }),
      }),
    );
  });
  it.each(["single tool", "remaining tools"] as const)(
    "rejects ordinary Work write and stops the Run (%s)",
    async (scenario) => {
      const root = temp();
      const host = new Host();
      const write: ToolStep = {
        tool: "write_file",
        input: { path: "rejected.txt", content: "never" },
      };
      const provider = await new OfflineProvider([
        scenario === "single tool"
          ? write
          : {
              tools: [
                write,
                { tool: "list_files", input: {} },
                { tool: "write_file", input: { path: "remaining.txt", content: "never" } },
              ],
            },
        { text: "Must not request another model response" },
      ]).start();
      const runId = host.start(root, provider);
      const approval = await host.approval(runId);
      const { approvalId, toolCallId } = approval.payload;
      expect(approval.payload).toMatchObject({ toolName: "write_file", payload: write.input });
      expect(fs.existsSync(path.join(root, "rejected.txt"))).toBe(false);
      host.client.approve(String(approvalId), "reject");
      host.approve(approval);
      const result = await host.done(runId);
      expect(result).toMatchObject({ runId, status: "failed", requests: 1 });
      expect(result.errorMessage).toContain("Approval rejected");

      host.approve(approval);
      host.approve(approval);
      // A real child round trip and clean exit drain late/duplicate approvals before assertions.
      await expect(host.project(root, "list_files")).resolves.toMatchObject({ files: [] });
      await host.close();
      expect(host.child.exitCode).toBe(0);
      expect(fs.existsSync(path.join(root, "rejected.txt"))).toBe(false);
      expect(fs.existsSync(path.join(root, "remaining.txt"))).toBe(false);
      expect(fs.readdirSync(root)).toEqual([]);
      expect(provider.requests).toHaveLength(1);
      expect(provider.failures).toEqual([]);

      const events = host.messages
        .filter((message) => message.type === "event" && message.event.runId === runId)
        .map((message) => (message.type === "event" ? message.event : neverEvent()));
      expect(events.filter((event) => event.type === "approval.resolved")).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({ approvalId, toolCallId, decision: "reject" }),
        }),
      ]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "tool.failed",
          payload: expect.objectContaining({
            toolCallId,
            toolName: "write_file",
            error: expect.stringContaining("Approval rejected"),
          }),
        }),
      );
      expect(
        events.filter(
          (event) => event.type === "tool.completed" && event.payload.toolCallId === toolCallId,
        ),
      ).toEqual([]);
      expect(events.filter((event) => event.type === "tool.started")).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({ toolCallId }) }),
      ]);
      expect(
        events.filter((event) =>
          ["run.completed", "run.failed", "run.cancelled", "run.interrupted"].includes(event.type),
        ),
      ).toEqual([
        expect.objectContaining({
          type: "run.failed",
          payload: expect.objectContaining({ interrupted: false, requests: 1 }),
        }),
      ]);
      expect(
        events.some(
          (event) =>
            event.type === "run.cancelling" &&
            String(event.payload.reason).includes("Cancelled by user"),
        ),
      ).toBe(false);
      expect(events.at(-1)?.type).toBe("run.failed");
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
      expect(
        host.messages.filter(
          (message) =>
            (message.type === "done" && message.result.runId === runId) ||
            (message.type === "error" && message.runId === runId),
        ),
      ).toEqual([expect.objectContaining({ type: "done", result })]);
    },
  );
  it("cancels a waiting Work approval, revokes stale approval, then reports terminal", async () => {
    const root = temp();
    const host = new Host();
    const provider = await new OfflineProvider([
      { tool: "write_file", input: { path: "cancelled.txt", content: "never" } },
    ]).start();
    const runId = host.start(root, provider);
    const approval = await host.approval(runId);
    host.client.cancel(runId);
    const result = await host.done(runId);
    expect(result.status).toBe("cancelled");
    host.approve(approval);
    expect(fs.existsSync(path.join(root, "cancelled.txt"))).toBe(false);
    const types = host.messages
      .filter((message) => message.type === "event")
      .map((message) => (message.type === "event" ? message.event.type : ""));
    expect(types.indexOf("run.cancelling")).toBeGreaterThan(-1);
    expect(types.indexOf("run.cancelled")).toBeGreaterThan(types.indexOf("run.cancelling"));
  });
  it("does not advertise shell in controlled mode and refuses an invented shell call", async () => {
    const root = temp();
    const host = new Host();
    const provider = await new OfflineProvider([
      {
        tool: "run_command",
        input: { command: "node -e \"require('fs').writeFileSync('forbidden.txt','bad')\"" },
      },
      { text: "No shell" },
    ]).start();
    const runId = host.start(root, provider);
    expect((await host.done(runId)).status).toBe("failed");
    expect(host.messages).toContainEqual(
      expect.objectContaining({
        type: "event",
        event: expect.objectContaining({
          type: "tool.failed",
          payload: expect.objectContaining({ toolName: "run_command" }),
        }),
      }),
    );
    expect(
      (provider.requests[0]?.tools as Array<{ name: string }>).map((tool) => tool.name),
    ).not.toContain("run_command");
    expect(fs.existsSync(path.join(root, "forbidden.txt"))).toBe(false);
  });
  it("requires per-command approval even after explicit trusted Work authorization", async () => {
    const root = temp();
    const host = new Host();
    const runId = randomUUID();
    const provider = await new OfflineProvider([
      {
        tool: "run_command",
        input: { command: "node -e \"process.stdout.write('trusted-real')\"" },
      },
      { text: "Built" },
    ]).start();
    host.start(root, provider, {
      runId,
      executionMode: "trusted_project",
      trustedExecution: { runId, projectId: "project_1", confirmedByUser: true },
    });
    const approval = await host.approval(runId);
    host.approve(approval);
    expect((await host.done(runId)).status).toBe("completed");
    expect(host.messages).toContainEqual(
      expect.objectContaining({
        type: "event",
        event: expect.objectContaining({
          type: "tool.completed",
          payload: expect.objectContaining({
            output: expect.objectContaining({ stdout: "trusted-real", exitCode: 0 }),
          }),
        }),
      }),
    );
  }, 20_000);
  it.each(["maxSteps", "repeat", "tokenBudget", "duration"] as const)(
    "enforces the native loop %s limit and cleans up before terminal",
    async (kind) => {
      const root = temp();
      fs.writeFileSync(path.join(root, "read.txt"), "value");
      const host = new Host();
      const steps: Step[] =
        kind === "duration"
          ? [{ text: "partial", hold: true }]
          : kind === "tokenBudget"
            ? [{ text: "over-budget", usage: 50_000 }]
            : Array.from({ length: 6 }, () => ({ tool: "read_file", input: { path: "read.txt" } }));
      const provider = await new OfflineProvider(steps).start();
      const options =
        kind === "maxSteps"
          ? { maxSteps: 2 }
          : kind === "repeat"
            ? { maxRepeatedToolCalls: 2 }
            : kind === "duration"
              ? { maxDurationMs: 250 }
              : { tokenBudget: 10_000 };
      const runId = host.start(root, provider, options);
      const result = await host.done(runId);
      expect(result.status).toBe("failed");
      expect(result.errorMessage).toMatch(/maximum steps|Repeated|token budget|time limit/i);
      expect(provider.requests.length).toBeLessThanOrEqual(
        kind === "repeat" ? 3 : kind === "maxSteps" ? 2 : 1,
      );
    },
  );
  it("cancels real trusted Work shell descendants before run.cancelled", async () => {
    const root = temp();
    const host = new Host();
    const runId = randomUUID();
    fs.writeFileSync(
      path.join(root, "tree.cjs"),
      "const fs=require('node:fs');const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync('pids.json',JSON.stringify([process.pid,c.pid]));setInterval(()=>{},1000);",
    );
    const provider = await new OfflineProvider([
      { tool: "run_command", input: { command: `"${process.execPath}" tree.cjs` } },
    ]).start();
    host.start(root, provider, {
      runId,
      executionMode: "trusted_project",
      trustedExecution: { runId, projectId: "project_1", confirmedByUser: true },
    });
    const approval = await host.approval(runId);
    host.approve(approval);
    await waitFor(() => fs.existsSync(path.join(root, "pids.json")));
    const pids = JSON.parse(fs.readFileSync(path.join(root, "pids.json"), "utf8")) as number[];
    host.client.cancel(runId);
    expect((await host.done(runId)).status).toBe("cancelled");
    await waitFor(() => pids.every((pid) => !alive(pid)));
  }, 20_000);
  it("reports a crashed executor's active requests and runs for main to close as interrupted", async () => {
    const root = temp();
    const host = new Host();
    const provider = await new OfflineProvider([{ text: "partial", hold: true }]).start();
    let crash: { runIds: string[]; requestIds: string[] } | undefined;
    const observer = new WorkerRpcClient(host.child, {
      onCrash: (info) => {
        crash = info;
      },
    });
    const runId = randomUUID();
    observer.startRun({
      type: "start",
      runId,
      projectId: "project_1",
      projectRoot: root,
      providerId: "openai",
      modelId: "gpt-6-luna",
      apiKey: "offline-fixture-key",
      prompt: "Offline crash fixture",
      testProviderBaseURL: provider.url,
    });
    await waitFor(() => provider.requests.length === 1);
    host.child.kill();
    await waitFor(() => !!crash);
    expect(crash?.runIds).toEqual([runId]);
    observer.dispose();
  });
  it("denies test endpoints without the explicit host flag and denies non-loopback URLs with it", async () => {
    const root = temp();
    const provider = await new OfflineProvider([{ text: "never" }]).start();
    for (const [flag, url] of [
      [false, provider.url],
      [true, "https://example.test/v1"],
      [true, `${provider.url}?secret=1`],
    ] as const) {
      const host = new Host(flag);
      const runId = host.start(root, provider, { testProviderBaseURL: url });
      const message = await host.message((item) => item.type === "error" && item.runId === runId);
      expect(message.type).toBe("error");
    }
    expect(provider.requests).toEqual([]);
  });
});
function neverEvent(): never {
  throw new Error("Unexpected non-event");
}
