import fs from "node:fs";
import path from "node:path";
import type * as NodeSqlite from "node:sqlite";
import type { D1DatabaseLike, D1PreparedStatementLike } from "@ai-workspace/database";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof NodeSqlite;

export const LOCAL_DESKTOP_USER_ID = "usr_local_desktop";

type WriteResult = Awaited<ReturnType<D1PreparedStatementLike["run"]>>;

export interface DesktopSqliteDatabase extends D1DatabaseLike {
  batch(statements: D1PreparedStatementLike[]): Promise<WriteResult[]>;
  /** Checks actual affected rows before committing; any mismatch rolls back the whole batch. */
  batchChecked(
    statements: D1PreparedStatementLike[],
    expectedChanges: number[],
  ): Promise<WriteResult[]>;
}

/**
 * Wraps Node 22+ built-in `node:sqlite` (`DatabaseSync`) behind `D1DatabaseLike` for zero-native-rebuild Desktop storage.
 */
export function openDesktopSqlite(
  dbPath: string,
  migrationsDir: string,
): {
  db: DesktopSqliteDatabase;
  raw: NodeSqlite.DatabaseSync;
  close: () => void;
} {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new DatabaseSync(dbPath);
  const integrity = sqlite.prepare("PRAGMA quick_check").get() as Record<string, unknown>;
  if (Object.values(integrity)[0] !== "ok") {
    sqlite.close();
    throw new Error(
      "The local database integrity check failed. The database was preserved; restore a verified backup into a new data directory.",
    );
  }
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS _local_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of migrationFiles) {
    const applied = sqlite
      .prepare("SELECT name FROM _local_migrations WHERE name = ? LIMIT 1")
      .get(file) as { name: string } | undefined;
    if (applied) continue;

    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    sqlite.exec("BEGIN IMMEDIATE;");
    try {
      sqlite.exec(sql);
      sqlite
        .prepare("INSERT INTO _local_migrations (name, applied_at) VALUES (?, ?)")
        .run(file, new Date().toISOString());
      sqlite.exec("COMMIT;");
    } catch (error) {
      sqlite.exec("ROLLBACK;");
      sqlite.close();
      throw error;
    }
  }

  // Ensure default local desktop profile exists for foreign-key consistency
  const existingUser = sqlite
    .prepare("SELECT id FROM users WHERE id = ? LIMIT 1")
    .get(LOCAL_DESKTOP_USER_ID) as { id: string } | undefined;
  if (!existingUser) {
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO users (id, email, display_name, password_hash, password_salt, theme_preference, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'system', ?, ?)`,
      )
      .run(
        LOCAL_DESKTOP_USER_ID,
        "local@epocanvas.desktop",
        "Local Workspace",
        "desktop-local",
        "desktop-local",
        now,
        now,
      );
  }

  const statementInputs = new WeakMap<
    D1PreparedStatementLike,
    { sql: string; params: unknown[] }
  >();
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
      all: async <T>() => {
        const rows = sqlite.prepare(sql).all(...(params as never[])) as T[];
        return { results: rows };
      },
      run: async () => {
        const info = sqlite.prepare(sql).run(...(params as never[]));
        return { success: true, meta: { changes: Number(info.changes) } };
      },
    };
    statementInputs.set(statement, { sql, params });
    return statement;
  };

  const executeBatch = (
    statements: D1PreparedStatementLike[],
    expectedChanges?: number[],
  ): WriteResult[] => {
    if (
      expectedChanges &&
      (expectedChanges.length !== statements.length ||
        expectedChanges.some((changes) => !Number.isSafeInteger(changes) || changes < 0))
    )
      throw new Error("Invalid batch change expectations.");
    const inputs = statements.map((statement) => {
      const input = statementInputs.get(statement);
      if (!input) throw new Error("Statement belongs to a different database adapter.");
      return input;
    });
    sqlite.exec("BEGIN IMMEDIATE;");
    try {
      const results = inputs.map(({ sql, params }, index) => {
        const result = sqlite.prepare(sql).run(...(params as never[]));
        const changes = Number(result.changes);
        if (expectedChanges && changes !== expectedChanges[index])
          throw new Error(
            `SQLite batch statement ${index + 1}: expected ${expectedChanges[index]} changes, got ${changes}.`,
          );
        return { success: true, meta: { changes } };
      });
      sqlite.exec("COMMIT;");
      return results;
    } catch (error) {
      if (sqlite.isTransaction) sqlite.exec("ROLLBACK;");
      throw error;
    }
  };

  return {
    db: {
      prepare: (q: string) => makeStmt(q),
      batch: async (statements) => executeBatch(statements),
      batchChecked: async (statements, expectedChanges) =>
        executeBatch(statements, expectedChanges),
    },
    raw: sqlite,
    close: () => sqlite.close(),
  };
}
