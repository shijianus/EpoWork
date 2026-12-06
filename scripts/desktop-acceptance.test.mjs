import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packagingProcesses } from "./desktop-acceptance.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "desktop-acceptance.mjs");
const node = process.execPath;

test(
  "Windows packaging inventory excludes its own query",
  { skip: process.platform !== "win32" },
  () => {
    const entries = packagingProcesses();
    assert.ok(
      entries.every(
        (entry) =>
          entry.Name?.toLowerCase() !== "powershell.exe" ||
          !entry.CommandLine?.includes("Get-CimInstance Win32_Process"),
      ),
      "Read-only inventory must not report its own PowerShell process as a packager",
    );
  },
);

function withTempDirectory(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "epowork-acceptance-test-"));
  try {
    return run(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function invoke(args) {
  return spawnSync(node, [script, ...args], { encoding: "utf8", windowsHide: true });
}

test("legacy pre-build manifest cannot become a successful package record", () => {
  withTempDirectory((directory) => {
    const legacy = path.join(directory, "legacy-source.json");
    const output = path.join(directory, "artifact-manifest.json");
    fs.writeFileSync(legacy, JSON.stringify({ schemaVersion: 1, kind: "pre-build-source" }));

    const result = invoke(["package", "--source-manifest", legacy, "--output", output]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /schemaVersion 2/);
    assert.equal(fs.existsSync(output), false);
  });
});

test("legacy artifacts shortcut is fail-closed without command exit evidence", () => {
  withTempDirectory((directory) => {
    const legacy = path.join(directory, "legacy-source.json");
    const output = path.join(directory, "artifact-manifest.json");
    fs.writeFileSync(legacy, JSON.stringify({ schemaVersion: 1, kind: "pre-build-source" }));

    const result = invoke([
      "artifacts",
      "--manifest",
      legacy,
      "--expect-source-sha",
      "deadbeef",
      "--output",
      output,
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cannot establish a package command or exit code/i);
    assert.equal(fs.existsSync(output), false);
  });
});

test("legacy manifests cannot pass installation verification", () => {
  withTempDirectory((directory) => {
    const legacy = path.join(directory, "legacy-artifact.json");
    fs.writeFileSync(
      legacy,
      JSON.stringify({ schemaVersion: 1, kind: "windows-packaged-artifact" }),
    );

    const result = invoke(["verify", "--manifest", legacy]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /schemaVersion 2/);
  });
});
