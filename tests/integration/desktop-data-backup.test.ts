import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_DESKTOP_USER_ID, openDesktopSqlite } from "@ai-workspace/desktop-storage";
import { describe, expect, it } from "vitest";

const workspace = fileURLToPath(new URL("../../", import.meta.url));
const script = path.join(workspace, "scripts/desktop-data-backup.mjs");

describe("controlled desktop database backup and new-directory restore", () => {
  it("backs up actual SQLite data, validates hashes, never overwrites originals and excludes credentials", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "epocanvas-backup-"));
    const data = path.join(root, "original");
    const database = openDesktopSqlite(
      path.join(data, "epocanvas.sqlite"),
      path.join(workspace, "infra/migrations"),
    );
    try {
      await database.db
        .prepare("UPDATE users SET display_name = ? WHERE id = ?")
        .bind("Preserved test profile", LOCAL_DESKTOP_USER_ID)
        .run();
      fs.writeFileSync(path.join(data, "vault.json"), "sensitive-vault-test-marker");
      const backup = path.join(root, "backup.sqlite");
      const invoke = (...args: string[]) =>
        spawnSync(process.execPath, [script, ...args], { cwd: workspace, encoding: "utf8" });
      expect(invoke("unsupported", data, path.join(root, "unused.sqlite")).status).toBe(2);
      const result = invoke("backup", data, backup);
      expect(result.status, result.stderr).toBe(0);
      const manifest = JSON.parse(fs.readFileSync(`${backup}.manifest.json`, "utf8")) as {
        sha256: string;
        bytes: number;
      };
      expect(manifest.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(fs.readFileSync(backup).includes(Buffer.from("sensitive-vault-test-marker"))).toBe(
        false,
      );
      expect(invoke("backup", data, backup).status).toBe(1);
      const restoredPath = path.join(root, "restored");
      expect(invoke("restore", backup, restoredPath).status).toBe(0);
      const restored = openDesktopSqlite(
        path.join(restoredPath, "epocanvas.sqlite"),
        path.join(workspace, "infra/migrations"),
      );
      try {
        expect(
          await restored.db
            .prepare("SELECT display_name FROM users WHERE id = ?")
            .bind(LOCAL_DESKTOP_USER_ID)
            .first(),
        ).toMatchObject({ display_name: "Preserved test profile" });
      } finally {
        restored.close();
      }
      expect(fs.existsSync(path.join(restoredPath, "vault.json"))).toBe(false);
      expect(invoke("restore", backup, data).status).toBe(1);
      const bytes = fs.readFileSync(backup);
      bytes[0] = bytes[0]! ^ 0xff;
      fs.writeFileSync(backup, bytes);
      manifest.sha256 = createHash("sha256").update(bytes).digest("hex");
      manifest.bytes = bytes.length;
      fs.writeFileSync(`${backup}.manifest.json`, JSON.stringify(manifest));
      const badRestore = path.join(root, "bad-restore");
      const rejectedRestore = invoke("restore", backup, badRestore);
      expect(rejectedRestore.status, rejectedRestore.stderr).toBe(1);
      expect(rejectedRestore.stderr).toMatch(/database|sqlite/i);
      expect(fs.existsSync(badRestore)).toBe(false);
      expect(
        await database.db
          .prepare("SELECT display_name FROM users WHERE id = ?")
          .bind(LOCAL_DESKTOP_USER_ID)
          .first(),
      ).toMatchObject({ display_name: "Preserved test profile" });
      expect(fs.readFileSync(path.join(data, "vault.json"), "utf8")).toBe(
        "sensitive-vault-test-marker",
      );
    } finally {
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
