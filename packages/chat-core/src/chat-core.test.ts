import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { encryptSecret, hashPassword } from "@ai-workspace/auth";
import {
  ProviderConnectionRepository,
  UserRepository,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type R2BucketLike,
} from "@ai-workspace/database";
import {
  ProviderError,
  ProviderRegistry,
  type NormalizedStreamEvent,
  type ProviderDispatch,
  type ProviderStreamRequest,
  type ProviderUsage,
} from "@ai-workspace/providers";
import { describe, expect, it, vi } from "vitest";
import {
  ChatService,
  ChatUsageTracker,
  ConversationRepository,
  MessageRepository,
  UsageRepository,
  type ChatSseEvent,
} from "./index.js";

const TEST_MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function createSqliteD1(): D1DatabaseLike {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const __dirname = dirname(fileURLToPath(import.meta.url));
  sqlite.exec(
    readFileSync(resolve(__dirname, "../../../infra/migrations/0001_initial.sql"), "utf8"),
  );
  sqlite.exec(
    readFileSync(
      resolve(__dirname, "../../../infra/migrations/0002_free_tier_budgets.sql"),
      "utf8",
    ),
  );

  const inputs = new WeakMap<D1PreparedStatementLike, { sql: string; params: unknown[] }>();
  const makeStmt = (sql: string, params: unknown[] = []): D1PreparedStatementLike => {
    const statement: D1PreparedStatementLike = {
      bind: (...values: unknown[]) => makeStmt(sql, values),
      first: async <T>(colName?: string): Promise<T | null> => {
        const row = sqlite.prepare(sql).get(...(params as never[])) as
          Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      all: async <T>() => ({ results: sqlite.prepare(sql).all(...(params as never[])) as T[] }),
      run: async () => {
        const info = sqlite.prepare(sql).run(...(params as never[]));
        return { success: true, meta: { changes: Number(info.changes) } };
      },
    };
    inputs.set(statement, { sql, params });
    return statement;
  };

  return {
    prepare: (q: string) => makeStmt(q),
    batch: async (statements) => {
      sqlite.exec("BEGIN;");
      try {
        const result = statements.map((statement) => {
          const { sql, params } = inputs.get(statement)!;
          return sqlite.prepare(sql).run(...(params as never[]));
        });
        sqlite.exec("COMMIT;");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK;");
        throw error;
      }
    },
  };
}

function createMemoryR2(): R2BucketLike {
  const map = new Map<string, Uint8Array>();
  return {
    async put(key, val) {
      map.set(
        key,
        typeof val === "string"
          ? new TextEncoder().encode(val)
          : val instanceof Uint8Array
            ? val
            : new Uint8Array(val),
      );
    },
    async get(key) {
      const bytes = map.get(key);
      if (!bytes) return null;
      return {
        key,
        size: bytes.byteLength,
        async arrayBuffer() {
          return bytes.slice().buffer;
        },
        async text() {
          return new TextDecoder().decode(bytes);
        },
      };
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) map.delete(k);
    },
    async list() {
      return { objects: [] };
    },
  };
}

