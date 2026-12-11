import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import type { ProviderId } from "@ai-workspace/contracts";
import {
  AnthropicNativeAdapter,
  GoogleNativeAdapter,
  OpenAINativeAdapter,
  ProviderError,
  ProviderRegistry,
  jsonSchema,
  tool,
  type NativeProviderOptions,
  type NativeResponseId,
  type NormalizedStreamEvent,
  type ProviderStreamRequest,
} from "@ai-workspace/providers";
import {
  assertLiveTestUsage,
  createLiveTestFetch,
  isLiveProviderAuthorized,
  readLiveTestBudget,
} from "../../packages/providers/src/live-test-policy.js";

// Controlled loopback HTTP servers exercise the installed native SDKs. This is NOT
// live acceptance, and never uses environment credentials or public API endpoints.
const SECRET = "sk-protocol-sentinel-never-log-0123456789";
const models: Record<ProviderId, string> = {
  openai: "gpt-6.1-sol",
  anthropic: "claude-sonnet-5-5",
  google: "gemini-4-hydrogen",
};
const adapters = {
  openai: OpenAINativeAdapter,
  anthropic: AnthropicNativeAdapter,
  google: GoogleNativeAdapter,
};
const providers = ["openai", "anthropic", "google"] as const;
type Frame = Record<string, unknown>;

function sse(frames: Frame[]): string {
  return frames
    .map(
      (frame) =>
        `${typeof frame.type === "string" ? `event: ${frame.type}\n` : ""}data: ${JSON.stringify(frame)}\n\n`,
    )
    .join("");
}

function frames(provider: ProviderId, kind: "text" | "tool" | "partial" = "text"): Frame[] {
  const text = "Hello 你好";
  if (provider === "openai") {
    const output: Frame[] = [
      {
        type: "response.created",
        response: { id: "resp_local", created_at: 1, model: models.openai },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "reasoning", id: "rs_local" },
      },
      { type: "response.reasoning_summary_part.added", item_id: "rs_local", summary_index: 0 },
      {
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_local",
        summary_index: 0,
        delta: "Check the input.",
      },
      { type: "response.reasoning_summary_part.done", item_id: "rs_local", summary_index: 0 },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "reasoning", id: "rs_local", encrypted_content: "local-encrypted-reasoning" },
      },
    ];
    if (kind === "tool") {
      const item = {
        type: "function_call",
        id: "fc_local",
        call_id: "call_local",
        name: "lookup",
        arguments: "",
      };
      output.push(
        { type: "response.output_item.added", output_index: 1, item },
        {
          type: "response.function_call_arguments.delta",
          item_id: "fc_local",
          output_index: 1,
          delta: '{"city":',
        },
        {
          type: "response.function_call_arguments.delta",
          item_id: "fc_local",
          output_index: 1,
          delta: '"Taipei"}',
        },
        {
          type: "response.output_item.done",
          output_index: 1,
          item: { ...item, arguments: '{"city":"Taipei"}', status: "completed" },
        },
      );
    } else {
      output.push(
        {
          type: "response.output_item.added",
          output_index: 1,
          item: { type: "message", id: "msg_local", role: "assistant", content: [] },
        },
        {
          type: "response.output_text.delta",
          item_id: "msg_local",
          output_index: 1,
          content_index: 0,
          delta: text,
        },
      );
      if (kind === "partial") return output;
      output.push(
        {
          type: "response.output_text.done",
          item_id: "msg_local",
          output_index: 1,
          content_index: 0,
          text,
        },
        {
          type: "response.output_item.done",
          output_index: 1,
          item: { type: "message", id: "msg_local" },
        },
      );
    }
    output.push({
      type: "response.completed",
      response: {
        id: "resp_local",
        usage: {
          input_tokens: 12,
          output_tokens: 5,
          output_tokens_details: { reasoning_tokens: 2 },
        },
      },
    });
    return output;
  }
  if (provider === "anthropic") {
    const output: Frame[] = [
      {
        type: "message_start",
        message: {
          id: "msg_local",
          role: "assistant",
          model: models.anthropic,
          content: [],
          usage: { input_tokens: 12, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Check the input." },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "local-thinking-signature" },
      },
      { type: "content_block_stop", index: 0 },
    ];
    if (kind === "tool") {
      output.push(
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "call_local", name: "lookup", input: {} },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"city":' },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '"Taipei"}' },
        },
      );
    } else {
      output.push(
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text } },
      );
      if (kind === "partial") return output;
    }
    output.push(
      { type: "content_block_stop", index: 1 },
      {
        type: "message_delta",
        delta: { stop_reason: kind === "tool" ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 5, output_tokens_details: { thinking_tokens: 2 } },
      },
      { type: "message_stop" },
    );
    return output;
  }
  const output: Frame[] = [
    {
      candidates: [
        {
          index: 0,
          content: {
            role: "model",
            parts: [
              {
                text: "Check the input.",
                thought: true,
                thoughtSignature: "local-thought-signature",
              },
            ],
          },
        },
      ],
    },
    {
      candidates: [
        {
          index: 0,
          content: {
            role: "model",
            parts:
              kind === "tool"
                ? [
                    {
                      functionCall: { id: "call_local", name: "lookup", args: { city: "Taipei" } },
                      thoughtSignature: "local-tool-signature",
                    },
                  ]
                : [{ text }],
          },
        },
      ],
    },
  ];
  if (kind !== "partial")
    output.push({
      candidates: [{ index: 0, finishReason: "STOP" }],
      usageMetadata: {
        promptTokenCount: 12,
        candidatesTokenCount: 3,
        thoughtsTokenCount: 2,
        totalTokenCount: 17,
      },
    });
  return output;
}

