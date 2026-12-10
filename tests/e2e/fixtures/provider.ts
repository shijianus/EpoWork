import http from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { testKey } from "./desktop";

export type ProviderStep =
  | { tool: string; input: Record<string, unknown>; allowUnadvertised?: boolean }
  | { text: string; hold?: boolean; outputLimit?: boolean }
  | { status: 401 | 429 | 500; message: string };

// Deterministic, local Responses-protocol fixture. Only model output is controlled;
// IPC, persistence, approval decisions and project tools remain the real product.
export class OfflineProvider {
  private readonly plans = new Map<string, { steps: ProviderStep[]; next: number }>();
  readonly requests: Array<{ marker: string; body: Record<string, unknown> }> = [];
  readonly disconnected = new Set<string>();
  readonly errors: string[] = [];
  private readonly server = http.createServer((request, response) => {
    void this.respond(request, response).catch((error) => {
      this.errors.push(String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ error: { message: "Offline fixture failed" } }));
    });
  });
  url = "";

  plan(steps: ProviderStep[]): string {
    const marker = `offline-${randomUUID()}`;
    this.plans.set(marker, { steps, next: 0 });
    return `[${marker}]`;
  }

  async start(): Promise<void> {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("No loopback listener");
    this.url = `http://127.0.0.1:${address.port}/v1`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    );
  }

  private async respond(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      response.writeHead(404);
      response.end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${testKey}`) {
      throw new Error("Only the known offline fixture key may reach this listener");
    }
    let raw = "";
    for await (const chunk of request) {
      raw += String(chunk);
      if (raw.length > 1_000_000) throw new Error("Fixture request too large");
    }
    const body = JSON.parse(raw) as Record<string, unknown>;
    if (body.stream !== true) throw new Error("Expected the real streaming Responses adapter");
    const marker = raw.match(/offline-[0-9a-f-]{36}/)?.[0];
    const plan = marker ? this.plans.get(marker) : undefined;
    if (!marker || !plan) throw new Error("No explicit offline plan for this request");
    this.requests.push({ marker, body });
    const step = plan.steps[plan.next++];
    if (!step) throw new Error(`Unexpected extra provider call for ${marker}`);
    if ("status" in step) {
      response.writeHead(step.status, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: { message: step.message, type: "offline_fixture_error", code: "fixture" },
        }),
      );
      return;
    }
    response.on("close", () => this.disconnected.add(marker));
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    let sequence = 0;
    const emit = (type: string, data: Record<string, unknown>) =>
      response.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`,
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
    let output: Record<string, unknown>;
    if ("tool" in step) {
      const tools = body.tools as Array<{ name?: string }> | undefined;
      if (!step.allowUnadvertised && !tools?.some((tool) => tool.name === step.tool))
        throw new Error(`Real adapter did not advertise ${step.tool}`);
      const callId = `call_${randomUUID()}`;
      const input = JSON.stringify(step.input);
      const item = { id: itemId, type: "function_call", call_id: callId, name: step.tool };
      emit("response.output_item.added", {
        output_index: 0,
        item: { ...item, arguments: "", status: "in_progress" },
      });
      emit("response.function_call_arguments.delta", {
        output_index: 0,
        item_id: itemId,
        delta: input,
      });
      emit("response.function_call_arguments.done", {
        output_index: 0,
        item_id: itemId,
        arguments: input,
      });
      output = { ...item, arguments: input, status: "completed" };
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
      const midpoint = Math.max(1, Math.floor(step.text.length / 2));
      for (const delta of [step.text.slice(0, midpoint), step.text.slice(midpoint)].filter(
        Boolean,
      )) {
        emit("response.output_text.delta", {
          output_index: 0,
          item_id: itemId,
          content_index: 0,
          delta,
        });
      }
      if (step.hold) return; // The client must really cancel/disconnect this open stream.
      emit("response.output_text.done", {
        output_index: 0,
        item_id: itemId,
        content_index: 0,
        text: step.text,
      });
      output = {
        ...item,
        status: "completed",
        content: [{ type: "output_text", text: step.text, annotations: [] }],
      };
    }
    emit("response.output_item.done", { output_index: 0, item: output });
    const incomplete = "text" in step && step.outputLimit === true;
    emit(incomplete ? "response.incomplete" : "response.completed", {
      response: {
        ...base,
        status: incomplete ? "incomplete" : "completed",
        ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        output: [output],
        usage: {
          input_tokens: 12,
          output_tokens: 8,
          total_tokens: 20,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    });
    response.end();
  }
}