describe("Chat usage settlement failures", () => {
  async function setup(registry: ProviderRegistry) {
    const db = createSqliteD1();
    const user = await new UserRepository(db).create({
      email: "settlement@example.com",
      displayName: "Settlement",
      passwordHash: "offline",
      passwordSalt: "offline",
    });
    const conversation = await new ConversationRepository(db).create({
      userId: user.id,
      title: "Settlement",
      providerId: "openai",
      modelId: "gpt-6.1-sol",
    });
    return {
      db,
      user,
      conversation,
      chat: new ChatService(db, createMemoryR2(), registry),
      input: {
        userId: user.id,
        conversationId: conversation.id,
        prompt: "offline settlement",
        masterKeyHex: TEST_MASTER_KEY,
        envFallbackKeys: { openai: "offline-fixture-key" },
      },
    };
  }
  class SettlementRegistry extends ProviderRegistry {
    constructor(
      private readonly reported: ProviderUsage,
      private readonly rejection?: ProviderError,
    ) {
      super();
    }
    override async *streamChat(
      _id: "openai" | "anthropic" | "google",
      req: ProviderStreamRequest,
    ): AsyncGenerator<NormalizedStreamEvent> {
      const dispatch: ProviderDispatch = {
        dispatchId: "dsp_settlement",
        providerId: "openai",
        usage: { state: "UNKNOWN" },
      };
      await req.onDispatch?.(dispatch);
      try {
        yield { type: "text-delta", delta: "Partial answer" };
        req.signal?.throwIfAborted();
        dispatch.usage = this.reported;
        if (this.rejection) {
          this.rejection.usage = this.reported;
          this.rejection.dispatches = [dispatch];
          throw this.rejection;
        }
        yield { type: "usage", dispatch, totalUsage: this.reported };
        yield { type: "finish", finishReason: "stop", usage: this.reported };
      } finally {
        dispatch.usage = this.reported;
      }
    }
  }
  it("keeps valid input-only lower bounds on provider error and refuses another send", async () => {
    const f = await setup(
      new SettlementRegistry(
        { state: "PARTIAL", inputTokens: 17 },
        new ProviderError("openai", new Error("offline failure")),
      ),
    );
    const events: ChatSseEvent[] = [];
    for await (const event of f.chat.streamTurn(f.input)) events.push(event);
    const rows = await new MessageRepository(f.db).listByConversation(f.user.id, f.conversation.id);
    expect(rows.at(-1)?.status).toBe("failed");
    expect(JSON.parse(rows.at(-1)!.content_json)).toMatchObject({
      usage: { state: "PARTIAL", inputTokens: 17 },
      usageKnown: false,
      usageState: "PARTIAL",
      dispatches: [{ dispatchId: "dsp_settlement" }],
    });
    expect(await new UsageRepository(f.db).listByUser(f.user.id)).toEqual([
      expect.objectContaining({ input_tokens: 17, output_tokens: 0 }),
    ]);
    expect(events.some((event) => event.type === "error")).toBe(true);
    await expect(f.chat.streamTurn(f.input).next()).rejects.toThrow(/unresolved/);
  });
  for (const stop of ["abort", "return"] as const)
    it(`settles ${stop} after iterator cleanup without inventing zero completion`, async () => {
      const f = await setup(
        new SettlementRegistry({ state: "PARTIAL", inputTokens: 0, outputTokens: 4 }),
      );
      const controller = new AbortController();
      const generator = f.chat.streamTurn({ ...f.input, signal: controller.signal });
      expect((await generator.next()).value).toMatchObject({ type: "message.started" });
      expect((await generator.next()).value).toMatchObject({ type: "message.delta" });
      if (stop === "abort") {
        controller.abort();
        while (!(await generator.next()).done) {
          /* Drain the final settlement. */
        }
      } else await generator.return(undefined);
      const rows = await new MessageRepository(f.db).listByConversation(
        f.user.id,
        f.conversation.id,
      );
      expect(rows.at(-1)?.status).toBe("stopped");
      expect(JSON.parse(rows.at(-1)!.content_json).usage).toEqual({
        state: "PARTIAL",
        inputTokens: 0,
        outputTokens: 4,
      });
      expect(await new UsageRepository(f.db).listByUser(f.user.id)).toEqual([
        expect.objectContaining({ input_tokens: 0, output_tokens: 4 }),
      ]);
    });
  for (const target of ["usage", "touch", "message"] as const)
    it.each<{
      path: "complete" | "abort" | "return" | "return-before-dispatch" | "reject";
      usage: ProviderUsage;
    }>([
      { path: "complete", usage: { state: "KNOWN", inputTokens: 12, outputTokens: 8 } },
      { path: "abort", usage: { state: "PARTIAL", inputTokens: 0, outputTokens: 4 } },
      { path: "return", usage: { state: "PARTIAL", inputTokens: 0, outputTokens: 4 } },
      { path: "return-before-dispatch", usage: { state: "NOT_DISPATCHED" } },
      { path: "reject", usage: { state: "PARTIAL", inputTokens: 17 } },
      { path: "reject", usage: { state: "UNKNOWN" } },
    ])(
      `preserves $usage.state evidence and rejects success on $path when ${target} persistence fails`,
      async ({ path, usage }) => {
        const original =
          path === "reject" ? new ProviderError("openai", new Error("offline failure")) : undefined;
        const f = await setup(new SettlementRegistry(usage, original));
        const injected = new Error(`offline ${target} write failed`);
        const usageWrite = vi.spyOn(UsageRepository.prototype, "record");
        const touchWrite = vi.spyOn(ConversationRepository.prototype, "touch");
        const messageWrite = vi.spyOn(MessageRepository.prototype, "updateContentAndStatus");
        const spy =
          target === "usage" ? usageWrite : target === "touch" ? touchWrite : messageWrite;
        spy.mockRejectedValueOnce(injected);
        try {
          const events: ChatSseEvent[] = [];
          const controller = new AbortController();
          const generator = f.chat.streamTurn({ ...f.input, signal: controller.signal });
          const settlement = (async () => {
            for await (const event of generator) {
              events.push(event);
              if (event.type === "message.started" && path === "return-before-dispatch")
                await generator.return(undefined);
              if (event.type === "message.delta") {
                if (path === "abort") controller.abort();
                else if (path === "return") await generator.return(undefined);
              }
            }
          })();
          await expect(settlement).rejects.toThrow(/persistence failed/);
          await expect(settlement).rejects.toMatchObject({
            name: "AggregateError",
            errors: [injected],
            cause: original,
          });
          expect(events.some((event) => event.type === "message.completed")).toBe(false);
          expect(await generator.next()).toEqual({ done: true, value: undefined });
          const rows = await new MessageRepository(f.db).listByConversation(
            f.user.id,
            f.conversation.id,
          );
          const saved = rows.at(-1)!;
          expect(saved.status).toBe("failed");
          expect(JSON.parse(saved.content_json)).toMatchObject({
            operationId: saved.id,
            text: path === "return-before-dispatch" ? "" : "Partial answer",
            persistenceError: true,
            error:
              original?.message ??
              "Chat settlement persistence failed; review storage before retrying.",
            usage,
            usageState: usage.state,
            usageKnown: ["KNOWN", "NOT_DISPATCHED"].includes(usage.state),
            dispatches:
              path === "return-before-dispatch" ? [] : [{ dispatchId: "dsp_settlement", usage }],
          });
          expect(usageWrite).toHaveBeenCalledTimes(1);
          expect(usageWrite).toHaveBeenCalledWith(
            expect.objectContaining({
              operationId: saved.id,
              inputTokens: usage.inputTokens ?? 0,
              outputTokens: usage.outputTokens ?? 0,
            }),
          );
          expect(touchWrite).toHaveBeenCalledTimes(1);
          expect(messageWrite).toHaveBeenCalledTimes(target === "message" ? 2 : 1);
          await expect(f.chat.streamTurn(f.input).next()).rejects.toThrow(/unresolved/);
          const recorded = await new UsageRepository(f.db).listByUser(f.user.id);
          expect(recorded).toEqual(
            target === "usage"
              ? []
              : [
                  expect.objectContaining({
                    input_tokens: usage.inputTokens ?? 0,
                    output_tokens: usage.outputTokens ?? 0,
                  }),
                ],
          );
        } finally {
          usageWrite.mockRestore();
          touchWrite.mockRestore();
          messageWrite.mockRestore();
        }
      },
    );
  it("updates one stable usage row while retaining monotone lower bounds", async () => {
    const f = await setup(
      new SettlementRegistry({ state: "KNOWN", inputTokens: 0, outputTokens: 0 }),
    );
    const repo = new UsageRepository(f.db);
    const input = {
      userId: f.user.id,
      providerId: "openai" as const,
      modelId: "gpt-6.1-sol",
      operationType: "chat" as const,
      operationId: "same-message",
    };
    await repo.record({ ...input, inputTokens: 3, outputTokens: 1 });
    await repo.record({ ...input, inputTokens: 3, outputTokens: 7 });
    await repo.record({ ...input, inputTokens: 0, outputTokens: 0 });
    expect(await repo.listByUser(f.user.id)).toEqual([
      expect.objectContaining({ input_tokens: 3, output_tokens: 7 }),
    ]);
  });
  it("does not lose earlier successful requests when a later request is partial", () => {
    const tracker = new ChatUsageTracker();
    tracker.observeDispatch({
      dispatchId: "dsp_first",
      providerId: "openai",
      usage: { state: "KNOWN", inputTokens: 5, outputTokens: 2 },
    });
    const second: ProviderDispatch = {
      dispatchId: "dsp_second",
      providerId: "openai",
      usage: { state: "UNKNOWN" },
    };
    tracker.observeDispatch(second);
    second.usage = { state: "PARTIAL", inputTokens: 7 };
    expect(tracker.snapshot().usage).toEqual({
      state: "PARTIAL",
      inputTokens: 12,
      outputTokens: 2,
    });
  });
});

