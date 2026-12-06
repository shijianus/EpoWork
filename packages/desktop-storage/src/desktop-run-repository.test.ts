import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, RunStatus } from "@ai-workspace/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopRunRepository } from "./desktop-repos.js";
import { openDesktopSqlite, type DesktopSqliteDatabase } from "./sqlite-db.js";

const migrations = fileURLToPath(new URL("../../../infra/migrations", import.meta.url));
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "epocanvas-run-repository-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "data.sqlite");
  let database = openDesktopSqlite(dbPath, migrations);
  cleanups.push(() => database.close());
  return {
    ...database,
    runs: new DesktopRunRepository(database.db),
    peer() {
      const peer = openDesktopSqlite(dbPath, migrations);
      cleanups.push(peer.close);
      return { ...peer, runs: new DesktopRunRepository(peer.db) };
    },
    restart() {
      database.close();
      database = openDesktopSqlite(dbPath, migrations);
      return { ...database, runs: new DesktopRunRepository(database.db) };
    },
  };
}

const runInput = {
  projectId: "project-repository-test",
  harnessId: "native-local",
  modelId: "gpt-6.1-sol",
  prompt: "Deterministic real SQLite repository checks",
};
const timestamp = "2026-12-06T00:00:00.000Z";
function event(runId: string, overrides: Partial<AgentEvent> = {}): AgentEvent {
  return {
    id: "evt-first",
    runId,
    seq: 1,
    timestamp,
    type: "run.progress",
    payload: {},
    ...overrides,
  };
}
async function running(runs: DesktopRunRepository) {
  const run = await runs.create(runInput);
  await runs.updateStatus(run.id, { status: "running" });
  return run.id;
}
async function finish(runs: DesktopRunRepository, runId: string, status: RunStatus) {
  if (status === "cancelled") await runs.updateStatus(runId, { status: "cancelling" });
  const terminal = event(runId, {
    type:
      status === "completed"
        ? "run.completed"
        : status === "cancelled"
          ? "run.cancelled"
          : "run.failed",
    payload: status === "interrupted" ? { interrupted: true } : {},
  });
  await runs.appendEventWithStatus(terminal, { status });
  return terminal;
}

function beforeNextWrite(db: DesktopSqliteDatabase, operation: () => Promise<void>) {
  let pending = true;
  return new DesktopRunRepository({
    ...db,
    async batchChecked(statements, expectedChanges) {
      if (pending) {
        pending = false;
        await operation();
      }
      return db.batchChecked(statements, expectedChanges);
    },
  } as DesktopSqliteDatabase);
}

