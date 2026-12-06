import path from "node:path";
import { AgentEventSchema, type AgentEvent, type RunStatus } from "@ai-workspace/contracts";
import type { D1DatabaseLike, D1PreparedStatementLike } from "@ai-workspace/database";
import { createId } from "@ai-workspace/shared";
import { LOCAL_DESKTOP_USER_ID } from "./sqlite-db.js";

export interface DesktopProjectRow {
  id: string;
  name: string;
  root_path: string;
  template: string;
  created_at: string;
  updated_at: string;
}

export interface DesktopRunRow {
  id: string;
  user_id: string;
  project_id: string | null;
  harness_id: string;
  model_id: string;
  status: RunStatus;
  prompt: string;
  error_message: string | null;
  input_tokens: number;
  output_tokens: number;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
}

export class DesktopProjectRepository {
  constructor(private readonly db: D1DatabaseLike) {}

  async list(): Promise<DesktopProjectRow[]> {
    return (
      await this.db
        .prepare("SELECT * FROM desktop_projects ORDER BY updated_at DESC LIMIT 100")
        .all<DesktopProjectRow>()
    ).results;
  }

  async findById(id: string): Promise<DesktopProjectRow | null> {
    return this.db
      .prepare("SELECT * FROM desktop_projects WHERE id = ? LIMIT 1")
      .bind(id)
      .first<DesktopProjectRow>();
  }

