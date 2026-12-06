import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConversationRepository, MessageRepository } from "@ai-workspace/chat-core";
import type { AgentEvent } from "@ai-workspace/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopRunRepository } from "./desktop-repos.js";
import { LOCAL_DESKTOP_USER_ID, openDesktopSqlite } from "./sqlite-db.js";

const migrations = fileURLToPath(new URL("../../../infra/migrations", import.meta.url));
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "epocanvas-recovery-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  let database = openDesktopSqlite(path.join(root, "data.sqlite"), migrations);
  cleanups.push(() => database.close());
  return {
    root,
    ...database,
    runs: new DesktopRunRepository(database.db),
    restart() {
      database.close();
      database = openDesktopSqlite(path.join(root, "data.sqlite"), migrations);
      return { ...database, runs: new DesktopRunRepository(database.db) };
    },
  };
}
const runInput = {
  projectId: "project-test",
  harnessId: "native-local",
  modelId: "gpt-6.1-sol",
  prompt: "Test task",
};

describe("desktop run integrity and recovery", () => {
  it("guards legal transitions and prevents a late completed result from changing cancellation", async () => {
    const { runs } = fixture();
    const run = await runs.create(runInput);
    expect(run.status).toBe("queued");
    await expect(runs.updateStatus(run.id, { status: "completed" })).rejects.toThrow(
      "Invalid run transition",
    );
    await runs.updateStatus(run.id, { status: "starting" });
    await runs.updateStatus(run.id, { status: "running" });
    await runs.updateStatus(run.id, { status: "cancelling" });
    await expect(runs.updateStatus(run.id, { status: "completed" })).rejects.toThrow(
      "Invalid run transition",
    );
    await runs.updateStatus(run.id, { status: "cancelled" });
    const ended = (await runs.findById(run.id))!.ended_at;
    await expect(runs.updateStatus(run.id, { status: "completed" })).rejects.toThrow(
      "Run is terminal",
    );
    expect((await runs.findById(run.id))?.status).toBe("cancelled");
    expect((await runs.findById(run.id))?.ended_at).toBe(ended);
  });

  it("deduplicates identical events, rejects conflicts and gaps, and serializes host sequences", async () => {
    const { runs } = fixture();
    const run = await runs.create(runInput);
    const event: AgentEvent = {
      id: "evt-start",
      runId: run.id,
      seq: 1,
      timestamp: new Date().toISOString(),
      type: "run.started",
      payload: {},
    };
    expect(await runs.appendEvent(event)).toEqual({ inserted: true, seq: 1 });
    expect(await runs.appendEvent(event)).toEqual({ inserted: false, seq: 1 });
    await expect(runs.appendEvent({ ...event, id: "different" })).rejects.toThrow("Conflicting");
    await expect(runs.appendEvent({ ...event, id: "gap", seq: 4 })).rejects.toThrow("contiguous");
    await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        runs.appendEventForRun(run.id, { type: "run.progress", payload: { index } }),
      ),
    );
    const events = await runs.listEvents(run.id);
    expect(events.map((item) => item.seq)).toEqual(
      Array.from({ length: 101 }, (_, index) => index + 1),
    );
  });

  it("atomically writes a terminal status with the original event identity and sequence", async () => {
    const { runs } = fixture();
    const run = await runs.create(runInput);
    await runs.updateStatus(run.id, { status: "running" });
    const started: AgentEvent = {
      id: "evt-terminal-start",
      runId: run.id,
      seq: 1,
      timestamp: new Date().toISOString(),
      type: "run.started",
      payload: {},
    };
    expect(await runs.appendEvent(started)).toEqual({ inserted: true, seq: 1 });
    const completed: AgentEvent = {
      id: "evt-terminal-complete",
      runId: run.id,
      seq: 2,
      timestamp: new Date().toISOString(),
      type: "run.completed",
      payload: { inputTokens: 11, outputTokens: 7 },
    };

    expect(
      await runs.appendEventWithStatus(completed, {
        status: "completed",
        inputTokens: 11,
        outputTokens: 7,
      }),
    ).toEqual({ inserted: true, seq: 2 });
    expect(await runs.appendEventWithStatus(completed, { status: "completed" })).toEqual({
      inserted: false,
      seq: 2,
    });
    const persisted = (await runs.listEvents(run.id)).at(-1);
    expect(persisted).toEqual(completed);
    const completedRun = (await runs.findById(run.id))!;
    expect(completedRun.status).toBe("completed");
    expect(completedRun.ended_at).not.toBeNull();
    expect(completedRun.input_tokens).toBe(11);
    expect(completedRun.output_tokens).toBe(7);

    await runs.recordFinalUsage(run.id, { inputTokens: 13, outputTokens: 9 });
    const withFinalUsage = (await runs.findById(run.id))!;
    expect(withFinalUsage).toMatchObject({
      status: "completed",
      input_tokens: 13,
      output_tokens: 9,
      ended_at: completedRun.ended_at,
      error_message: completedRun.error_message,
    });
    expect((await runs.listEvents(run.id)).map((item) => item.seq)).toEqual([1, 2]);
  });

  it("rejects new events after a terminal transition while keeping exact duplicates idempotent", async () => {
    const { runs } = fixture();
    const run = await runs.create(runInput);
    await runs.updateStatus(run.id, { status: "running" });
    const started: AgentEvent = {
      id: "evt-terminal-guard-start",
      runId: run.id,
      seq: 1,
      timestamp: new Date().toISOString(),
      type: "run.started",
      payload: {},
    };
    const completed: AgentEvent = {
      id: "evt-terminal-guard-complete",
      runId: run.id,
      seq: 2,
      timestamp: new Date().toISOString(),
      type: "run.completed",
      payload: {},
    };
    await runs.appendEvent(started);
    await runs.appendEventWithStatus(completed, { status: "completed" });
    expect(await runs.appendEventWithStatus(completed, { status: "completed" })).toEqual({
      inserted: false,
      seq: 2,
    });
    await expect(
      runs.appendEvent({
        id: "evt-terminal-late",
        runId: run.id,
        seq: 3,
        timestamp: new Date().toISOString(),
        type: "run.failed",
        payload: { error: "late failure" },
      }),
    ).rejects.toThrow("Run is terminal");
    expect((await runs.findById(run.id))?.status).toBe("completed");
    expect((await runs.listEvents(run.id)).map((event) => event.id)).toEqual([
      started.id,
      completed.id,
    ]);
  });

  it("serializes cancellation and completion races without replacing a terminal event", async () => {
    const { runs } = fixture();
    for (const first of ["cancelled", "completed"] as const) {
      const run = await runs.create(runInput);
      await runs.updateStatus(run.id, { status: "running" });
      const cancel = async () => {
        await runs.transitionWithEvent(
          run.id,
          { status: "cancelling" },
          { type: "run.cancelling", payload: { reason: "cancel requested" } },
        );
        return runs.transitionWithEvent(
          run.id,
          { status: "cancelled" },
          { type: "run.cancelled", payload: { reason: "cancelled" } },
        );
      };
      const complete = () =>
        runs.transitionWithEvent(
          run.id,
          { status: "completed" },
          { type: "run.completed", payload: { inputTokens: 1, outputTokens: 1 } },
        );
      const outcomes = await Promise.allSettled(
        first === "cancelled" ? [cancel(), complete()] : [complete(), cancel()],
      );
      expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(outcomes.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect((await runs.findById(run.id))?.status).toBe(first);
      const events = await runs.listEvents(run.id);
      expect(events.map((event) => event.type)).toEqual(
        first === "cancelled" ? ["run.cancelling", "run.cancelled"] : ["run.completed"],
      );
    }
  });

  it("rolls back the event when the run-state update fails", async () => {
    const { raw, runs } = fixture();
    const run = await runs.create(runInput);
    await runs.updateStatus(run.id, { status: "running" });
    raw.exec(
      `CREATE TRIGGER fail_run_status BEFORE UPDATE ON runs
       WHEN OLD.id = '${run.id}' AND NEW.status = 'interrupted'
       BEGIN SELECT RAISE(ABORT, 'injected run status update failure'); END;`,
    );
    await expect(
      runs.transitionWithEvent(
        run.id,
        { status: "interrupted", errorMessage: "interrupted" },
        { type: "run.failed", payload: { interrupted: true } },
      ),
    ).rejects.toThrow("injected run status update failure");
    expect((await runs.findById(run.id))?.status).toBe("running");
    expect(await runs.listEvents(run.id)).toEqual([]);
  });

  it("rolls back a failed second transition write and recovers exactly once after reopening SQLite", async () => {
    const { raw, runs, restart } = fixture();
    const run = await runs.create(runInput);
    await runs.updateStatus(run.id, { status: "running" });
    raw.exec(
      `CREATE TRIGGER fail_terminal_event BEFORE INSERT ON run_events
       WHEN NEW.run_id = '${run.id}' AND NEW.type = 'run.failed'
       BEGIN SELECT RAISE(ABORT, 'injected terminal event insert failure'); END;`,
    );

    await expect(
      runs.transitionWithEvent(
        run.id,
        { status: "interrupted", errorMessage: "interrupted by recovery" },
        { type: "run.failed", payload: { interrupted: true } },
      ),
    ).rejects.toThrow("injected terminal event insert failure");
    expect((await runs.findById(run.id))?.status).toBe("running");
    expect(await runs.listEvents(run.id)).toEqual([]);

    raw.exec("DROP TRIGGER fail_terminal_event;");
    const restarted = restart();
    expect(await restarted.runs.recoverInterruptedRuns()).toEqual([
      { runId: run.id, status: "interrupted" },
    ]);
    expect((await restarted.runs.findById(run.id))?.status).toBe("interrupted");
    const recoveredEvents = await restarted.runs.listEvents(run.id);
    expect(recoveredEvents).toHaveLength(1);
    expect(recoveredEvents[0]).toMatchObject({
      type: "run.failed",
      seq: 1,
      payload: { interrupted: true, recoveredAfterRestart: true },
    });

    expect(await restarted.runs.recoverInterruptedRuns()).toEqual([]);
    expect(await restarted.runs.listEvents(run.id)).toHaveLength(1);
    await expect(restarted.runs.updateStatus(run.id, { status: "running" })).rejects.toThrow(
      "Run is terminal",
    );
    await expect(
      restarted.runs.transitionWithEvent(
        run.id,
        { status: "running" },
        { type: "run.started", payload: {} },
      ),
    ).rejects.toThrow("Run is terminal");
    expect((await restarted.runs.findById(run.id))?.status).toBe("interrupted");
    expect(await restarted.runs.listEvents(run.id)).toEqual(recoveredEvents);
  });

  it("recovers unfinished runs once without replaying side effects or changing terminal history", async () => {
    const { runs } = fixture();
    const running = await runs.create(runInput);
    await runs.updateStatus(running.id, { status: "running" });
    const complete = await runs.create(runInput);
    await runs.updateStatus(complete.id, { status: "running" });
    await runs.updateStatus(complete.id, { status: "completed" });
    expect(await runs.recoverInterruptedRuns()).toEqual([
      { runId: running.id, status: "interrupted" },
    ]);
    expect((await runs.findById(complete.id))?.status).toBe("completed");
    expect((await runs.listEvents(running.id))[0]?.payload).toMatchObject({
      interrupted: true,
      recoveredAfterRestart: true,
    });
    expect(await runs.recoverInterruptedRuns()).toEqual([]);
    expect(await runs.listEvents(running.id)).toHaveLength(1);
  });
});