describe("desktop Run repository terminal and identity invariants (real SQLite)", () => {
  it.each(["cancelled", "completed", "failed", "interrupted"] as const)(
    "%s rejects late completed, failed, tool.completed and running writes without changing history",
    async (status) => {
      const { runs } = fixture();
      const runId = await running(runs);
      const terminal = await finish(runs, runId, status);
      const before = await runs.findById(runId);
      const next = event(runId, { id: "evt-late", seq: 2 });
      for (const [type, nextStatus, payload] of [
        ["run.completed", "completed", {}],
        ["run.failed", "failed", { error: "late failure" }],
        ["run.started", "running", {}],
      ] as const) {
        await expect(
          runs.appendEventWithStatus({ ...next, type, payload }, { status: nextStatus }),
        ).rejects.toThrow("Run is terminal");
        await expect(runs.appendEvent({ ...next, type, payload })).rejects.toThrow(
          "Run is terminal",
        );
      }
      await expect(runs.appendEvent({ ...next, type: "tool.completed" })).rejects.toThrow(
        "Run is terminal",
      );
      await expect(
        runs.appendEventForRun(runId, { type: "tool.completed", payload: {} }),
      ).rejects.toThrow("Run is terminal");
      await expect(
        runs.transitionWithEvent(
          runId,
          { status: "running" },
          { type: "run.started", payload: {} },
        ),
      ).rejects.toThrow("Run is terminal");
      await expect(runs.updateStatus(runId, { status: "running" })).rejects.toThrow(
        "Run is terminal",
      );
      expect(await runs.appendEvent(terminal)).toEqual({ inserted: false, seq: 1 });
      expect(await runs.appendEventWithStatus(terminal, { status })).toEqual({
        inserted: false,
        seq: 1,
      });
      expect(await runs.findById(runId)).toEqual(before);
      expect(await runs.listEvents(runId)).toEqual([terminal]);
    },
  );

  it("records late tool output during cancelling, then refuses it after cancelled", async () => {
    const { runs } = fixture();
    const runId = await running(runs);
    await runs.updateStatus(runId, { status: "cancelling" });
    const output = event(runId, { type: "tool.completed", payload: { exitCode: 0 } });
    expect(await runs.appendEvent(output)).toEqual({ inserted: true, seq: 1 });
    await expect(
      runs.appendEventWithStatus(
        event(runId, { id: "evt-complete", seq: 2, type: "run.completed" }),
        { status: "completed" },
      ),
    ).rejects.toThrow("Invalid run transition");
    const cancelled = event(runId, { id: "evt-cancel", seq: 2, type: "run.cancelled" });
    await runs.appendEventWithStatus(cancelled, { status: "cancelled" });
    await expect(
      runs.appendEvent(event(runId, { id: "evt-tool-late", seq: 3, type: "tool.completed" })),
    ).rejects.toThrow("Run is terminal");
    expect(await runs.listEvents(runId)).toEqual([output, cancelled]);
  });

  it.each([
    ["different id", { id: "evt-other" }],
    ["different seq", { seq: 2 }],
    ["different payload", { payload: { changed: true } }],
    ["different type", { type: "tool.completed" }],
    ["different timestamp", { timestamp: "2026-12-06T00:00:01.000Z" }],
  ] satisfies Array<[string, Partial<AgentEvent>]>)(
    "rejects an event identity reused with %s",
    async (_label, changes) => {
      const { runs } = fixture();
      const runId = await running(runs);
      const original = event(runId, { payload: { nested: { count: 1 } } });
      await runs.appendEvent(original);
      expect(await runs.appendEvent({ ...original })).toEqual({ inserted: false, seq: 1 });
      await expect(runs.appendEvent({ ...original, ...changes })).rejects.toThrow("Conflicting");
      expect(await runs.listEvents(runId)).toEqual([original]);
    },
  );

  it("rejects cross-run event id reuse and a free id with a gap in sequence", async () => {
    const { runs } = fixture();
    const first = await running(runs);
    const second = await running(runs);
    await runs.appendEvent(event(first));
    await expect(runs.appendEvent(event(second))).rejects.toThrow("Conflicting");
    await expect(runs.appendEvent(event(first, { id: "evt-gap", seq: 3 }))).rejects.toThrow(
      "contiguous",
    );
    expect(await runs.listEvents(second)).toEqual([]);
    expect(await runs.listEvents(first)).toHaveLength(1);
  });

  it("requires atomic terminal events and refuses mismatched event/status pairs including duplicates", async () => {
    const { runs } = fixture();
    const runId = await running(runs);
    const completed = event(runId, { type: "run.completed" });
    await expect(runs.appendEvent(completed)).rejects.toThrow("require an atomic status update");
    await expect(runs.appendEventWithStatus(completed, { status: "failed" })).rejects.toThrow(
      "do not match",
    );
    await expect(
      runs.appendEventWithStatus(event(runId, { type: "tool.completed" }), { status: "completed" }),
    ).rejects.toThrow("do not match");
    await expect(
      runs.appendEventWithStatus(
        event(runId, { type: "run.failed", payload: { interrupted: true } }),
        { status: "failed" },
      ),
    ).rejects.toThrow("do not match");
    expect((await runs.findById(runId))?.status).toBe("running");
    expect(await runs.listEvents(runId)).toEqual([]);
    await runs.appendEventWithStatus(completed, { status: "completed" });
    await expect(runs.appendEventWithStatus(completed, { status: "failed" })).rejects.toThrow(
      "do not match",
    );
    expect((await runs.findById(runId))?.status).toBe("completed");
    expect(await runs.listEvents(runId)).toEqual([completed]);
  });
});