function nativeUsage(provider: ProviderId, data: Frame[]): Record<string, unknown> {
  return provider === "openai"
    ? (data.at(-1)!.response as { usage: Record<string, unknown> }).usage
    : provider === "anthropic"
      ? (data.at(-2)!.usage as Record<string, unknown>)
      : (data.at(-1)!.usageMetadata as Record<string, unknown>);
}

function nativeError(provider: ProviderId): Frame[] {
  if (provider === "openai")
    return [
      { type: "error", code: "server_error", message: SECRET, param: null, sequence_number: 100 },
    ];
  if (provider === "anthropic")
    return [{ type: "error", error: { type: "overloaded_error", message: SECRET } }];
  return [{ error: { code: 503, message: SECRET, status: "UNAVAILABLE" } }];
}

function send(res: ServerResponse, data: Frame[]): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  // Split inside a multibyte code point as well as JSON/event boundaries.
  const buffer = Buffer.from(sse(data));
  const index = buffer.indexOf(Buffer.from("你"));
  const split = index >= 0 ? index + 1 : Math.floor(buffer.length / 2);
  res.write(buffer.subarray(0, split));
  setImmediate(() => res.end(buffer.subarray(split)));
}

type Recorded = { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> };
type Fixture = {
  registry: ProviderRegistry;
  requests: Recorded[];
  options: NativeProviderOptions;
  respond: (request: Recorded, response: ServerResponse, attempt: number) => void;
  closed: number;
};
async function local(
  provider: ProviderId,
  test: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const requests: Recorded[] = [];
  const fixture = {} as Fixture;
  fixture.closed = 0;
  fixture.requests = requests;
  fixture.respond = (_request, response) => send(response, frames(provider));
  const server = createServer(async (request, response) => {
    response.on("close", () => {
      if (!response.writableEnded) fixture.closed++;
    });
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const record = {
      url: request.url ?? "",
      headers: request.headers,
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
    requests.push(record);
    fixture.respond(record, response, requests.length);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fixture.options = {
    baseURL: `${origin}/${provider === "google" ? "v1beta" : "v1"}`,
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== origin) throw new Error("Offline fixture blocked non-loopback egress");
      return globalThis.fetch(input, { ...init, redirect: "error" });
    },
  };
  fixture.registry = new ProviderRegistry([new adapters[provider](fixture.options)]);
  try {
    await test(fixture);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

const request = (
  providerId: ProviderId,
  overrides: Partial<ProviderStreamRequest> = {},
): ProviderStreamRequest => ({
  modelId: models[providerId],
  apiKey: SECRET,
  systemPrompt: "Be concise.",
  messages: [
    { role: "user", content: "First question" },
    { role: "assistant", content: "First answer" },
    { role: "user", content: "Second question" },
  ],
  reasoningEffort: "low",
  temperature: 0.7,
  maxTokens: 128,
  timeoutMs: 3000,
  ...overrides,
});
async function collect(
  registry: ProviderRegistry,
  provider: ProviderId,
  overrides: Partial<ProviderStreamRequest> = {},
): Promise<NormalizedStreamEvent[]> {
  return await Array.fromAsync(registry.streamChat(provider, request(provider, overrides)));
}

for (const provider of providers) {
  describe(`${provider}: offline native HTTP protocol (not live acceptance)`, () => {
    it("streams fragmented UTF-8, maps reasoning/usage, and serializes system + multi-turn history + parameters", async () => {
      await local(provider, async (fixture) => {
        const result = await collect(fixture.registry, provider);
        expect(
          result
            .filter((ev) => ev.type === "text-delta")
            .map((ev) => ev.delta)
            .join(""),
        ).toBe("Hello 你好");
        expect(result).toContainEqual({ type: "reasoning-delta", delta: "Check the input." });
        expect(result.at(-1)).toEqual({
          type: "finish",
          finishReason: "stop",
          usage: { state: "KNOWN", inputTokens: 12, outputTokens: 5, reasoningTokens: 2 },
        });
        expect(fixture.requests).toHaveLength(1);
        const wire = fixture.requests[0]!;
        expect(
          wire.headers[
            provider === "openai"
              ? "authorization"
              : provider === "anthropic"
                ? "x-api-key"
                : "x-goog-api-key"
          ],
        ).toBe(provider === "openai" ? `Bearer ${SECRET}` : SECRET);
        expect(wire.headers["content-type"]).toContain("application/json");
        expect(JSON.stringify(wire.body)).toContain("First question");
        expect(JSON.stringify(wire.body)).toContain("First answer");
        expect(JSON.stringify(wire.body)).toContain("Second question");
        expect(JSON.stringify(wire.body)).toContain("Be concise.");
        if (provider === "openai") {
          expect(wire.url).toBe("/v1/responses");
          expect(wire.body).toMatchObject({
            model: models.openai,
            stream: true,
            store: false,
            max_output_tokens: 128,
            reasoning: { effort: "low" },
          });
          expect(wire.body).not.toHaveProperty("temperature");
          expect(wire.body.input).toEqual(
            expect.arrayContaining([
              { role: "user", content: [{ type: "input_text", text: "First question" }] },
            ]),
          );
        } else if (provider === "anthropic") {
          expect(wire.url).toBe("/v1/messages");
          expect(wire.headers["anthropic-version"]).toBe("2023-06-01");
          expect(wire.body).toMatchObject({
            model: models.anthropic,
            stream: true,
            max_tokens: 128,
            output_config: { effort: "low" },
          });
          expect(wire.body).not.toHaveProperty("temperature");
          expect(wire.body.messages).toMatchObject([
            { role: "user" },
            { role: "assistant" },
            { role: "user" },
          ]);
        } else {
          expect(wire.url).toBe(`/v1beta/models/${models.google}:streamGenerateContent?alt=sse`);
          expect(wire.body).toMatchObject({
            generationConfig: {
              maxOutputTokens: 128,
              temperature: 0.7,
              thinkingConfig: { thinkingLevel: "low", includeThoughts: true },
            },
            contents: [{ role: "user" }, { role: "model" }, { role: "user" }],
          });
        }
      });
    });

    it("observes real request and response IDs independently without generated fallback IDs", async () => {
      await local(provider, async (fixture) => {
        const identities: NativeResponseId[] = [];
        const responseId =
          provider === "openai"
            ? "resp_local"
            : provider === "anthropic"
              ? "msg_local"
              : "_response-local:1";
        fixture.respond = (_wire, response) => {
          if (provider !== "google")
            response.setHeader(provider === "openai" ? "x-request-id" : "request-id", "req_local");
          const data = frames(provider);
          if (provider === "google") data[0]!.responseId = responseId;
          send(response, data);
        };
        let dispatchId: string | undefined;
        await collect(fixture.registry, provider, {
          onResponseId: (id) => identities.push(id),
          onDispatch: (dispatch) => {
            dispatchId = dispatch.dispatchId;
          },
        });
        expect(dispatchId).toMatch(/^dsp_/);
        expect(identities).toEqual([
          ...(provider === "google"
            ? []
            : [{ providerId: provider, kind: "request", id: "req_local", dispatchId }]),
          { providerId: provider, kind: "response", id: responseId, dispatchId },
        ]);
        if (provider === "google") {
          identities.length = 0;
          fixture.respond = (_wire, response) => send(response, frames(provider));
          await collect(fixture.registry, provider, { onResponseId: (id) => identities.push(id) });
          expect(identities).toEqual([]);
        }
      });
    });

    it("accepts explicitly reported zero token counts as known usage", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => {
          const data = frames(provider);
          const usage = nativeUsage(provider, data);
          if (provider === "google") {
            Object.assign(usage, {
              promptTokenCount: 0,
              candidatesTokenCount: 0,
              thoughtsTokenCount: 0,
              totalTokenCount: 0,
            });
          } else {
            Object.assign(usage, {
              input_tokens: 0,
              output_tokens: 0,
              output_tokens_details:
                provider === "openai" ? { reasoning_tokens: 0 } : { thinking_tokens: 0 },
            });
            if (provider === "anthropic")
              (data[0]!.message as { usage: Record<string, unknown> }).usage.input_tokens = 0;
          }
          send(response, data);
        };
        expect((await collect(fixture.registry, provider)).at(-1)).toMatchObject({
          type: "finish",
          usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
        });
      });
    });

    if (provider === "google") {
      it("preserves raw partial counters on interrupted completion without SDK zero filling", async () => {
        await local(provider, async (fixture) => {
          fixture.respond = (_wire, response) => {
            const data = frames(provider, "partial");
            const last = data.at(-1);
            if (!last) throw new Error("Missing offline frame");
            last.usageMetadata = { promptTokenCount: 12, totalTokenCount: 12 };
            send(response, data);
          };
          await expect(collect(fixture.registry, provider)).rejects.toMatchObject({
            code: "PROVIDER_STREAM_INCOMPLETE",
            usage: { state: "PARTIAL", inputTokens: 12 },
            dispatches: [{ providerId: "google", usage: { state: "PARTIAL", inputTokens: 12 } }],
          });
          expect(fixture.requests).toHaveLength(1);
        });
      });
    }
    if (provider === "openai") {
      it("rejects invalid cache-write details without losing the validated main counters", async () => {
        await local(provider, async (fixture) => {
          fixture.respond = (_wire, response) => {
            const data = frames(provider);
            nativeUsage(provider, data).input_tokens_details = {
              cached_tokens: 4,
              cache_write_tokens: 9,
            };
            send(response, data);
          };
          await expect(collect(fixture.registry, provider)).rejects.toMatchObject({
            code: "PROVIDER_USAGE_UNAVAILABLE",
            usage: { state: "INVALID", inputTokens: 12, outputTokens: 5 },
          });
          expect(fixture.requests).toHaveLength(1);
        });
      });
    }

    it("keeps native maximum-output completion distinct from transport interruption", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => {
          const data = frames(provider);
          if (provider === "openai") {
            data.at(-1)!.type = "response.incomplete";
            (data.at(-1)!.response as Record<string, unknown>).incomplete_details = {
              reason: "max_output_tokens",
            };
          } else if (provider === "anthropic") {
            (data.at(-2)!.delta as Record<string, unknown>).stop_reason = "max_tokens";
          } else {
            (data.at(-1)!.candidates as Frame[])[0]!.finishReason = "MAX_TOKENS";
          }
          send(response, data);
        };
        expect((await collect(fixture.registry, provider)).at(-1)).toMatchObject({
          type: "finish",
          finishReason: "length",
          usage: { inputTokens: 12, outputTokens: 5 },
        });
        expect(fixture.requests).toHaveLength(1);
      });
    });

    it("honors an explicit upstream x-should-retry refusal", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => {
          response.writeHead(503, {
            "content-type": "application/json",
            "x-should-retry": "false",
          });
          response.end(JSON.stringify({ error: { type: "api_error", message: SECRET } }));
        };
        await expect(collect(fixture.registry, provider)).rejects.toMatchObject({
          statusCode: 503,
        });
        expect(fixture.requests).toHaveLength(1);
      });
    });

    it.each(["input", "output", "reasoning"] as const)(
      "rejects negative %s native usage before successful completion",
      async (field) => {
        await local(provider, async (fixture) => {
          fixture.respond = (_wire, response) => {
            const data = frames(provider);
            const usage = nativeUsage(provider, data);
            if (field === "reasoning") {
              if (provider === "google") usage.thoughtsTokenCount = -1;
              else
                usage.output_tokens_details =
                  provider === "openai" ? { reasoning_tokens: -1 } : { thinking_tokens: -1 };
            } else {
              usage[
                provider === "google"
                  ? field === "input"
                    ? "promptTokenCount"
                    : "candidatesTokenCount"
                  : `${field}_tokens`
              ] = -1;
            }
            send(response, data);
          };
          await expect(collect(fixture.registry, provider)).rejects.toMatchObject({
            code: "PROVIDER_USAGE_UNAVAILABLE",
          });
          expect(fixture.requests).toHaveLength(1);
        });
      },
    );

    it("executes a tool once, sends native tool result/signature into the next model turn, and sums step usage", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response, attempt) =>
          send(response, frames(provider, attempt === 1 ? "tool" : "text"));
        const execute = vi.fn(async ({ city }: { city: string }) => ({ city, weather: "sunny" }));
        const result = await collect(fixture.registry, provider, {
          tools: {
            lookup: tool({
              description: "Look up weather",
              inputSchema: jsonSchema<{ city: string }>({
                type: "object",
                properties: { city: { type: "string" } },
                required: ["city"],
                additionalProperties: false,
              }),
              execute,
            }),
          },
        });
        expect(execute).toHaveBeenCalledExactlyOnceWith({ city: "Taipei" }, expect.anything());
        expect(result).toContainEqual(
          expect.objectContaining({
            type: "tool-call",
            toolName: "lookup",
            input: { city: "Taipei" },
          }),
        );
        expect(result).toContainEqual(
          expect.objectContaining({
            type: "tool-result",
            toolName: "lookup",
            output: { city: "Taipei", weather: "sunny" },
          }),
        );
        expect(result.at(-1)).toMatchObject({
          type: "finish",
          usage: { inputTokens: 24, outputTokens: 10, reasoningTokens: 4 },
        });
        expect(fixture.requests).toHaveLength(2);
        const second = fixture.requests[1]!.body;
        expect(JSON.stringify(fixture.requests[0]!.body.tools)).toContain("lookup");
        if (provider === "openai") {
          expect(second.input).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: "function_call",
                call_id: "call_local",
                name: "lookup",
              }),
              expect.objectContaining({
                type: "function_call_output",
                call_id: "call_local",
                output: JSON.stringify({ city: "Taipei", weather: "sunny" }),
              }),
            ]),
          );
          expect(JSON.stringify(second)).toContain("local-encrypted-reasoning");
        } else if (provider === "anthropic") {
          expect(JSON.stringify(second.messages)).toContain('"type":"tool_result"');
          expect(JSON.stringify(second.messages)).toContain('"tool_use_id":"call_local"');
          expect(JSON.stringify(second.messages)).toContain("local-thinking-signature");
        } else {
          expect(JSON.stringify(second.contents)).toContain('"functionResponse"');
          expect(JSON.stringify(second.contents)).toContain('"name":"lookup"');
          expect(JSON.stringify(second.contents)).toContain("local-tool-signature");
        }
        expect(JSON.stringify(second)).toContain("sunny");
      });
    });

    for (const status of [401, 403, 400, 429, 500, 502, 503, 504, 529]) {
      it(`HTTP ${status}: finite retry ownership and secret-free thrown error/logs`, async () => {
        await local(provider, async (fixture) => {
          fixture.respond = (_wire, response) => {
            response.writeHead(status, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                error: {
                  type: "api_error",
                  message: `Bearer ${SECRET}`,
                  code: status,
                  status: "UNAVAILABLE",
                },
              }),
            );
          };
          const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
          let failure: unknown;
          let logged: unknown[] = [];
          try {
            await collect(fixture.registry, provider);
          } catch (error) {
            failure = error;
          } finally {
            logged = [...consoleError.mock.calls];
            consoleError.mockRestore();
          }
          expect(failure).toBeInstanceOf(ProviderError);
          expect(failure).toMatchObject({
            name: "ProviderError",
            statusCode: status,
            code: "PROVIDER_HTTP_ERROR",
          });
          expect(
            `${String(failure)} ${JSON.stringify(failure)} ${(failure as Error).stack}`,
          ).not.toContain(SECRET);
          expect(failure).not.toHaveProperty("cause");
          expect(fixture.requests).toHaveLength(
            [429, 500, 502, 503, 504, 529].includes(status) ? 3 : 1,
          );
          expect(logged).toEqual([]);
        });
      }, 7000);
    }

    it("honors upstream Retry-After within the total deadline without a second HTTP attempt", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => {
          response.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
          response.end(JSON.stringify({ error: { type: "rate_limit_error", message: SECRET } }));
        };
        await expect(collect(fixture.registry, provider, { timeoutMs: 100 })).rejects.toMatchObject(
          {
            name: "TimeoutError",
            code: "PROVIDER_TIMEOUT",
          },
        );
        expect(fixture.requests).toHaveLength(1);
      });
    });

    if (provider !== "google") {
      it("does not retry native credit or spend-cap HTTP 429 errors", async () => {
        await local(provider, async (fixture) => {
          fixture.respond = (_wire, response) => {
            response.writeHead(429, { "content-type": "application/json" });
            response.end(
              JSON.stringify(
                provider === "openai"
                  ? {
                      error: {
                        type: "insufficient_quota",
                        code: "credit_balance_exhausted",
                        message: SECRET,
                      },
                    }
                  : {
                      type: "error",
                      error: {
                        type: "rate_limit_error",
                        message: SECRET,
                        details: { error_code: "enforced_spend_limit_reached" },
                      },
                    },
              ),
            );
          };
          await expect(collect(fixture.registry, provider)).rejects.toMatchObject({
            statusCode: 429,
          });
          expect(fixture.requests).toHaveLength(1);
        });
      });
    }

    it("recovers on a transient HTTP error before output without duplicate text", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response, attempt) => {
          if (attempt === 1) {
            response.writeHead(503, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message: "temporary" } }));
          } else send(response, frames(provider));
        };
        const result = await collect(fixture.registry, provider);
        expect(fixture.requests).toHaveLength(2);
        expect(
          result
            .filter((ev) => ev.type === "text-delta")
            .map((ev) => ev.delta)
            .join(""),
        ).toBe("Hello 你好");
      });
    });

    it("rejects a stream that reaches EOF without a native terminal event", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => send(response, frames(provider, "partial"));
        const received: NormalizedStreamEvent[] = [];
        await expect(
          (async () => {
            for await (const event of fixture.registry.streamChat(provider, request(provider)))
              received.push(event);
          })(),
        ).rejects.toBeInstanceOf(ProviderError);
        expect(received.some((event) => event.type === "text-delta")).toBe(true);
        expect(received.some((event) => event.type === "finish")).toBe(false);
        expect(fixture.requests).toHaveLength(1);
      });
    });

    it.each(["input", "output", "all"] as const)(
      "rejects missing %s usage rather than recording zero success",
      async (missing) => {
        await local(provider, async (fixture) => {
          fixture.respond = (_wire, response) => {
            const data = frames(provider);
            const usage =
              provider === "openai"
                ? (data.at(-1)!.response as { usage: Record<string, unknown> }).usage
                : provider === "anthropic"
                  ? (data.at(-2)!.usage as Record<string, unknown>)
                  : (data.at(-1)!.usageMetadata as Record<string, unknown>);
            if (provider === "anthropic" && missing !== "output") {
              const startUsage = (data[0]!.message as { usage: Record<string, unknown> }).usage;
              delete startUsage.input_tokens;
            }
            if (missing !== "output")
              delete usage[provider === "google" ? "promptTokenCount" : "input_tokens"];
            if (missing !== "input") {
              delete usage[provider === "google" ? "candidatesTokenCount" : "output_tokens"];
              if (provider === "google") delete usage.thoughtsTokenCount;
            }
            send(response, data);
          };
          const received: NormalizedStreamEvent[] = [];
          await expect(
            (async () => {
              for await (const event of fixture.registry.streamChat(provider, request(provider)))
                received.push(event);
            })(),
          ).rejects.toMatchObject(
            provider === "google"
              ? { code: "PROVIDER_USAGE_UNAVAILABLE", message: `${provider} usage unavailable` }
              : { code: "PROVIDER_ERROR" },
          );
          // A missing required message_start count is rejected before Claude can deliver text.
          if (provider !== "anthropic" || missing === "output")
            expect(received.some((event) => event.type === "text-delta")).toBe(true);
          expect(received.some((event) => event.type === "finish")).toBe(false);
          expect(fixture.requests).toHaveLength(1);
        });
      },
    );

    const reasoningModels =
      provider === "openai"
        ? ["gpt-6.1-terra", "gpt-6-luna"]
        : provider === "google"
          ? ["gemini-3.5-flash-lite"]
          : [];
    for (const modelId of reasoningModels) {
      it.each(["low", "medium", "high"] as const)(
        `${modelId}: serializes verified reasoning %s on the installed SDK`,
        async (reasoningEffort) => {
          await local(provider, async (fixture) => {
            await collect(fixture.registry, provider, { modelId, reasoningEffort });
            const body = fixture.requests[0]!.body;
            if (provider === "openai")
              expect(body).toMatchObject({
                model: modelId,
                reasoning: { effort: reasoningEffort },
              });
            else {
              expect(fixture.requests[0]!.url).toContain(
                `/models/${modelId}:streamGenerateContent`,
              );
              expect(body).toMatchObject({
                generationConfig: { thinkingConfig: { thinkingLevel: reasoningEffort } },
              });
            }
            expect(fixture.requests).toHaveLength(1);
          });
        },
      );
    }

    it("does not retry an in-stream error after partial output", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) =>
          send(response, [...frames(provider, "partial"), ...nativeError(provider)]);
        const received: NormalizedStreamEvent[] = [];
        await expect(
          (async () => {
            for await (const event of fixture.registry.streamChat(provider, request(provider)))
              received.push(event);
          })(),
        ).rejects.toThrow(ProviderError);
        expect(fixture.requests).toHaveLength(1);
        expect(received.some((event) => event.type === "text-delta")).toBe(true);
        expect(received.some((event) => event.type === "finish")).toBe(false);
      });
    });

    it("never replays an executed tool when the following HTTP request fails", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response, attempt) => {
          if (attempt === 1) send(response, frames(provider, "tool"));
          else {
            response.writeHead(503, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message: SECRET } }));
          }
        };
        const execute = vi.fn(async () => "done");
        await expect(
          collect(fixture.registry, provider, {
            tools: {
              lookup: tool({
                inputSchema: jsonSchema<{ city: string }>({
                  type: "object",
                  properties: { city: { type: "string" } },
                  required: ["city"],
                  additionalProperties: false,
                }),
                execute,
              }),
            },
          }),
        ).rejects.toMatchObject({ statusCode: 503 });
        expect(execute).toHaveBeenCalledTimes(1);
        expect(fixture.requests).toHaveLength(2);
      });
    });

    it("aborts before opening a socket", async () => {
      await local(provider, async (fixture) => {
        const controller = new AbortController();
        controller.abort(new Error(SECRET));
        await expect(
          collect(fixture.registry, provider, { signal: controller.signal }),
        ).rejects.toMatchObject({ name: "AbortError", code: "PROVIDER_ABORTED" });
        expect(fixture.requests).toHaveLength(0);
      });
    });

    it("aborts an active stream, keeps partial output, and closes the upstream socket", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(sse(frames(provider, "partial")));
        };
        const controller = new AbortController();
        const received: NormalizedStreamEvent[] = [];
        await expect(
          (async () => {
            for await (const event of fixture.registry.streamChat(
              provider,
              request(provider, { signal: controller.signal }),
            )) {
              received.push(event);
              if (event.type === "text-delta") controller.abort(new Error(SECRET));
            }
          })(),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(received.some((event) => event.type === "finish")).toBe(false);
        expect(fixture.requests).toHaveLength(1);
        await vi.waitFor(() => expect(fixture.closed).toBe(1));
      });
    });

    for (const stage of ["headers", "body"] as const) {
      it(`enforces total deadline while waiting for ${stage}, without retrying the expired request`, async () => {
        await local(provider, async (fixture) => {
          fixture.respond = (_wire, response) => {
            if (stage === "body") {
              response.writeHead(200, { "content-type": "text/event-stream" });
              response.flushHeaders();
            }
          };
          await expect(
            collect(fixture.registry, provider, { timeoutMs: 100 }),
          ).rejects.toMatchObject({ name: "TimeoutError", code: "PROVIDER_TIMEOUT" });
          expect(fixture.requests).toHaveLength(1);
          await vi.waitFor(() => expect(fixture.closed).toBe(1));
        });
      });
    }

    it("interrupts retry backoff on cancellation", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => {
          response.writeHead(429, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "throttled" } }));
        };
        const controller = new AbortController();
        const result = collect(fixture.registry, provider, { signal: controller.signal });
        await vi.waitFor(() => expect(fixture.requests).toHaveLength(1));
        controller.abort();
        await expect(result).rejects.toMatchObject({ name: "AbortError" });
        expect(fixture.requests).toHaveLength(1);
      });
    });

    it("can disable every retry and bound tool model requests to one", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => send(response, frames(provider, "tool"));
        const execute = vi.fn(async () => "done");
        await collect(fixture.registry, provider, {
          maxSteps: 1,
          maxRetries: 0,
          tools: {
            lookup: tool({
              inputSchema: jsonSchema<{ city: string }>({
                type: "object",
                properties: { city: { type: "string" } },
                required: ["city"],
                additionalProperties: false,
              }),
              execute,
            }),
          },
        });
        expect(execute).toHaveBeenCalledTimes(1);
        expect(fixture.requests).toHaveLength(1);
      });
    });

    it("lists native model IDs using the same injected endpoint and auth", async () => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify(
              provider === "google"
                ? { models: [{ name: `models/${models[provider]}` }] }
                : { data: [{ id: models[provider] }], has_more: false },
            ),
          );
        };
        expect(await fixture.registry.get(provider).listRemoteModels!(SECRET)).toEqual([
          models[provider],
        ]);
        expect(fixture.requests[0]!.url).toBe(
          provider === "google" ? "/v1beta/models" : "/v1/models",
        );
      });
    });

    it.each([
      { modelId: "unverified-not-a-model" },
      { modelId: models[provider === "openai" ? "anthropic" : "openai"] },
      { reasoningEffort: "max" },
      { maxTokens: 0 },
      { maxTokens: 9999999 },
      { maxTokens: 1.5 },
      { temperature: NaN },
      { temperature: 3 },
      { timeoutMs: 0 },
      { maxRetries: 3 },
      { maxSteps: 6 },
    ])("rejects invalid model/options before HTTP: %j", async (invalid) => {
      await local(provider, async (fixture) => {
        await expect(
          collect(fixture.registry, provider, invalid as Partial<ProviderStreamRequest>),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(fixture.requests).toHaveLength(0);
      });
    });
  });
}

