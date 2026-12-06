import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { currentSourceSnapshot, packagingProcesses } from "./desktop-acceptance.mjs";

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

test("source digest ignores mtime changes and detects byte changes in an independent Git repo", () => {
  withTempDirectory((directory) => {
    const git = (...args) =>
      execFileSync("git", ["-C", directory, ...args], {
        encoding: "utf8",
        windowsHide: true,
      }).trim();
    git("init", "--template=");
    git("config", "core.autocrlf", "false");
    git("config", "core.hooksPath", path.join(directory, ".git", "hooks"));
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({ name: "source-snapshot-fixture", private: true }),
    );
    fs.writeFileSync(path.join(directory, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const sourceFile = path.join(directory, "source.txt");
    fs.writeFileSync(sourceFile, "before\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Acceptance Test",
      "-c",
      "user.email=acceptance@example.invalid",
      "commit",
      "--no-gpg-sign",
      "-m",
      "Create isolated source snapshot fixture",
    );

    const before = currentSourceSnapshot(directory);
    assert.equal(before.gitSha, git("rev-parse", "HEAD"));
    assert.equal(before.dirty, false);
    assert.deepEqual(before.status, []);
    assert.deepEqual(
      before.trackedFiles.map((file) => file.path),
      ["package.json", "pnpm-lock.yaml", "source.txt"],
    );

    for (const file of before.trackedFiles) {
      const absolute = path.join(directory, file.path);
      const stat = fs.statSync(absolute);
      fs.utimesSync(absolute, stat.atime, new Date(stat.mtimeMs + 60_000));
    }
    const touched = currentSourceSnapshot(directory);
    assert.equal(touched.gitSha, before.gitSha);
    assert.equal(touched.sourceTreeSha256, before.sourceTreeSha256);
    assert.equal(touched.dirty, false);
    assert.deepEqual(touched.status, []);
    for (const [index, file] of touched.trackedFiles.entries()) {
      assert.notEqual(file.modifiedAt, before.trackedFiles[index].modifiedAt);
      assert.equal(file.bytes, before.trackedFiles[index].bytes);
      assert.equal(file.sha256, before.trackedFiles[index].sha256);
    }
    assert.notEqual(touched.packageJson.modifiedAt, before.packageJson.modifiedAt);
    assert.notEqual(touched.lockfile.modifiedAt, before.lockfile.modifiedAt);

    fs.writeFileSync(sourceFile, "change\n");
    const changed = currentSourceSnapshot(directory);
    assert.equal(changed.gitSha, before.gitSha);
    assert.notEqual(changed.sourceTreeSha256, touched.sourceTreeSha256);
    assert.equal(changed.dirty, true);
    assert.deepEqual(
      changed.status.map((entry) => entry.trim()),
      ["M source.txt"],
    );
    const touchedSource = touched.trackedFiles.find((file) => file.path === "source.txt");
    const changedSource = changed.trackedFiles.find((file) => file.path === "source.txt");
    assert.equal(changedSource.bytes, touchedSource.bytes);
    assert.notEqual(changedSource.sha256, touchedSource.sha256);
  });
});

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