  async createOrOpen(input: {
    name: string;
    rootPath: string;
    template?: string;
  }): Promise<DesktopProjectRow> {
    const root = path.resolve(input.rootPath);
    const existing = await this.db
      .prepare(
        `SELECT * FROM desktop_projects WHERE root_path = ? ${process.platform === "win32" ? "COLLATE NOCASE" : ""} LIMIT 1`,
      )
      .bind(root)
      .first<DesktopProjectRow>();
    if (existing) return existing;
    const row: DesktopProjectRow = {
      id: createId("prj"),
      name: input.name.trim(),
      root_path: root,
      template: input.template ?? "blank",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await this.db
      .prepare(
        "INSERT INTO desktop_projects (id, name, root_path, template, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(row.id, row.name, row.root_path, row.template, row.created_at, row.updated_at)
      .run();
    return row;
  }

  async remove(id: string): Promise<boolean> {
    const result = await this.db
      .prepare("DELETE FROM desktop_projects WHERE id = ?")
      .bind(id)
      .run();
    return (result.meta?.changes ?? 0) > 0;
  }
}

const TERMINAL: ReadonlySet<RunStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
const NEXT: Record<RunStatus, readonly RunStatus[]> = {
  queued: ["starting", "running", "cancelling", "failed", "interrupted"],
  starting: ["running", "cancelling", "failed", "interrupted"],
  running: ["waiting_approval", "paused", "cancelling", "completed", "failed", "interrupted"],
  waiting_approval: ["running", "cancelling", "failed", "interrupted"],
  paused: ["running", "cancelling", "failed", "interrupted"],
  cancelling: ["cancelled", "failed", "interrupted"],
  completed: [],
  failed: [],
  cancelled: [],
  interrupted: [],
};

type StatusUpdate = {
  status: RunStatus;
  errorMessage?: string | null;
  inputTokens?: number;
  outputTokens?: number;
};
type EventInsertPlan =
  { inserted: false; seq: number } | { inserted: true; seq: number; event: AgentEvent };
type EventRow = {
  id: string;
  run_id: string;
  seq: number;
  type: AgentEvent["type"];
  payload_json: string;
  created_at: string;
};

export class DesktopRunRepository {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly db: D1DatabaseLike) {}

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(operation);
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  async create(input: {
    id?: string;
    projectId: string;
    harnessId: string;
    modelId: string;
    prompt: string;
  }): Promise<DesktopRunRow> {
    const id = input.id ?? createId("run");
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT INTO runs (id, user_id, project_id, workspace_id, conversation_id, harness_id, model_id, provider_session_id, status, prompt, input_tokens, output_tokens, started_at, created_at, updated_at)
      VALUES (?, ?, ?, NULL, NULL, ?, ?, NULL, 'queued', ?, 0, 0, NULL, ?, ?)`,
      )
      .bind(
        id,
        LOCAL_DESKTOP_USER_ID,
        input.projectId,
        input.harnessId,
        input.modelId,
        input.prompt,
        now,
        now,
      )
      .run();
    return (await this.findById(id))!;
  }

  updateStatus(runId: string, updates: StatusUpdate): Promise<void> {
    return this.serial(async () => {
      const current = await this.findById(runId);
      if (!current) throw new Error("Run not found.");
      if (TERMINAL.has(current.status)) return;
      if (current.status !== updates.status && !NEXT[current.status].includes(updates.status)) {
        throw new Error(`Invalid run transition: ${current.status} -> ${updates.status}`);
      }
      for (const tokens of [updates.inputTokens, updates.outputTokens]) {
        if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < 0))
          throw new Error("Invalid run usage.");
      }
      const now = new Date().toISOString();
      await this.db
        .prepare(
          `UPDATE runs SET status = ?, error_message = ?, input_tokens = COALESCE(?, input_tokens),
        output_tokens = COALESCE(?, output_tokens), started_at = COALESCE(started_at, ?), ended_at = COALESCE(ended_at, ?), updated_at = ?
        WHERE id = ? AND user_id = ? AND status = ?`,
        )
        .bind(
          updates.status,
          updates.errorMessage === undefined ? current.error_message : updates.errorMessage,
          updates.inputTokens ?? null,
          updates.outputTokens ?? null,
          updates.status === "running" ? now : null,
          TERMINAL.has(updates.status) ? now : null,
          now,
          runId,
          LOCAL_DESKTOP_USER_ID,
          current.status,
        )
        .run();
    });
  }

  async transition(
    runId: string,
    status: RunStatus,
    updates: Omit<StatusUpdate, "status"> = {},
  ): Promise<DesktopRunRow> {
    await this.updateStatus(runId, { ...updates, status });
    return (await this.findById(runId))!;
  }

  private validateStatusUpdate(current: DesktopRunRow, updates: StatusUpdate): void {
    if (TERMINAL.has(current.status)) return;
    if (current.status !== updates.status && !NEXT[current.status].includes(updates.status)) {
      throw new Error(`Invalid run transition: ${current.status} -> ${updates.status}`);
    }
    for (const tokens of [updates.inputTokens, updates.outputTokens]) {
      if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < 0))
        throw new Error("Invalid run usage.");
    }
  }

  private statusStatement(
    runId: string,
    current: DesktopRunRow,
    updates: StatusUpdate,
    now: string,
  ): D1PreparedStatementLike {
    return this.db
      .prepare(
        `UPDATE runs SET status = ?, error_message = ?, input_tokens = COALESCE(?, input_tokens),
        output_tokens = COALESCE(?, output_tokens), started_at = COALESCE(started_at, ?), ended_at = COALESCE(ended_at, ?), updated_at = ?
        WHERE id = ? AND user_id = ? AND status = ?`,
      )
      .bind(
        updates.status,
        updates.errorMessage === undefined ? current.error_message : updates.errorMessage,
        updates.inputTokens ?? null,
        updates.outputTokens ?? null,
        updates.status === "running" ? now : null,
        TERMINAL.has(updates.status) ? now : null,
        now,
        runId,
        LOCAL_DESKTOP_USER_ID,
        current.status,
      );
  }

  private async prepareEventInsert(event: AgentEvent): Promise<EventInsertPlan> {
    AgentEventSchema.parse(event);
    const run = await this.findById(event.runId);
    if (!run) throw new Error("Event run not found.");
    const duplicate = await this.db
      .prepare("SELECT * FROM run_events WHERE id = ? OR (run_id = ? AND seq = ?) LIMIT 1")
      .bind(event.id, event.runId, event.seq)
      .first<EventRow>();
    if (duplicate) {
      if (
        duplicate.id === event.id &&
        duplicate.run_id === event.runId &&
        duplicate.seq === event.seq &&
        duplicate.type === event.type &&
        duplicate.payload_json === JSON.stringify(event.payload) &&
        duplicate.created_at === event.timestamp
      )
        return { inserted: false, seq: event.seq };
      throw new Error("Conflicting run event identity or sequence.");
    }
    if (TERMINAL.has(run.status)) throw new Error("Run is terminal; new events are not accepted.");
    const last = await this.db
      .prepare("SELECT MAX(seq) AS seq FROM run_events WHERE run_id = ?")
      .bind(event.runId)
      .first<{ seq: number | null }>();
    if (last?.seq != null ? event.seq !== last.seq + 1 : event.seq !== 0 && event.seq !== 1)
      throw new Error("Run event sequence must be contiguous.");
    return { inserted: true, seq: event.seq, event };
  }

  private eventInsertStatement(
    event: AgentEvent,
    expectedStatus?: RunStatus,
  ): D1PreparedStatementLike {
    if (expectedStatus === undefined)
      return this.db
        .prepare(
          `INSERT INTO run_events (id, run_id, user_id, seq, type, payload_json, provider_raw_json, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .bind(
          event.id,
          event.runId,
          LOCAL_DESKTOP_USER_ID,
          event.seq,
          event.type,
          JSON.stringify(event.payload),
          event.timestamp,
        );
    return this.db
      .prepare(
        `INSERT INTO run_events (id, run_id, user_id, seq, type, payload_json, provider_raw_json, created_at)
        SELECT ?, ?, ?, ?, ?, ?, NULL, ?
        WHERE EXISTS (SELECT 1 FROM runs WHERE id = ? AND user_id = ? AND status = ?)`,
      )
      .bind(
        event.id,
        event.runId,
        LOCAL_DESKTOP_USER_ID,
        event.seq,
        event.type,
        JSON.stringify(event.payload),
        event.timestamp,
        event.runId,
        LOCAL_DESKTOP_USER_ID,
        expectedStatus,
      );
  }

  private async insertEvent(event: AgentEvent): Promise<{ inserted: boolean; seq: number }> {
    const plan = await this.prepareEventInsert(event);
    if (!plan.inserted) return plan;
    await this.eventInsertStatement(plan.event).run();
    return { inserted: true, seq: plan.seq };
  }

  private async atomicStatusAndEvent(
    event: AgentEvent,
    updates: StatusUpdate,
  ): Promise<{ inserted: boolean; seq: number }> {
    const plan = await this.prepareEventInsert(event);
    if (!plan.inserted) return plan;
    const current = await this.findById(event.runId);
    if (!current) throw new Error("Run not found.");
    this.validateStatusUpdate(current, updates);
    const now = new Date().toISOString();
    if (!this.db.batch) throw new Error("Atomic run status and event writes are unavailable.");
    const resultingStatus = TERMINAL.has(current.status) ? current.status : updates.status;
    const statements = TERMINAL.has(current.status)
      ? [this.eventInsertStatement(plan.event, resultingStatus)]
      : [
          this.statusStatement(event.runId, current, updates, now),
          this.eventInsertStatement(plan.event, resultingStatus),
        ];
    await this.db.batch(statements);
    return { inserted: true, seq: plan.seq };
  }

  appendEvent(event: AgentEvent): Promise<{ inserted: boolean; seq: number }> {
    return this.serial(() => this.insertEvent(event));
  }

  appendEventWithStatus(
    event: AgentEvent,
    updates: StatusUpdate,
  ): Promise<{ inserted: boolean; seq: number }> {
    return this.serial(() => this.atomicStatusAndEvent(event, updates));
  }

  appendEventForRun(
    runId: string,
    input: Pick<AgentEvent, "type" | "payload">,
  ): Promise<AgentEvent> {
    return this.serial(async () => {
      const last = await this.db
        .prepare("SELECT MAX(seq) AS seq FROM run_events WHERE run_id = ?")
        .bind(runId)
        .first<{ seq: number | null }>();
      const event: AgentEvent = {
        id: createId("evt"),
        runId,
        seq: (last?.seq ?? 0) + 1,
        timestamp: new Date().toISOString(),
        ...input,
      };
      await this.insertEvent(event);
      return event;
    });
  }

  transitionWithEvent(
    runId: string,
    updates: StatusUpdate,
    event: Pick<AgentEvent, "type" | "payload">,
  ): Promise<AgentEvent> {
    return this.serial(async () => {
      const last = await this.db
        .prepare("SELECT MAX(seq) AS seq FROM run_events WHERE run_id = ?")
        .bind(runId)
        .first<{ seq: number | null }>();
      const created: AgentEvent = {
        id: createId("evt"),
        runId,
        seq: (last?.seq ?? 0) + 1,
        timestamp: new Date().toISOString(),
        ...event,
      };
      await this.atomicStatusAndEvent(created, updates);
      return created;
    });
  }

  recordFinalUsage(
    runId: string,
    updates: Pick<StatusUpdate, "inputTokens" | "outputTokens">,
  ): Promise<void> {
    return this.serial(async () => {
      const current = await this.findById(runId);
      if (!current) throw new Error("Run not found.");
      if (!TERMINAL.has(current.status)) return;
      for (const tokens of [updates.inputTokens, updates.outputTokens]) {
        if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < 0))
          throw new Error("Invalid run usage.");
      }
      await this.db
        .prepare(
          `UPDATE runs SET input_tokens = COALESCE(?, input_tokens), output_tokens = COALESCE(?, output_tokens)
          WHERE id = ? AND user_id = ? AND status IN ('completed', 'failed', 'cancelled', 'interrupted')`,
        )
        .bind(
          updates.inputTokens ?? null,
          updates.outputTokens ?? null,
          runId,
          LOCAL_DESKTOP_USER_ID,
        )
        .run();
    });
  }

