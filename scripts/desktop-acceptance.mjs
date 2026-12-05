import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const command = args.shift();
const value = (name) => {
  const index = args.indexOf(name);
  if (index < 0 || !args[index + 1] || args[index + 1].startsWith("--"))
    throw new Error(`Missing ${name}`);
  return args[index + 1];
};
const optional = (name) => (args.includes(name) ? value(name) : undefined);
const git = (...parameters) =>
  execFileSync("git", ["-C", root, ...parameters], { encoding: "utf8", windowsHide: true }).trim();
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
};
function sourceSnapshot() {
  const files = git("ls-files", "-z")
    .split("\0")
    .filter(Boolean)
    .map((file) => ({
      path: file,
      sha256: fs.existsSync(path.join(root, file)) ? sha256(path.join(root, file)) : null,
    }));
  const status = git("status", "--porcelain=v1", "--untracked-files=all");
  return {
    gitSha: git("rev-parse", "HEAD"),
    dirty: Boolean(status),
    status: status ? status.split(/\r?\n/) : [],
    lockfileSha256: sha256(path.join(root, "pnpm-lock.yaml")),
    trackedFiles: files,
    sourceTreeSha256: crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex"),
  };
}
function system() {
  return {
    platform: process.platform,
    windowsVersion: process.platform === "win32" ? os.version() : null,
    release: os.release(),
    arch: process.arch,
    node: process.version,
  };
}
function readManifest(file) {
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  if (manifest.schemaVersion !== 1 || !manifest.source?.gitSha || !manifest.source.sourceTreeSha256)
    throw new Error("Invalid acceptance manifest");
  return manifest;
}
function assertSource(manifest, expectedSha) {
  const actual = sourceSnapshot();
  if (manifest.source.gitSha !== expectedSha || actual.gitSha !== expectedSha)
    throw new Error("Source SHA differs from the requested installer source SHA");
  if (
    manifest.source.sourceTreeSha256 !== actual.sourceTreeSha256 ||
    manifest.source.lockfileSha256 !== actual.lockfileSha256
  )
    throw new Error("Source files or lockfile changed since the pre-build manifest");
  return actual;
}

if (command === "source") {
  const source = sourceSnapshot();
  const expected = optional("--expect-source-sha");
  if (expected && source.gitSha !== expected)
    throw new Error("Current checkout does not match expected source SHA");
  if (args.includes("--require-clean") && source.dirty)
    throw new Error("Clean source required; refusing to label a dirty build as the commit");
  const output = path.resolve(value("--output"));
  write(output, {
    schemaVersion: 1,
    kind: "pre-build-source",
    createdAt: new Date().toISOString(),
    source,
    system: system(),
    coverage: { offline: true, liveProviders: "NOT_RUN", installedArtifact: "NOT_RUN" },
  });
  console.log(
    JSON.stringify({
      output,
      gitSha: source.gitSha,
      dirty: source.dirty,
      lockfileSha256: source.lockfileSha256,
    }),
  );
} else if (command === "artifacts") {
  const manifest = readManifest(value("--manifest"));
  const current = assertSource(manifest, value("--expect-source-sha"));
  if (args.includes("--require-clean") && (current.dirty || manifest.source.dirty))
    throw new Error("Artifact evidence requires clean source");
  const release = path.resolve(
    optional("--release-dir") || path.join(root, "apps/desktop/release"),
  );
  const artifacts = fs
    .readdirSync(release)
    .filter((name) => name.endsWith(".exe"))
    .map((name) => {
      const file = path.join(release, name);
      return { name, path: file, bytes: fs.statSync(file).size, sha256: sha256(file) };
    });
  if (artifacts.length !== 1)
    throw new Error(`Expected exactly one NSIS installer, found ${artifacts.length}`);
  for (const relative of [
    "win-unpacked/EpoCanvas AI Workspace.exe",
    "win-unpacked/resources/app.asar",
  ]) {
    const file = path.join(release, relative);
    if (!fs.existsSync(file)) throw new Error(`Packaged artifact missing: ${relative}`);
    artifacts.push({
      name: relative,
      path: file,
      bytes: fs.statSync(file).size,
      sha256: sha256(file),
    });
  }
  const output = path.resolve(value("--output"));
  write(output, {
    ...manifest,
    kind: "windows-packaged-artifact",
    artifacts,
    artifactRecordedAt: new Date().toISOString(),
    artifactSystem: system(),
  });
  fs.writeFileSync(
    path.join(path.dirname(output), "SHA256SUMS.txt"),
    artifacts.map((artifact) => `${artifact.sha256}  ${artifact.name}`).join("\n") + "\n",
  );
  console.log(
    JSON.stringify({
      output,
      gitSha: manifest.source.gitSha,
      dirty: manifest.source.dirty,
      installerSha256: artifacts[0].sha256,
    }),
  );
} else if (command === "verify") {
  const manifest = readManifest(value("--manifest"));
  const source = assertSource(manifest, value("--expect-source-sha"));
  if (args.includes("--require-clean") && (source.dirty || manifest.source.dirty))
    throw new Error("Clean source required");
  const installer = path.resolve(value("--installer"));
  const artifact = manifest.artifacts?.find((item) => item.name === path.basename(installer));
  if (!artifact || sha256(installer) !== artifact.sha256)
    throw new Error("NSIS installer SHA256 is missing or does not match the source manifest");
  const expectedHash = optional("--expect-installer-sha256");
  if (expectedHash && artifact.sha256.toLowerCase() !== expectedHash.toLowerCase())
    throw new Error("Installer does not match the explicitly requested SHA256");
  console.log(
    JSON.stringify({
      verified: true,
      sourceSha: source.gitSha,
      dirty: source.dirty,
      installerSha256: artifact.sha256,
      system: system(),
    }),
  );
} else {
  throw new Error(
    "Usage: node scripts/desktop-acceptance.mjs source --output FILE [--require-clean] | artifacts --manifest FILE --expect-source-sha SHA --output FILE | verify --manifest FILE --expect-source-sha SHA --installer EXE [--expect-installer-sha256 HASH]",
  );
}