describe("desktop Run checked writes and actual SQLite rollback", () => {
  it("returns genuine batch changes, including zero, and rolls back a checked zero-row statement", async () => {
    const { db, raw } = fixture();
    raw.exec("CREATE TABLE write_probe (id INTEGER PRIMARY KEY, value TEXT);");
    const results = await db.batch([
      db.prepare("UPDATE write_probe SET value = 'missing' WHERE id = 9"),
      db.prepare("INSERT INTO write_probe (id, value) VALUES (1, 'original')"),
      db.prepare("DELETE FROM write_probe WHERE id = 9"),
    ]);
    expect(results.map((result) => result.meta?.changes)).toEqual([0, 1, 0]);
    await expect(
      db.batchChecked(
        [
          db.prepare("INSERT INTO write_probe (id, value) VALUES (2, 'must rollback')"),
          db.prepare("UPDATE write_probe SET value = 'missing' WHERE id = 9"),
        ],
        [1, 1],
      ),
    ).rejects.toThrow("expected 1 changes, got 0");
    expect(raw.prepare("SELECT * FROM write_probe ORDER BY id").all()).toEqual([
      { id: 1, value: "original" },
    ]);
    expect((await db.prepare("DELETE FROM write_probe WHERE id = 1").run()).meta?.changes).toBe(1);
    expect((await db.prepare("DELETE FROM write_probe WHERE id = 1").run()).meta?.changes).toBe(0);
  });

  it("rolls back an ordinary batch if a later SQL statement fails", async () => {
    const { db, raw } = fixture();
    raw.exec("CREATE TABLE write_probe (id INTEGER PRIMARY KEY);");
    await expect(
      db.batch([
        db.prepare("INSERT INTO write_probe VALUES (1)"),
        db.prepare("INSERT INTO write_probe VALUES (1)"),
      ]),
    ).rejects.toThrow("UNIQUE constraint failed");
    expect(raw.prepare("SELECT * FROM write_probe").all()).toEqual([]);
  });

  it("rejects foreign statements and invalid expectations before executing any write", async () => {
    const { db, raw, peer } = fixture();
    const other = peer();
    raw.exec("CREATE TABLE write_probe (id INTEGER PRIMARY KEY);");
    await expect(
      db.batchChecked([db.prepare("INSERT INTO write_probe VALUES (1)")], []),
    ).rejects.toThrow("Invalid batch change expectations");
    await expect(
      db.batch([db.prepare("INSERT INTO write_probe VALUES (1)"), other.db.prepare("SELECT 1")]),
    ).rejects.toThrow("different database adapter");
    expect(raw.prepare("SELECT * FROM write_probe").all()).toEqual([]);
  });

  it("rejects a zero-row conditional status update and rolls back its trigger side effects", async () => {
    const { raw, runs } = fixture();
    const runId = await running(runs);
    const before = await runs.findById(runId);
    raw.exec(`CREATE TABLE write_audit (value TEXT);
      CREATE TRIGGER ignore_status BEFORE UPDATE ON runs WHEN NEW.status = 'completed'
      BEGIN INSERT INTO write_audit VALUES ('status attempted'); SELECT RAISE(IGNORE); END;`);
    await expect(
      runs.appendEventWithStatus(event(runId, { type: "run.completed" }), {
        status: "completed",
        errorMessage: "must rollback",
        inputTokens: 99,
        outputTokens: 42,
      }),
    ).rejects.toThrow("expected 1 changes, got 0");
    await expect(runs.updateStatus(runId, { status: "completed" })).rejects.toThrow(
      "expected 1 changes, got 0",
    );
    expect(await runs.findById(runId)).toEqual(before);
    expect(await runs.listEvents(runId)).toEqual([]);
    expect(raw.prepare("SELECT * FROM write_audit").all()).toEqual([]);
  });

  it("rolls back status, timestamps, usage and trigger writes when event insertion affects zero rows", async () => {
    const { raw, runs, restart } = fixture();
    const runId = await running(runs);
    const before = await runs.findById(runId);
    raw.exec(`CREATE TABLE write_audit (value TEXT);
      CREATE TRIGGER ignore_event BEFORE INSERT ON run_events
      BEGIN INSERT INTO write_audit VALUES ('event attempted'); SELECT RAISE(IGNORE); END;`);
    const completed = event(runId, { type: "run.completed", payload: { inputTokens: 33 } });
    await expect(
      runs.appendEventWithStatus(completed, {
        status: "completed",
        inputTokens: 33,
        outputTokens: 22,
        errorMessage: "must rollback",
      }),
    ).rejects.toThrow("expected 1 changes, got 0");
    expect(await runs.findById(runId)).toEqual(before);
    expect(await runs.listEvents(runId)).toEqual([]);
    expect(raw.prepare("SELECT * FROM write_audit").all()).toEqual([]);
    raw.exec("DROP TRIGGER ignore_event;");
    const reopened = restart();
    expect(await reopened.runs.findById(runId)).toEqual(before);
    expect(await reopened.runs.listEvents(runId)).toEqual([]);
    expect(
      await reopened.runs.appendEventWithStatus(completed, {
        status: "completed",
        inputTokens: 33,
      }),
    ).toEqual({ inserted: true, seq: 1 });
  });

  it("rejects a zero-row standalone event insertion without committing trigger writes", async () => {
    const { raw, runs } = fixture();
    const runId = await running(runs);
    raw.exec(`CREATE TABLE write_audit (value TEXT);
      CREATE TRIGGER ignore_event BEFORE INSERT ON run_events
      BEGIN INSERT INTO write_audit VALUES ('event attempted'); SELECT RAISE(IGNORE); END;`);
    const progress = event(runId);
    await expect(runs.appendEvent(progress)).rejects.toThrow("expected 1 changes, got 0");
    expect(await runs.listEvents(runId)).toEqual([]);
    expect(raw.prepare("SELECT * FROM write_audit").all()).toEqual([]);
    raw.exec("DROP TRIGGER ignore_event;");
    expect(await runs.appendEvent(progress)).toEqual({ inserted: true, seq: 1 });
  });

  it.each(["ABORT", "ROLLBACK"] as const)(
    "rolls back the status, event and audit row on an AFTER INSERT trigger %s fault",
    async (failure) => {
      const { raw, runs } = fixture();
      const runId = await running(runs);
      const before = await runs.findById(runId);
      raw.exec(`CREATE TABLE write_audit (value TEXT);
        CREATE TRIGGER abort_event AFTER INSERT ON run_events
        BEGIN INSERT INTO write_audit VALUES ('inserted before abort'); SELECT RAISE(${failure}, 'actual SQLite fault'); END;`);
      await expect(
        runs.appendEventWithStatus(event(runId, { type: "run.completed" }), {
          status: "completed",
          inputTokens: 10,
          outputTokens: 20,
        }),
      ).rejects.toThrow("actual SQLite fault");
      expect(await runs.findById(runId)).toEqual(before);
      expect(await runs.listEvents(runId)).toEqual([]);
      expect(raw.prepare("SELECT * FROM write_audit").all()).toEqual([]);
    },
  );

  it.each(["ABORT", "ROLLBACK"] as const)(
    "rolls back state and audit writes on an AFTER UPDATE trigger %s fault before the event",
    async (failure) => {
      const { raw, runs, restart } = fixture();
      const runId = await running(runs);
      const before = await runs.findById(runId);
      raw.exec(`CREATE TABLE write_audit (value TEXT);
        CREATE TRIGGER abort_status AFTER UPDATE ON runs WHEN NEW.status = 'completed'
        BEGIN INSERT INTO write_audit VALUES ('updated before abort'); SELECT RAISE(${failure}, 'actual SQLite status fault'); END;`);
      const completed = event(runId, { type: "run.completed" });
      await expect(
        runs.appendEventWithStatus(completed, {
          status: "completed",
          errorMessage: "must rollback",
          inputTokens: 10,
          outputTokens: 20,
        }),
      ).rejects.toThrow("actual SQLite status fault");
      expect(await runs.findById(runId)).toEqual(before);
      expect(await runs.listEvents(runId)).toEqual([]);
      expect(raw.prepare("SELECT * FROM write_audit").all()).toEqual([]);
      raw.exec("DROP TRIGGER abort_status;");
      const reopened = restart();
      expect(await reopened.runs.findById(runId)).toEqual(before);
      expect(await reopened.runs.listEvents(runId)).toEqual([]);
      expect(await reopened.runs.appendEventWithStatus(completed, { status: "completed" })).toEqual(
        {
          inserted: true,
          seq: 1,
        },
      );
    },
  );
  it("detects a real connection changing status after preflight rather than claiming insertion", async () => {
    const { db, runs, peer } = fixture();
    const runId = await running(runs);
    const other = peer();
    const competing = beforeNextWrite(db, () =>
      other.runs.updateStatus(runId, { status: "paused" }),
    );
    await expect(
      competing.appendEventWithStatus(event(runId, { type: "run.completed" }), {
        status: "completed",
      }),
    ).rejects.toThrow("expected 1 changes, got 0");
    expect((await runs.findById(runId))?.status).toBe("paused");
    expect(await runs.listEvents(runId)).toEqual([]);
  });

  it("rolls back a terminal status if another connection claims its event sequence after preflight", async () => {
    const { db, runs, peer } = fixture();
    const runId = await running(runs);
    const other = peer();
    const original = event(runId, { id: "evt-peer-progress" });
    const before = await runs.findById(runId);
    const competing = beforeNextWrite(db, async () => {
      await other.runs.appendEvent(original);
    });
    await expect(
      competing.appendEventWithStatus(event(runId, { type: "run.completed" }), {
        status: "completed",
        inputTokens: 99,
      }),
    ).rejects.toThrow("Conflicting");
    expect(await runs.findById(runId)).toEqual(before);
    expect(await runs.listEvents(runId)).toEqual([original]);
  });

  it("prevents a standalone event preflight from appending after another connection commits a terminal event", async () => {
    const { db, runs, peer } = fixture();
    const runId = await running(runs);
    const other = peer();
    const terminal = event(runId, { id: "evt-peer-completed", type: "run.completed" });
    const competing = beforeNextWrite(db, async () => {
      await other.runs.appendEventWithStatus(terminal, { status: "completed" });
    });
    await expect(competing.appendEvent(event(runId, { type: "tool.completed" }))).rejects.toThrow();
    expect((await runs.findById(runId))?.status).toBe("completed");
    expect(await runs.listEvents(runId)).toEqual([terminal]);
  });
});

