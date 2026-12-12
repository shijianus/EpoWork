import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type * as sqlite from "node:sqlite";
import { test, expect } from "./fixtures/desktop";

test("R3C fixed 60-minute offline desktop working session", async ({ desktop }, info) => {
  test.skip(
    process.env.EPOCANVAS_RUN_OFFLINE_SOAK !== "1",
    "Separate required 60-minute gate; run with explicit offline-soak flag.",
  );
  test.setTimeout(65 * 60_000);
  const started = performance.now();
  const record: {
    startedAt: string;
    finishedAt?: string;
    elapsedMs?: number;
    iterations: number;
    samples: unknown[];
    outcome: string;
  } = {
    startedAt: new Date().toISOString(),
    iterations: 0,
    samples: [],
    outcome: "RUNNING",
  };
  const report = info.outputPath("offline-soak.json");
  const save = () => fs.writeFileSync(report, JSON.stringify(record, null, 2) + "\n");
  fs.mkdirSync(path.dirname(report), { recursive: true });
  save();
  try {
    await desktop.start();
    const projects: Array<{ id: string; root: string }> = [];
    for (let index = 0; index < 3; index += 1) {
      const root = path.join(desktop.root, `soak project ${index}`);
      fs.mkdirSync(root);
      for (let directory = 0; directory < 15; directory += 1) {
        const folder = path.join(root, `folder-${directory}`);
        fs.mkdirSync(folder);
        for (let file = 0; file < 80; file += 1)
          fs.writeFileSync(
            path.join(folder, `file-${file}.mjs`),
            `export const value = ${file};\n`,
          );
      }
      const result = await desktop.page.evaluate(
        (rootPath) => window.epocanvas.projects.open({ rootPath, name: "Soak project" }),
        root,
      );
      projects.push({ id: result.project.id, root });
    }
    const { conversation } = await desktop.page.evaluate(() =>
      window.epocanvas.chat.createConversation({
        title: "Offline seeded long history",
        providerId: "openai",
        modelId: "gpt-6.1-sol",
      }),
    );
    const dbPath = (await desktop.page.evaluate(() => window.epocanvas.getInfo())).dbPath;
    await desktop.app.evaluate(
      (_electron, { databasePath, conversationId }) => {
        const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof sqlite;
        const database = new DatabaseSync(databasePath);
        try {
          const statement = database.prepare(
            "INSERT INTO messages (id, conversation_id, user_id, role, content_json, model_id, status, seq, created_at) VALUES (?, ?, 'usr_local_desktop', 'user', ?, NULL, 'completed', ?, ?)",
          );
          database.exec("BEGIN IMMEDIATE");
          for (let index = 1; index <= 250; index += 1)
            statement.run(
              `soak-fixture-${index}`,
              conversationId,
              JSON.stringify({
                text: `Offline history fixture ${index}: ${"bounded-history ".repeat(100)}`,
              }),
              index,
              new Date().toISOString(),
            );
          database.exec("COMMIT");
        } finally {
          database.close();
        }
      },
      { databasePath: dbPath, conversationId: conversation.id },
    );
    const sample = async () => {
      const runtime = await desktop.app.evaluate(({ app }, databasePath) => {
        const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof sqlite;
        const database = new DatabaseSync(databasePath, { readOnly: true });
        try {
          return {
            metrics: app.getAppMetrics(),
            mainPid: process.pid,
            integrity: database.prepare("PRAGMA quick_check").all(),
            foreignKeys: database.prepare("PRAGMA foreign_key_check").all(),
          };
        } finally {
          database.close();
        }
      }, dbPath);
      expect(Object.values(runtime.integrity[0]!)[0]).toBe("ok");
      expect(runtime.foreignKeys).toEqual([]);
      expect(desktop.logs.filter((line) => line.startsWith("[pageerror]"))).toEqual([]);
      expect(
        (await desktop.page.evaluate(() => window.epocanvas.settings.get())).providers,
      ).toEqual([]);
      record.samples.push({
        at: new Date().toISOString(),
        elapsedMs: performance.now() - started,
        runtime,
        diagnosticBytes: Buffer.byteLength(desktop.logs.join("\n")),
        databaseBytes: fs.statSync(dbPath).size,
        walBytes: fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0,
      });
      save();
    };
    await sample();
    while (performance.now() - started < 60 * 60_000) {
      const project = projects[record.iterations % projects.length]!;
      const listed = await desktop.page.evaluate(
        (id) => window.epocanvas.projects.listFiles(id),
        project.id,
      );
      expect(listed.files).toHaveLength(1200);
      const relPath = "folder-0/file-0.mjs";
      const original = await desktop.page.evaluate(
        ({ id, file }) => window.epocanvas.projects.readFile(id, file),
        { id: project.id, file: relPath },
      );
      const content = `export const iteration = ${record.iterations};\n`;
      await desktop.page.evaluate(
        ({ id, file, value, revision }) =>
          window.epocanvas.projects.writeFile(id, file, value, revision),
        { id: project.id, file: relPath, value: content, revision: original.revision },
      );
      expect(fs.readFileSync(path.join(project.root, relPath), "utf8")).toBe(content);
      await expect(
        desktop.page.evaluate(
          async ({ id, file, revision }) => {
            try {
              await window.epocanvas.projects.writeFile(id, file, "stale", revision);
              return "unexpected save";
            } catch (error) {
              return String(error);
            }
          },
          { id: project.id, file: relPath, revision: original.revision },
        ),
      ).resolves.toMatch(/FILE_CONFLICT/);
      const history = await desktop.page.evaluate(
        (id) => window.epocanvas.chat.getConversation(id),
        conversation.id,
      );
      expect(history.messages).toHaveLength(100);
      expect(history.messages.at(-1)?.seq).toBe(250);
      await desktop.page
        .getByRole("button", { name: record.iterations % 2 ? "Chat" : "Projects", exact: true })
        .click();
      record.iterations += 1;
      if (record.iterations % 20 === 0) await desktop.restart();
      if (record.iterations % 5 === 0) await sample();
      save();
      await desktop.page.waitForTimeout(
        Math.min(30_000, Math.max(0, 60 * 60_000 - (performance.now() - started))),
      );
    }
    await sample();
    const mainPid = await desktop.app.evaluate(() => process.pid);
    await desktop.stop();
    await expect
      .poll(() => {
        try {
          process.kill(mainPid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
    record.outcome = "PASS_FINITE_OFFLINE_SESSION";
  } catch (error) {
    record.outcome = `FAIL: ${String(error)}`;
    throw error;
  } finally {
    record.elapsedMs = performance.now() - started;
    record.finishedAt = new Date().toISOString();
    save();
    await info.attach("offline-soak-measurements", {
      path: report,
      contentType: "application/json",
    });
  }
});