describe("native cache accounting and bounded synchronous requests", () => {
  it("includes Claude cache input and uses the final cumulative message delta once", async () => {
    await local("anthropic", async (fixture) => {
      fixture.respond = (_wire, response) => {
        const data = frames("anthropic");
        Object.assign((data[0]!.message as { usage: Record<string, unknown> }).usage, {
          cache_creation_input_tokens: 20,
          cache_read_input_tokens: 10,
        });
        data.splice(data.length - 2, 0, {
          type: "message_delta",
          delta: { stop_reason: null },
          usage: { output_tokens: 3 },
        });
        send(response, data);
      };
      expect((await collect(fixture.registry, "anthropic")).at(-1)).toMatchObject({
        type: "finish",
        usage: { inputTokens: 42, outputTokens: 5, reasoningTokens: 2 },
      });
    });
  });

  it.each(["cache_creation_input_tokens", "cache_read_input_tokens"])(
    "rejects Claude negative %s even when normalized input is positive",
    async (field) => {
      await local("anthropic", async (fixture) => {
        fixture.respond = (_wire, response) => {
          const data = frames("anthropic");
          Object.assign(nativeUsage("anthropic", data), { input_tokens: 20, [field]: -8 });
          send(response, data);
        };
        await expect(collect(fixture.registry, "anthropic")).rejects.toMatchObject({
          code: "PROVIDER_USAGE_UNAVAILABLE",
        });
        expect(fixture.requests).toHaveLength(1);
      });
    },
  );

  it("refuses unexposed Claude advisor billing rather than ignoring its tokens", async () => {
    await local("anthropic", async (fixture) => {
      fixture.respond = (_wire, response) => {
        const data = frames("anthropic");
        nativeUsage("anthropic", data).iterations = [
          { type: "advisor_message", model: "claude-opus-5-5", input_tokens: 4, output_tokens: 4 },
        ];
        send(response, data);
      };
      await expect(collect(fixture.registry, "anthropic")).rejects.toMatchObject({
        code: "PROVIDER_USAGE_UNAVAILABLE",
      });
      expect(fixture.requests).toHaveLength(1);
    });
  });

  it("includes Gemini tool-use prompt tokens and thinking without counting cached prompt twice", async () => {
    await local("google", async (fixture) => {
      fixture.respond = (_wire, response) => {
        const data = frames("google");
        Object.assign(nativeUsage("google", data), {
          toolUsePromptTokenCount: 4,
          cachedContentTokenCount: 10,
          totalTokenCount: 21,
        });
        send(response, data);
      };
      expect((await collect(fixture.registry, "google")).at(-1)).toMatchObject({
        type: "finish",
        usage: { inputTokens: 16, outputTokens: 5, reasoningTokens: 2 },
      });
    });
  });

  it.each(["openai", "google"] as const)(
    "rejects inconsistent %s native total counts",
    async (provider) => {
      await local(provider, async (fixture) => {
        fixture.respond = (_wire, response) => {
          const data = frames(provider);
          nativeUsage(provider, data)[provider === "openai" ? "total_tokens" : "totalTokenCount"] =
            1;
          send(response, data);
        };
        await expect(collect(fixture.registry, provider)).rejects.toMatchObject({
          code: "PROVIDER_USAGE_UNAVAILABLE",
        });
        expect(fixture.requests).toHaveLength(1);
      });
    },
  );

  it("blocks Gemini SDK long-decode continuation before a second HTTP request", async () => {
    await local("google", async (fixture) => {
      fixture.respond = (_wire, response) => {
        const data = frames("google");
        Object.assign((data.at(-1)!.candidates as Frame[])[0]!, {
          finishReason: "CONTINUATION",
          continuationToken: "local-opaque-token",
        });
        send(response, data);
      };
      await expect(
        collect(fixture.registry, "google", { maxSteps: 1, maxRetries: 0 }),
      ).rejects.toMatchObject({ code: "PROVIDER_STREAM_INCOMPLETE" });
      expect(fixture.requests).toHaveLength(1);
    });
  });

  it.each([
    ["openai", { error: { code: "organization_spend_limit_exceeded", message: SECRET } }],
    [
      "anthropic",
      {
        type: "error",
        error: {
          type: "rate_limit_error",
          details: { error_code: "contract_spend_limit_reached" },
          message: SECRET,
        },
      },
    ],
  ] as const)("does not retry the documented %s spend refusal", async (provider, body) => {
    await local(provider, async (fixture) => {
      fixture.respond = (_wire, response) => {
        response.writeHead(429, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      await expect(collect(fixture.registry, provider)).rejects.toMatchObject({
        code: "PROVIDER_QUOTA_EXHAUSTED",
        statusCode: 429,
      });
      expect(fixture.requests).toHaveLength(1);
    });
  });
});

describe("live authorization and hard request budgets (offline policy checks)", () => {
  const grant = {
    version: 1,
    id: "offline_native_grant",
    providerId: "openai",
    modelId: "gpt-6.1-sol",
    projectId: "native_policy_project",
    conversationId: "native_policy_conversation",
    approvedBy: "offline-fixture",
    approvedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    maxRequests: 1,
    maxInputTokens: 256,
    maxOutputTokens: 32,
    maxTotalTokens: 288,
    maxAgentToolRounds: 0,
    maxDurationMs: 15_000,
    retryPolicy: "NO_AUTOMATIC_RETRIES",
    cost: {
      currency: "USD",
      approvedAmount: 0.01,
      limitation: "USER_MANAGED_PROVIDER_BILLING_NOT_A_HARD_CAP",
      acknowledged: true,
    },
  };
  const authorization = {
    RUN_LIVE_PROVIDER_TESTS: "1",
    RUN_LIVE_OPENAI_TESTS: "I_AUTHORIZE_BILLABLE_REQUESTS",
    LIVE_OPENAI_MAX_REQUESTS: "1",
    LIVE_OPENAI_MAX_OUTPUT_TOKENS: "32",
    LIVE_OPENAI_MAX_TOTAL_TOKENS: "288",
    LIVE_OPENAI_AUTHORIZATION_JSON: JSON.stringify(grant),
  };
  const withGrant = (override: Record<string, unknown>) => ({
    ...authorization,
    LIVE_OPENAI_AUTHORIZATION_JSON: JSON.stringify({ ...grant, ...override }),
  });
  it("keys/global switch alone never authorize, and authorization is independent for each provider", () => {
    for (const provider of providers) {
      expect(
        isLiveProviderAuthorized(provider, {
          RUN_LIVE_PROVIDER_TESTS: "1",
          OPENAI_API_KEY: SECRET,
          ANTHROPIC_API_KEY: SECRET,
          GEMINI_API_KEY: SECRET,
        }),
      ).toBe(false);
      expect(
        isLiveProviderAuthorized(provider, { ...authorization, RUN_LIVE_PROVIDER_TESTS: "0" }),
      ).toBe(false);
    }
    expect(isLiveProviderAuthorized("openai", authorization)).toBe(true);
    expect(isLiveProviderAuthorized("anthropic", authorization)).toBe(false);
    expect(isLiveProviderAuthorized("google", authorization)).toBe(false);
    expect(() => readLiveTestBudget("google", authorization)).toThrow(
      "not independently authorized",
    );
  });
  it.each([
    {},
    { LIVE_OPENAI_MAX_REQUESTS: "2" },
    { LIVE_OPENAI_MAX_REQUESTS: "NaN" },
    { LIVE_OPENAI_MAX_OUTPUT_TOKENS: "10000" },
    { LIVE_OPENAI_MAX_TOTAL_TOKENS: "1" },
    { LIVE_OPENAI_AUTHORIZATION_JSON: undefined },
    { LIVE_OPENAI_AUTHORIZATION_JSON: "{}" },
  ])("requires explicit finite budgets and the complete independent grant: %j", (override) => {
    const env = Object.keys(override).length
      ? { ...authorization, ...override }
      : { RUN_LIVE_PROVIDER_TESTS: "1", RUN_LIVE_OPENAI_TESTS: "I_AUTHORIZE_BILLABLE_REQUESTS" };
    expect(() => readLiveTestBudget("openai", env)).toThrow();
  });
  it.each([
    { providerId: "google" },
    { modelId: "unverified-not-a-model" },
    { modelId: "claude-sonnet-5-5" },
    { projectId: "" },
    { conversationId: "" },
    { cost: undefined },
    { maxInputTokens: undefined },
    { cost: { ...grant.cost, acknowledged: false } },
    { cost: { ...grant.cost, approvedAmount: 0 } },
    { expiresAt: new Date(Date.now() - 1).toISOString() },
    { maxRequests: 2 },
    { maxOutputTokens: 33 },
    { maxTotalTokens: 289 },
    { maxInputTokens: 257 },
    { maxDurationMs: 15_001 },
    { maxAgentToolRounds: 1 },
    { retryPolicy: "AUTOMATIC" },
    { apiKey: SECRET },
  ])("rejects mismatched/partial/secret-bearing authorization: %j", (override) => {
    expect(() => readLiveTestBudget("openai", withGrant(override))).toThrow();
    try {
      readLiveTestBudget("openai", withGrant(override));
    } catch (error) {
      expect(String(error)).not.toContain(SECRET);
    }
  });
  it("counts actual HTTP attempts and rejects a second request before transport", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 200 }));
    const guarded = createLiveTestFetch(readLiveTestBudget("openai", authorization), transport);
    const init = {
      method: "POST",
      body: JSON.stringify({
        model: grant.modelId,
        stream: true,
        store: false,
        max_output_tokens: 32,
        input: [{ role: "user", content: [{ type: "input_text", text: "Reply with OK only." }] }],
      }),
    };
    await guarded("https://api.openai.com/v1/responses", init);
    await expect(guarded("https://api.openai.com/v1/responses", init)).rejects.toThrow(
      "request budget",
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]![1]).toMatchObject({ redirect: "error" });
  });
  it("rejects unapproved endpoints, models, tools, token limits and UTF-8 bytes before transport", async () => {
    const transport = vi.fn<typeof fetch>();
    const budget = readLiveTestBudget("openai", authorization);
    await expect(
      createLiveTestFetch(budget, transport)("https://example.com", { method: "POST", body: "{}" }),
    ).rejects.toThrow("endpoint");
    const multiByteBody = { model: grant.modelId, max_output_tokens: 32, input: "你".repeat(80) };
    expect(JSON.stringify(multiByteBody).length).toBeLessThan(256);
    for (const body of [
      { model: grant.modelId, max_output_tokens: 1000 },
      { model: grant.modelId, max_output_tokens: 32, tools: [] },
      { model: "gpt-6-luna", max_output_tokens: 32 },
      multiByteBody,
    ]) {
      await expect(
        createLiveTestFetch(budget, transport)("https://api.openai.com/v1/responses", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      ).rejects.toThrow("constraint");
    }
    expect(transport).not.toHaveBeenCalled();
  });
  it("uses the authorized Google model in the exact URL rather than a fixed default", async () => {
    const budget = readLiveTestBudget("google", {
      RUN_LIVE_PROVIDER_TESTS: "1",
      RUN_LIVE_GEMINI_TESTS: "I_AUTHORIZE_BILLABLE_REQUESTS",
      LIVE_GEMINI_MAX_REQUESTS: "1",
      LIVE_GEMINI_MAX_OUTPUT_TOKENS: "32",
      LIVE_GEMINI_MAX_TOTAL_TOKENS: "288",
      LIVE_GEMINI_AUTHORIZATION_JSON: JSON.stringify({
        ...grant,
        providerId: "google",
        modelId: "gemini-4-hydrogen",
      }),
    });
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 200 }));
    const init = {
      method: "POST",
      body: JSON.stringify({
        generationConfig: { maxOutputTokens: 32 },
        contents: [{ role: "user", parts: [{ text: "Reply with OK only." }] }],
      }),
    };
    const guarded = createLiveTestFetch(budget, transport);
    await expect(
      guarded(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse",
        init,
      ),
    ).rejects.toThrow("endpoint");
    await guarded(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse",
      init,
    );
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("rechecks authorization expiry at the actual transport boundary", async () => {
    const budget = readLiveTestBudget("openai", authorization);
    const transport = vi.fn<typeof fetch>();
    const guarded = createLiveTestFetch(budget, transport);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(grant.expiresAt));
      await expect(
        guarded("https://api.openai.com/v1/responses", {
          method: "POST",
          body: JSON.stringify({ model: grant.modelId, max_output_tokens: 32 }),
        }),
      ).rejects.toThrow("expired");
      expect(transport).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("checks actual input/output/total/time and never adds reasoning twice", () => {
    const budget = readLiveTestBudget("openai", authorization);
    expect(() =>
      assertLiveTestUsage(budget, { inputTokens: 256, outputTokens: 32, reasoningTokens: 32 }, 100),
    ).not.toThrow();
    for (const usage of [
      { inputTokens: undefined, outputTokens: 32 },
      { inputTokens: 20, outputTokens: undefined },
      { inputTokens: 257, outputTokens: 1 },
      { inputTokens: 1, outputTokens: 33 },
      { inputTokens: 1, outputTokens: 32, reasoningTokens: 33 },
    ])
      expect(() => assertLiveTestUsage(budget, usage, 100)).toThrow("usage");
    expect(() => assertLiveTestUsage(budget, { inputTokens: 1, outputTokens: 1 }, 15_000)).toThrow(
      "time",
    );
  });
});
