import path from "node:path";
import { pathToFileURL } from "node:url";
import { backupDesktopData, restoreDesktopData } from "./desktop-data-backup-core.mjs";

export { backupDesktopData, restoreDesktopData };

async function main() {
  const [operation, source, destination, ...extra] = process.argv.slice(2);
  if (!source || !destination || extra.length || !["backup", "restore"].includes(operation)) {
    console.error(
      "Usage: node scripts/desktop-data-backup.mjs backup <closed-app-data-directory> <new-backup.sqlite> | restore <backup.sqlite> <new-data-directory>",
    );
    process.exitCode = 2;
    return;
  }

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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main();
}
