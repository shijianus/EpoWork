import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_DESKTOP_USER_ID, openDesktopSqlite } from "@ai-workspace/desktop-storage";
import { backupDesktopData, restoreDesktopData } from "./data-maintenance.js";
import { createEngineeringEvidence } from "./engineering-evidence.js";

const migrations = fileURLToPath(new URL("../../../infra/migrations", import.meta.url));

describe("CLOSE-R3C data maintenance and evidence", () => {
  it("backs up WAL data, restores separately, rejects damaged data and refuses low space without changing originals", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "epowork-r3c-backup-"));
    const data = path.join(root, "data");
    const database = openDesktopSqlite(path.join(data, "epocanvas.sqlite"), migrations);
    try {
      await database.db
        .prepare("UPDATE users SET display_name = ? WHERE id = ?")
        .bind("真实备份", LOCAL_DESKTOP_USER_ID)
        .run();
      fs.writeFileSync(path.join(data, "vault.json"), "fixture-secret-not-exportable");
      const target = path.join(root, "backup.sqlite");
      const backup = await backupDesktopData(data, target);
      expect(backup.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(fs.readFileSync(target).includes(Buffer.from("fixture-secret-not-exportable"))).toBe(
        false,
      );
      expect(
        restoreDesktopData(target, path.join(root, "restored")).requiresProviderReauthorization,
      ).toBe(true);
      const restored = openDesktopSqlite(
        path.join(root, "restored", "epocanvas.sqlite"),
        migrations,
      );
      try {
        expect(
          (await restored.db
            .prepare("SELECT display_name FROM users WHERE id = ?")
            .bind(LOCAL_DESKTOP_USER_ID)
            .first()) as object,
        ).toMatchObject({ display_name: "真实备份" });
      } finally {
        restored.close();
      }
      expect(fs.existsSync(path.join(root, "restored", "vault.json"))).toBe(false);
      expect(() => restoreDesktopData(target, data)).toThrow(/new data directory/);
      const volume = vi
        .spyOn(fs, "statfsSync")
        .mockReturnValue({ bavail: 0n, bsize: 4096n } as never);
      await expect(backupDesktopData(data, path.join(root, "no-space.sqlite"))).rejects.toThrow(
        /disk space/,
      );
      volume.mockRestore();
      expect(fs.existsSync(path.join(root, "no-space.sqlite"))).toBe(false);
      const restoreVolume = vi
        .spyOn(fs, "statfsSync")
        .mockReturnValue({ bavail: 0n, bsize: 4096n } as never);
      expect(() => restoreDesktopData(target, path.join(root, "no-space-restore"))).toThrow(
        /disk space/,
      );
      restoreVolume.mockRestore();
      expect(fs.existsSync(path.join(root, "no-space-restore"))).toBe(false);
      expect(fs.readdirSync(root).filter((file) => file.endsWith(".tmp"))).toEqual([]);
      const manifestPath = `${target}.manifest.json`;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, bytes: manifest.bytes + 1 }));
      expect(() => restoreDesktopData(target, path.join(root, "bad-size"))).toThrow(
        /checksum|size|format/,
      );
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      fs.writeFileSync(target, "damaged sqlite");
      expect(() => restoreDesktopData(target, path.join(root, "corrupt"))).toThrow(
        /checksum|format/,
      );
      expect(fs.existsSync(path.join(root, "corrupt"))).toBe(false);
      expect(
        (await database.db
          .prepare("SELECT display_name FROM users WHERE id = ?")
          .bind(LOCAL_DESKTOP_USER_ID)
          .first()) as object,
      ).toMatchObject({ display_name: "真实备份" });
      expect(fs.readFileSync(path.join(data, "vault.json"), "utf8")).toBe(
        "fixture-secret-not-exportable",
      );
    } finally {
      vi.restoreAllMocks();
      database.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps actual failed terminal state despite model completion claims and marks absent tests", () => {
    const evidence = createEngineeringEvidence({
      appVersion: "0.1.0",
      project: null,
      fileSnapshots: [],
      run: {
        id: "run_example",
        project_id: null,
        status: "failed",
        model_id: "fixture",
        prompt: "test",
        error_message: "command failed",
      },
      events: [
        {
          id: "evt_result",
          runId: "run_example",
          seq: 1,
          type: "message.completed",
          timestamp: new Date().toISOString(),
          payload: { text: "Everything completed successfully" },
        },
      ],
    });
    expect(evidence.actualTerminalState).toBe("FAILED");
    expect(evidence.testResults.status).toBe("NOT_RUN_OR_NOT_RECORDED");
    expect(evidence.projectVersion.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
