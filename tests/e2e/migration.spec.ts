import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, repositoryRoot } from "./fixtures/desktop";

test("G11: a pre-desktop database migrates once without losing existing conversations or preferences", async ({
  desktop,
}) => {
  const db = new DatabaseSync(path.join(desktop.userData, "epocanvas.sqlite"));
  const now = new Date().toISOString();
  try {
    db.exec("CREATE TABLE _local_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const name of ["0001_initial.sql", "0002_free_tier_budgets.sql"]) {
      db.exec(fs.readFileSync(path.join(repositoryRoot, "infra/migrations", name), "utf8"));
      db.prepare("INSERT INTO _local_migrations VALUES (?, ?)").run(name, now);
    }
    db.prepare(
      "INSERT INTO users (id, email, display_name, password_hash, password_salt, theme_preference, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'system', ?, ?)",
    ).run(
      "usr_local_desktop",
      "migration-fixture@example.invalid",
      "Migration fixture",
      "not-an-auth-key",
      "fixture",
      now,
      now,
    );
    db.prepare(
      "INSERT INTO conversations (id, user_id, title, provider_id, model_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "conv_migration_fixture",
      "usr_local_desktop",
      "Preserve migration 历史",
      "openai",
      "gpt-4o-mini",
      now,
      now,
    );
  } finally {
    db.close();
  }
  await desktop.start();
  const first = await desktop.page.evaluate(() =>
    window.epocanvas.chat.getConversation("conv_migration_fixture"),
  );
  expect(first.conversation.title).toBe("Preserve migration 历史");
  expect((await desktop.page.evaluate(() => window.epocanvas.projects.list())).projects).toEqual(
    [],
  );
  await desktop.restart();
  expect(
    await desktop.page.evaluate(() =>
      window.epocanvas.chat.getConversation("conv_migration_fixture"),
    ),
  ).toEqual(first);
  await desktop.stop();
  const migrated = new DatabaseSync(path.join(desktop.userData, "epocanvas.sqlite"), {
    readOnly: true,
  });
  try {
    const rows = migrated
      .prepare("SELECT name, COUNT(*) AS count FROM _local_migrations GROUP BY name ORDER BY name")
      .all();
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "0003_desktop_local.sql", count: 1 }),
      ]),
    );
    expect(rows.every((row) => row.count === 1)).toBe(true);
    expect(migrated.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally {
    migrated.close();
  }
});
