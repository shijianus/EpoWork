import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { backup, DatabaseSync } = process.getBuiltinModule("node:sqlite");

function digest(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function inspect(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;");
    const check = db.prepare("PRAGMA quick_check").all();
    if (check.length !== 1 || Object.values(check[0])[0] !== "ok")
      throw new Error("Database integrity check failed.");
    for (const table of [
      "users",
      "conversations",
      "messages",
      "runs",
      "run_events",
      "desktop_projects",
      "_local_migrations",
    ]) {
      if (
        !db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
      )
        throw new Error(`Missing desktop database table: ${table}`);
    }
    if (db.prepare("PRAGMA foreign_key_check").all().length)
      throw new Error("Database foreign key check failed.");
    return {
      migrations: db
        .prepare("SELECT name FROM _local_migrations ORDER BY name")
        .all()
        .map((row) => row.name),
    };
  } finally {
    db.close();
  }
}

export async function backupDesktopData(dataDirectory, destination) {
  const source = path.resolve(dataDirectory, "epocanvas.sqlite");
  const target = path.resolve(destination);
  if (!fs.existsSync(source))
    throw new Error("The selected data directory has no desktop database.");
  if (fs.existsSync(target) || fs.existsSync(`${target}.manifest.json`))
    throw new Error("Backup destination already exists; choose a new filename.");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  const sourceDb = new DatabaseSync(source, { readOnly: true });
  let published = false;
  let manifestPublished = false;
  try {
    const volume = fs.statfsSync(path.dirname(target), { bigint: true });
    const available = volume.bavail * volume.bsize;
    if (available < BigInt(fs.statSync(source).size) + 4_194_304n)
      throw new Error("Insufficient disk space for a safe SQLite backup.");
    await backup(sourceDb, temporary);
    const details = inspect(temporary);
    const manifest = {
      format: "epocanvas-desktop-database-v1",
      sha256: digest(temporary),
      bytes: fs.statSync(temporary).size,
      createdAt: new Date().toISOString(),
      ...details,
      scope:
        "SQLite conversations, usage, preferences, projects metadata and task history. Excludes project files, blobs and system-bound credentials; reauthorize providers after restore.",
    };
    // Hard links publish an already-written file without replacing an existing destination.
    fs.linkSync(temporary, target);
    published = true;
    fs.writeFileSync(`${target}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    manifestPublished = true;
    return { path: target, manifestPath: `${target}.manifest.json`, ...manifest };
  } catch (error) {
    if (published && !manifestPublished) fs.unlinkSync(target);
    throw error;
  } finally {
    sourceDb.close();
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export function restoreDesktopData(backupPath, destinationDirectory) {
  const source = path.resolve(backupPath);
  const manifest = JSON.parse(fs.readFileSync(`${source}.manifest.json`, "utf8"));
  if (
    manifest.format !== "epocanvas-desktop-database-v1" ||
    manifest.sha256 !== digest(source) ||
    manifest.bytes !== fs.statSync(source).size
  )
    throw new Error("Backup checksum, size or format does not match.");
  inspect(source);
  const destination = path.resolve(destinationDirectory);
  const volume = fs.statfsSync(path.dirname(destination), { bigint: true });
  if (volume.bavail * volume.bsize < BigInt(fs.statSync(source).size) + 4_194_304n)
    throw new Error("Insufficient disk space for a safe restore. Original data was preserved.");
  if (fs.existsSync(destination))
    throw new Error(
      "Restore requires a new data directory. Existing data will never be overwritten.",
    );
  fs.mkdirSync(destination, { recursive: false });
  const file = path.join(destination, "epocanvas.sqlite");
  try {
    fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
    if (digest(file) !== manifest.sha256)
      throw new Error("Restored database checksum does not match.");
    inspect(file);
    return {
      dataDirectory: destination,
      database: file,
      sha256: manifest.sha256,
      scope: manifest.scope,
      requiresProviderReauthorization: true,
    };
  } catch (error) {
    // This directory was exclusively created by this invocation. Preserve it for diagnosis.
    throw new Error(
      `Restore failed; original data and the diagnostic destination were preserved: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [operation, source, destination, ...extra] = process.argv.slice(2);
  if (!source || !destination || extra.length || !["backup", "restore"].includes(operation)) {
    console.error(
      "Usage: node scripts/desktop-data-backup.mjs backup <closed-app-data-directory> <new-backup.sqlite> | restore <backup.sqlite> <new-data-directory>",
    );
    process.exitCode = 2;
  } else {
    try {
      const result =
        operation === "backup"
          ? await backupDesktopData(source, destination)
          : restoreDesktopData(source, destination);
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Database maintenance failed.");
      process.exitCode = 1;
    }
  }
}