  async recoverInterruptedRuns(): Promise<Array<{ runId: string; status: "interrupted" }>> {
    const rows = (
      await this.db
        .prepare(
          "SELECT * FROM runs WHERE user_id = ? AND status IN ('queued','starting','running','waiting_approval','paused','cancelling')",
        )
        .bind(LOCAL_DESKTOP_USER_ID)
        .all<DesktopRunRow>()
    ).results;
    const recovered: Array<{ runId: string; status: "interrupted" }> = [];
    for (const run of rows) {
      const error =
        "Application or executor stopped before completion. Review previous changes before starting a new task; operations were not replayed.";
      await this.transitionWithEvent(
        run.id,
        { status: "interrupted", errorMessage: error },
        {
          type: "run.failed",
          payload: { error, interrupted: true, recoveredAfterRestart: true },
        },
      );
      recovered.push({ runId: run.id, status: "interrupted" });
    }
    return recovered;
  }

  async list(limit = 50): Promise<DesktopRunRow[]> {
    return (
      await this.db
        .prepare("SELECT * FROM runs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
        .bind(LOCAL_DESKTOP_USER_ID, Math.min(100, Math.max(1, limit)))
        .all<DesktopRunRow>()
    ).results;
  }

  findById(runId: string): Promise<DesktopRunRow | null> {
    return this.db
      .prepare("SELECT * FROM runs WHERE id = ? AND user_id = ? LIMIT 1")
      .bind(runId, LOCAL_DESKTOP_USER_ID)
      .first<DesktopRunRow>();
  }

  async listEvents(runId: string, afterSeq = -1): Promise<AgentEvent[]> {
    const rows = (
      await this.db
        .prepare(
          "SELECT * FROM run_events WHERE run_id = ? AND user_id = ? AND seq > ? ORDER BY seq ASC LIMIT 10000",
        )
        .bind(runId, LOCAL_DESKTOP_USER_ID, afterSeq)
        .all<EventRow>()
    ).results;
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      seq: row.seq,
      timestamp: row.created_at,
      type: row.type,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    }));
  }
}
