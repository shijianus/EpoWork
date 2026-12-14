import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  restoreLaunchCommand,
  verifiedBackupResult,
  verifiedRestoreResult,
} from "./settings-maintenance.js";

const backup = {
  canceled: false,
  path: "D:\\备份\\snapshot.sqlite",
  manifestPath: "D:\\备份\\snapshot.sqlite.manifest.json",
  sha256: "a".repeat(64),
  bytes: 24576,
  scope: "SQLite history and preferences; excludes provider credentials.",
};
const restore = {
  canceled: false,
  dataDirectory: "D:\\恢复 数据\\EpoCanvas-restored-data_123",
  database: "D:\\恢复 数据\\EpoCanvas-restored-data_123\\epocanvas.sqlite",
  sha256: backup.sha256,
  scope: backup.scope,
  requiresProviderReauthorization: true,
};

describe("Settings maintenance IPC results", () => {
  it("treats canceled dialog replies as cancellation even when no result fields exist", () => {
    expect(verifiedBackupResult({ canceled: true })).toBeNull();
    expect(verifiedRestoreResult({ canceled: true })).toBeNull();
  });

  it("keeps the backup and manifest paths, bytes, checksum and scope returned by IPC", () => {
    expect(verifiedBackupResult(backup)).toEqual({
      path: backup.path,
      manifestPath: backup.manifestPath,
      sha256: backup.sha256,
      bytes: backup.bytes,
      scope: backup.scope,
    });
  });

  it.each([
    { path: undefined },
    { manifestPath: "" },
    { sha256: "not-a-checksum" },
    { bytes: undefined },
    { bytes: -1 },
    { bytes: Number.NaN },
    { scope: undefined },
  ])("does not report an incomplete backup as verified (%j)", (missing) => {
    expect(() => verifiedBackupResult({ ...backup, ...missing })).toThrow(/unverified/);
  });

  it("preserves the exact directory returned by restore instead of guessing the destination", () => {
    expect(verifiedRestoreResult(restore)).toEqual({
      dataDirectory: restore.dataDirectory,
      database: restore.database,
      sha256: restore.sha256,
      scope: restore.scope,
    });
  });

  it.each([
    { dataDirectory: undefined },
    { database: "" },
    { sha256: undefined },
    { scope: " " },
    { requiresProviderReauthorization: undefined },
    { requiresProviderReauthorization: false },
  ])("does not offer an incomplete restore as verified data (%j)", (missing) => {
    expect(() => verifiedRestoreResult({ ...restore, ...missing })).toThrow(/Do not open/);
  });
});

describe("Settings Windows restore launch command", () => {
  it("accepts a quoted shortcut target with spaces and returns only a command for the chosen paths", () => {
    const result = restoreLaunchCommand(
      restore.dataDirectory,
      '  "C:\\Users\\中文 user\\Programs\\EpoCanvas AI Workspace.exe"  ',
    );
    expect(result.error).toBeUndefined();
    expect(result.command).toContain("EPOCANVAS_USER_DATA");
    expect(result.command).toContain(
      "'C:\\Users\\中文 user\\Programs\\EpoCanvas AI Workspace.exe'",
    );
    expect(result.command).toContain(restore.dataDirectory);
    expect(result.command).not.toContain("EPOWORK_DATA_DIR");
  });

  it("accepts a UNC installation path without inventing a default install location", () => {
    expect(
      restoreLaunchCommand(restore.dataDirectory, "\\\\server\\apps\\EpoCanvas AI Workspace.exe")
        .error,
    ).toBeUndefined();
  });

  it.each([
    "",
    "EpoCanvas AI Workspace.exe",
    "%LOCALAPPDATA%\\Programs\\EpoCanvas AI Workspace.exe",
    "C:EpoCanvas.exe",
    "C:\\Apps\\EpoCanvas.lnk",
    '"C:\\Apps\\EpoCanvas.exe" --user-data-dir=D:\\other',
    "C:\\Apps\\EpoCanvas.exe\nWrite-Output injected",
    "C:\\Apps\\EpoCanvas?.exe",
    "& 'C:\\Apps\\EpoCanvas.exe'",
  ])("rejects an ambiguous or non-executable shortcut target (%s)", (input) => {
    expect(restoreLaunchCommand(restore.dataDirectory, input)).toEqual({
      error: expect.any(String),
    });
  });

  it("refuses to generate a startup command for a relative restored directory", () => {
    expect(
      restoreLaunchCommand("restored-data", "C:\\Apps\\EpoCanvas.exe").command,
    ).toBeUndefined();
  });
});

// Execute the generated PowerShell program with a launch probe, not the app or a Provider.
// This checks real shell quoting, process-scope environment selection and cleanup on error.
describe.skipIf(process.platform !== "win32")("Settings command in Windows PowerShell", () => {
  it.each([
    { previous: undefined, fail: false, database: "present" },
    { previous: "D:\\original user data", fail: false, database: "present" },
    { previous: "D:\\original user data", fail: true, database: "present" },
    { previous: "D:\\original user data", fail: false, database: "missing" },
    { previous: undefined, fail: false, database: "empty" },
  ])(
    "selects only an existing non-empty database and restores the prior environment (%j)",
    ({ previous, fail, database }) => {
      const dataDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), "恢复 O'Brien $(throw 'injected') "),
      );
      onTestFinished(() => fs.rmSync(dataDirectory, { recursive: true, force: true }));
      if (database !== "missing") {
        fs.writeFileSync(
          path.join(dataDirectory, "epocanvas.sqlite"),
          database === "empty" ? "" : "probe",
        );
      }
      const executable = "C:\\Apps O'Brien\\$(throw 'injected')\\EpoCanvas AI Workspace.exe";
      const result = restoreLaunchCommand(dataDirectory, executable);
      expect(result.error).toBeUndefined();
      const environment = { ...process.env };
      delete environment.EPOCANVAS_USER_DATA;
      if (previous !== undefined) environment.EPOCANVAS_USER_DATA = previous;
      const script = `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$script:epocanvasObserved = $null
$epocanvasCaught = $false
function Start-Process {
  param([string]$FilePath, [switch]$Wait, [string]$ErrorAction)
  $script:epocanvasObserved = @{
    executable = $FilePath
    data = $env:EPOCANVAS_USER_DATA
    wait = [bool]$Wait
    errorAction = $ErrorAction
  }
  ${fail ? "throw 'launch probe failure'" : ""}
}
try {
${result.command}
} catch {
  $epocanvasCaught = $true
}
[ordered]@{
  observed = $script:epocanvasObserved
  after = [Environment]::GetEnvironmentVariable('EPOCANVAS_USER_DATA', 'Process')
  caught = $epocanvasCaught
} | ConvertTo-Json -Depth 4 -Compress
`;
      const observed = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          env: environment,
          encoding: "utf8",
          timeout: 15_000,
          windowsHide: true,
        },
      );
      expect(observed.error).toBeUndefined();
      expect(observed.status, observed.stderr).toBe(0);
      expect(JSON.parse(observed.stdout.replace(/^\uFEFF/, "").trim())).toEqual({
        observed:
          database === "present"
            ? { executable, data: dataDirectory, wait: true, errorAction: "Stop" }
            : null,
        after: previous ?? null,
        caught: fail || database !== "present",
      });
    },
    20_000,
  );
});