describe("chat-core persistence, isolation, streaming, edit & stop", () => {
  it("isolates conversations across users, edits messages with truncation, and records stopped partial turns + usage", async () => {
    const db = createSqliteD1();
    const r2 = createMemoryR2();
    const users = new UserRepository(db);
    const { hash, salt } = await hashPassword("secret-pass-123");
    const alice = await users.create({
      email: "alice@example.com",
      displayName: "Alice",
      passwordHash: hash,
      passwordSalt: salt,
    });
    const bob = await users.create({
      email: "bob@example.com",
      displayName: "Bob",
      passwordHash: hash,
      passwordSalt: salt,
    });

    const providerRepo = new ProviderConnectionRepository(db);
    const enc = await encryptSecret("sk-test-key-1234", TEST_MASTER_KEY, `${alice.id}:openai`);
    await providerRepo.upsert({
      userId: alice.id,
      providerId: "openai",
      encryptedApiKey: enc.ciphertext,
      keyIv: enc.iv,
      keyHint: "sk-t...1234",
    });

    // Controlled deterministic ProviderRegistry subclass for unit testing stream lifecycle & abort
    class FakeStreamProviderRegistry extends ProviderRegistry {
      override async *streamChat(
        _providerId: "openai" | "anthropic" | "google",
        req: ProviderStreamRequest,
      ): AsyncGenerator<NormalizedStreamEvent> {
        const dispatch: ProviderDispatch = {
          dispatchId: "dsp_fixture",
          providerId: "openai",
          usage: { state: "UNKNOWN" },
        };
        await req.onDispatch?.(dispatch);
        yield { type: "text-delta", delta: "Hello " };
        if (req.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        yield { type: "text-delta", delta: "world!" };
        dispatch.usage = { state: "KNOWN", inputTokens: 12, outputTokens: 8, reasoningTokens: 0 };
        yield { type: "usage", dispatch, totalUsage: dispatch.usage };
        yield {
          type: "finish",
          finishReason: "stop",
          usage: dispatch.usage,
        };
      }
    }

    const convRepo = new ConversationRepository(db);
    const msgRepo = new MessageRepository(db);
    const usageRepo = new UsageRepository(db);
    const chat = new ChatService(db, r2, new FakeStreamProviderRegistry());

    const conv = await convRepo.create({
      userId: alice.id,
      title: "New Chat",
      providerId: "openai",
      modelId: "gpt-6.1-sol",
    });

    // Bob cannot read or delete Alice's conversation
    expect(await convRepo.findByIdForUser(bob.id, conv.id)).toBeNull();
    expect(await convRepo.deleteForUser(bob.id, conv.id)).toBe(false);

    // Run turn 1
    const events1 = [];
    for await (const ev of chat.streamTurn({
      userId: alice.id,
      conversationId: conv.id,
      prompt: "Say hello world",
      masterKeyHex: TEST_MASTER_KEY,
    })) {
      events1.push(ev);
    }
    expect(events1.some((e) => e.type === "message.completed" && e.status === "completed")).toBe(
      true,
    );

    const msgsAfter1 = await msgRepo.listByConversation(alice.id, conv.id);
    expect(msgsAfter1).toHaveLength(2);
    expect(JSON.parse(msgsAfter1[1]!.content_json).text).toBe("Hello world!");
    expect((await usageRepo.listByUser(alice.id)).length).toBe(1);

    // Edit user message -> truncates assistant message
    const edited = await msgRepo.editUserMessageAndTruncateAfter(
      alice.id,
      conv.id,
      msgsAfter1[0]!.id,
      "Edited prompt",
    );
    expect(JSON.parse(edited.content_json).text).toBe("Edited prompt");
    expect(await msgRepo.listByConversation(alice.id, conv.id)).toHaveLength(1);

    // Stop generation mid-stream saves partial text with status "stopped"
    const ac = new AbortController();
    const events2 = [];
    for await (const ev of chat.streamTurn({
      userId: alice.id,
      conversationId: conv.id,
      prompt: "Edited prompt",
      skipUserAppend: true,
      signal: ac.signal,
      masterKeyHex: TEST_MASTER_KEY,
    })) {
      events2.push(ev);
      if (ev.type === "message.delta") {
        ac.abort();
      }
    }
    expect(events2.some((e) => e.type === "message.completed" && e.status === "stopped")).toBe(
      true,
    );
    const msgsAfterStop = await msgRepo.listByConversation(alice.id, conv.id);
    expect(msgsAfterStop[1]?.status).toBe("stopped");
    expect(JSON.parse(msgsAfterStop[1]!.content_json).text).toBe("Hello ");
  });
});