describe("desktop Run real SQLite connection contention and restart", () => {
  it("accepts exactly one of concurrent terminal writes and preserves the winning state across restart", async () => {
    const { runs, peer, restart } = fixture();
    const runId = await running(runs);
    const contenders = Array.from({ length: 12 }, (_, index) => ({
      runs: peer().runs,
      event: event(runId, {
        id: `evt-competing-${index}`,
        type: index % 2 === 0 ? "run.completed" : "run.failed",
      }),
      status: index % 2 === 0 ? ("completed" as const) : ("failed" as const),
    }));
    const outcomes = await Promise.allSettled(
      contenders.map((item) =>
        item.runs.appendEventWithStatus(item.event, { status: item.status }),
      ),
    );
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === "rejected")).toHaveLength(11);
    const winnerIndex = outcomes.findIndex((result) => result.status === "fulfilled");
    const winner = contenders[winnerIndex]!;
    expect(outcomes[winnerIndex]).toMatchObject({
      status: "fulfilled",
      value: { inserted: true, seq: 1 },
    });
    const beforeRestart = await runs.findById(runId);
    expect(beforeRestart?.status).toBe(winner.status);
    expect(beforeRestart?.ended_at).not.toBeNull();
    expect(await runs.listEvents(runId)).toEqual([winner.event]);
    const reopened = restart();
    expect(await reopened.runs.findById(runId)).toEqual(beforeRestart);
    expect(await reopened.runs.listEvents(runId)).toEqual([winner.event]);
    expect(await reopened.runs.recoverInterruptedRuns()).toEqual([]);
  });

  it.each([false, true])(
    "returns inserted=false for every concurrent exact duplicate (atomic=%s)",
    async (atomic) => {
      const { runs, peer } = fixture();
      const runId = await running(runs);
      const original = event(runId, {
        type: atomic ? "run.completed" : "tool.completed",
        payload: { value: "same" },
      });
      const connections = Array.from({ length: 12 }, () => peer().runs);
      const results = await Promise.all(
        connections.map((repo) =>
          atomic
            ? repo.appendEventWithStatus(original, { status: "completed" })
            : repo.appendEvent(original),
        ),
      );
      expect(results.filter((result) => result.inserted)).toHaveLength(1);
      expect(results.filter((result) => !result.inserted)).toHaveLength(11);
      expect(await runs.listEvents(runId)).toEqual([original]);
      expect((await runs.findById(runId))?.status).toBe(atomic ? "completed" : "running");
    },
  );

  it("serializes automatic sequences across repositories sharing an adapter", async () => {
    const { db, runs } = fixture();
    const runId = await running(runs);
    const repositories = Array.from({ length: 4 }, () => new DesktopRunRepository(db));
    const events = await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        repositories[index % repositories.length]!.appendEventForRun(runId, {
          type: "run.progress",
          payload: { index },
        }),
      ),
    );
    expect(events.map((item) => item.seq)).toEqual(
      Array.from({ length: 40 }, (_, index) => index + 1),
    );
    expect(await runs.listEvents(runId)).toEqual(events);
  });
});