describe("desktop SQLite and conversation integrity", () => {
  it("rolls back a failed migration and leaves preexisting Alpha data intact", () => {
    const { root, raw } = fixture();
    raw.exec(
      "CREATE TABLE alpha_preserved (value TEXT); INSERT INTO alpha_preserved VALUES ('keep');",
    );
    const migrationDir = path.join(root, "migrations");
    fs.mkdirSync(migrationDir);
    fs.writeFileSync(
      path.join(migrationDir, "9999_failure.sql"),
      "CREATE TABLE partial_table (id TEXT); INVALID SQL;",
    );
    expect(() => openDesktopSqlite(path.join(root, "data.sqlite"), migrationDir)).toThrow();
    expect(raw.prepare("SELECT value FROM alpha_preserved").get()).toMatchObject({ value: "keep" });
    expect(
      raw.prepare("SELECT name FROM sqlite_master WHERE name = 'partial_table'").get(),
    ).toBeUndefined();
    expect(
      raw.prepare("SELECT * FROM _local_migrations WHERE name = '9999_failure.sql'").get(),
    ).toBeUndefined();
  });

  it("rolls back the user edit when downstream truncation fails", async () => {
    const { db, raw } = fixture();
    const conversations = new ConversationRepository(db);
    const messages = new MessageRepository(db);
    const conv = await conversations.create({
      userId: LOCAL_DESKTOP_USER_ID,
      title: "Atomic edit",
      providerId: "openai",
      modelId: "gpt-6.1-sol",
    });
    const user = await messages.append({
      userId: LOCAL_DESKTOP_USER_ID,
      conversationId: conv.id,
      role: "user",
      content: { text: "original" },
    });
    await messages.append({
      userId: LOCAL_DESKTOP_USER_ID,
      conversationId: conv.id,
      role: "assistant",
      content: { text: "keep reply" },
    });
    raw.exec(
      "CREATE TRIGGER fail_message_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'injected disk operation failure'); END;",
    );
    await expect(
      messages.editUserMessageAndTruncateAfter(LOCAL_DESKTOP_USER_ID, conv.id, user.id, "edited"),
    ).rejects.toThrow("injected");
    const history = await messages.listByConversation(LOCAL_DESKTOP_USER_ID, conv.id);
    expect(history).toHaveLength(2);
    expect(JSON.parse(history[0]!.content_json).text).toBe("original");
  });

  it("uses recent messages for long conversations and truncates regeneration past the most recent user", async () => {
    const { db } = fixture();
    const conversations = new ConversationRepository(db);
    const messages = new MessageRepository(db);
    const conv = await conversations.create({
      userId: LOCAL_DESKTOP_USER_ID,
      title: "Long conversation",
      providerId: "openai",
      modelId: "gpt-6.1-sol",
    });
    for (let index = 0; index < 120; index += 1)
      await messages.append({
        userId: LOCAL_DESKTOP_USER_ID,
        conversationId: conv.id,
        role: index % 2 === 0 ? "user" : "assistant",
        content: { text: `message ${index}` },
      });
    const history = await messages.listByConversation(LOCAL_DESKTOP_USER_ID, conv.id);
    expect(history).toHaveLength(100);
    expect(history[0]?.seq).toBe(21);
    expect(history.at(-1)?.seq).toBe(120);
    await messages.removeTrailingAssistantMessages(LOCAL_DESKTOP_USER_ID, conv.id);
    const regenerated = await messages.listByConversation(LOCAL_DESKTOP_USER_ID, conv.id);
    expect(regenerated.at(-1)?.role).toBe("user");
    expect(regenerated.at(-1)?.seq).toBe(119);
  });
});
