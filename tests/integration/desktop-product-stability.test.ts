import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DesktopProjectRepository,
  DesktopRunRepository,
  openDesktopSqlite,
} from "@ai-workspace/desktop-storage";
import { LocalProjectExecutor } from "@ai-workspace/local-executor";
import { describe, expect, it } from "vitest";

const migrations = fileURLToPath(new URL("../../infra/migrations", import.meta.url));

describe("CLOSE-R3C bounded current stability", () => {
  it("persists 100 actual offline task lifecycles with guarded terminal states across reopen", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "epowork-r3c-state-"));
    const databasePath = path.join(root, "epocanvas.sqlite");
    let database = openDesktopSqlite(databasePath, migrations);
    try {
      const project = await new DesktopProjectRepository(database.db).createOrOpen({
        name: "State acceptance",
        rootPath: path.join(root, "project"),
      });
      const ids: Array<{ id: string; status: string }> = [];
      for (let cycle = 0; cycle < 100; cycle += 1) {
        const runs = new DesktopRunRepository(database.db);
        const run = await runs.create({
          projectId: project.id,
          harnessId: "offline-state-acceptance",
          modelId: "no-provider-request",
          prompt: `controlled lifecycle ${cycle + 1}`,
        });
        await runs.transitionWithEvent(
          run.id,
          { status: "running" },
          { type: "run.started", payload: { offline: true } },
        );
        const status = (["completed", "failed", "cancelled", "interrupted"] as const)[cycle % 4]!;
        if (status === "cancelled")
          await runs.transitionWithEvent(
            run.id,
            { status: "cancelling" },
            { type: "run.cancelling", payload: {} },
          );
        await runs.transitionWithEvent(
          run.id,
          { status },
          {
            type:
              status === "completed"
                ? "run.completed"
                : status === "cancelled"
                  ? "run.cancelled"
                  : "run.failed",
            payload:
              status === "interrupted"
                ? { interrupted: true, error: "controlled restart boundary" }
                : {},
          },
        );
        await expect(runs.transition(run.id, "running")).rejects.toThrow(/terminal/);
        expect((await runs.findById(run.id))?.status).toBe(status);
        const events = await runs.listEvents(run.id);
        expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
        ids.push({ id: run.id, status });
        if ((cycle + 1) % 20 === 0) {
          database.close();
          database = openDesktopSqlite(databasePath, migrations);
          expect(await new DesktopRunRepository(database.db).recoverInterruptedRuns()).toEqual([]);
        }
      }
      const reopened = new DesktopRunRepository(database.db);
      for (const { id, status } of ids) expect((await reopened.findById(id))?.status).toBe(status);
      expect(Object.values(database.raw.prepare("PRAGMA quick_check").get()!)[0]).toBe("ok");
      expect(database.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Twenty real fsync-backed save races need an explicit Windows I/O budget.
  it("preserves exactly one winner for 20 repeated simultaneous revision saves and concurrent reads", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "epowork-r3c-revisions-"));
    fs.writeFileSync(path.join(root, "source.mjs"), "export const value = 0;\n");
    const first = new LocalProjectExecutor(root);
    const second = new LocalProjectExecutor(root);
    try {
      for (let cycle = 0; cycle < 20; cycle += 1) {
        const baseline = await first.readFileSnapshot("source.mjs");
        const values = [
          `export const value = ${cycle * 2 + 1};\n`,
          `export const value = ${cycle * 2 + 2};\n`,
        ];
        const results = await Promise.allSettled([
          first.writeFile("source.mjs", values[0]!, { expectedRevision: baseline.revision }),
          second.writeFile("source.mjs", values[1]!, { expectedRevision: baseline.revision }),
          first.readFileSnapshot("source.mjs"),
          second.readFileSnapshot("source.mjs"),
        ]);
        expect(results.slice(0, 2).filter((result) => result.status === "fulfilled")).toHaveLength(
          1,
        );
        const loser = results
          .slice(0, 2)
          .find((result) => result.status === "rejected") as PromiseRejectedResult;
        expect(String(loser.reason)).toMatch(/REVISION_CONFLICT/);
        const current = await first.readFileSnapshot("source.mjs");
        expect(values).toContain(current.content);
        expect(current.revision).not.toBe(baseline.revision);
        expect(fs.readdirSync(root).filter((file) => /\.epowork-write-/.test(file))).toEqual([]);
      }
    } finally {
      await first.cleanup();
      await second.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
