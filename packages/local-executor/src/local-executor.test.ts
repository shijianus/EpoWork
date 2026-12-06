import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalProjectExecutor,
  buildSafeChildEnv,
  resolveInsideProject,
  scaffoldLocalProject,
} from "./index.js";

const tempDirs: string[] = [];
const executors: LocalProjectExecutor[] = [];
function makeTempDir(prefix = "epocanvas-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function executorAt(root: string): LocalProjectExecutor {
  const executor = new LocalProjectExecutor(root);
  executors.push(executor);
  return executor;
}
async function waitFor(predicate: () => boolean, timeoutMs = 7000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Timed out waiting for real process evidence");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(executors.splice(0).map((executor) => executor.cleanup()));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("local-executor real project filesystem, git and shell", () => {
  it("the Node starter actually validates source syntax and runs a real assertion test", async () => {
    const root = path.join(makeTempDir(), "verified-node-starter");
    await scaffoldLocalProject(root, "Verified Node starter", "node-ts");
    const executor = executorAt(root);
    expect((await executor.execCommand("npm test")).exitCode).toBe(0);
    expect((await executor.execCommand("npm run build")).exitCode).toBe(0);
    const current = await executor.readFileSnapshot("src/index.mjs");
    await executor.writeFile("src/index.mjs", "export const broken = ;\n", {
      expectedRevision: current.revision,
    });
    const failed = await executor.execCommand("npm run build");
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).toContain("SyntaxError");
    expect(failed.stdout).not.toMatch(/^Build check OK$/m);
  }, 20_000);

  it("blocks traversal, absolute/UNC/ADS/device paths and junctions both outside and inside root", () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret");
    fs.mkdirSync(path.join(root, "inner"));
    fs.symlinkSync(
      outside,
      path.join(root, "escape-link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    fs.symlinkSync(
      path.join(root, "inner"),
      path.join(root, "inside-link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    for (const invalid of [
      "../secret.txt",
      "..\\secret.txt",
      "/etc/passwd",
      "C:\\secret",
      "C:secret",
      "\\\\server\\share",
      "\\rooted",
      "file:ads",
      "NUL.txt",
      "escape-link/secret.txt",
      "escape-link/new/a.txt",
      "inside-link/new.txt",
    ])
      expect(() => resolveInsideProject(root, invalid)).toThrow();
    expect(resolveInsideProject(root, "src/index.ts")).toBe(
      path.join(fs.realpathSync(root), "src/index.ts"),
    );
    expect(() => new LocalProjectExecutor(path.join(root, "escape-link"))).toThrow();
  });
  it("scaffolds a new project, edits real files, runs build and strips all non-allowlisted env", async () => {
    const root = path.join(makeTempDir(), "new-project");
    await scaffoldLocalProject(root, "Demo App", "node-ts");
    const executor = executorAt(root);
    expect(await executor.listFiles()).toEqual(
      expect.arrayContaining(["package.json", "src/index.mjs"]),
    );
    await executor.writeFile("src/hello.txt", "hello local desktop");
    expect(await executor.readFile("src/hello.txt")).toBe("hello local desktop");
    expect(await executor.grepFiles("hello local desktop")).toEqual([
      { path: "src/hello.txt", line: 1, text: "hello local desktop" },
    ]);
    const built = await executor.execCommand("npm run build");
    expect(built.exitCode, built.stderr).toBe(0);
    expect(built.stdout).toContain("Build check OK");
    for (const key of [
      "OPENAI_API_KEY",
      "UNKNOWN_SERVICE_SECRET",
      "NODE_OPTIONS",
      "GIT_CONFIG_COUNT",
      "npm_config_userconfig",
      "HTTP_PROXY",
    ])
      vi.stubEnv(key, "should-never-be-in-child");
    const result = await executor.execCommand(
      "node -e \"console.log(['OPENAI_API_KEY','UNKNOWN_SERVICE_SECRET','NODE_OPTIONS','GIT_CONFIG_COUNT','npm_config_userconfig','HTTP_PROXY'].every(k=>!process.env[k]) ? 'STRIPPED' : 'LEAKED')\"",
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("STRIPPED");
    expect((await executor.gitStatus()).clean).toBe(false);
  });
  it("uses a positive environment allowlist including case-insensitive Windows keys", () => {
    const safe = buildSafeChildEnv({
      PATH: process.env.PATH,
      SystemRoot: "C:\\Windows",
      unknown: "secret",
      node_options: "evil",
      GIT_SSH_COMMAND: "evil",
      AWS_SECRET_ACCESS_KEY: "secret",
      USERPROFILE: "private",
    });
    expect(safe.SystemRoot).toBe("C:\\Windows");
    expect(Object.keys(safe).sort()).toEqual(["PATH", "SystemRoot"]);
  });
  it("never creates over existing empty or populated directories and separates existing open", async () => {
    const root = makeTempDir();
    const before = fs.readdirSync(root);
    await expect(scaffoldLocalProject(root, "No overwrite", "blank")).rejects.toThrow(
      "PROJECT_EXISTS",
    );
    expect(fs.readdirSync(root)).toEqual(before);
    fs.writeFileSync(path.join(root, "keep.txt"), "untouched");
    await expect(scaffoldLocalProject(root, "No overwrite", "node-ts")).rejects.toThrow(
      "PROJECT_EXISTS",
    );
    expect(await executorAt(root).readFile("keep.txt")).toBe("untouched");
  });
  it("protects secrets, links, special files and directories across read/write/delete/list/grep", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    fs.writeFileSync(path.join(root, ".env.local"), "SECRET_VALUE");
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".git", "config"), "PRIVATE_CONFIG");
    fs.writeFileSync(path.join(root, "private.pem"), "SECRET_KEY");
    fs.mkdirSync(path.join(root, "directory"));
    for (const file of [".env.local", ".git/config", "private.pem"]) {
      await expect(executor.readFile(file)).rejects.toThrow();
      await expect(executor.writeFile(file, "bad")).rejects.toThrow();
      await expect(executor.deleteFile(file)).rejects.toThrow();
    }
    await expect(executor.writeFile("directory", "bad")).rejects.toThrow("directory");
    await expect(executor.deleteFile("directory")).rejects.toThrow();
    fs.writeFileSync(path.join(root, "normal.txt"), "public");
    fs.linkSync(path.join(root, "normal.txt"), path.join(root, "hardlink.txt"));
    await expect(executor.readFile("hardlink.txt")).rejects.toThrow("Hard-linked");
    expect(await executor.listFiles()).toEqual([]);
    expect(await executor.grepFiles("SECRET")).toEqual([]);
    expect(fs.readFileSync(path.join(root, ".env.local"), "utf8")).toBe("SECRET_VALUE");
  });
  it("requires a fresh revision for existing files and preserves create-only writes", async () => {
    const executor = executorAt(makeTempDir());
    const first = await executor.writeFile("a.txt", "one", { expectedRevision: null });
    const snapshot = await executor.readFileSnapshot("a.txt");
    expect(snapshot.revision).toBe(first.revision);
    expect(snapshot).toEqual({ path: "a.txt", content: "one", revision: first.revision });

    await expect(executor.writeFile("a.txt", "missing revision")).rejects.toThrow(
      "REVISION_CONFLICT",
    );
    expect(await executor.readFile("a.txt")).toBe("one");

    const second = await executor.writeFile("a.txt", "two", {
      expectedRevision: snapshot.revision,
    });
    expect(second.created).toBe(false);
    await expect(
      executor.writeFile("a.txt", "lost update", { expectedRevision: first.revision }),
    ).rejects.toThrow("REVISION_CONFLICT");
    await expect(
      executor.writeFile("a.txt", "create only", { expectedRevision: null }),
    ).rejects.toThrow("REVISION_CONFLICT");
    await expect(
      executor.writeFile("a.txt", "empty create only", { expectedRevision: "" }),
    ).rejects.toThrow("REVISION_CONFLICT");
    expect(await executor.readFile("a.txt")).toBe("two");

    const created = await executor.writeFile("new.txt", "created", { expectedRevision: "" });
    expect(created.created).toBe(true);
    expect(await executor.readFile("new.txt")).toBe("created");
    await expect(
      executor.writeFile("another.txt", "not create-only", { expectedRevision: first.revision }),
    ).rejects.toThrow("REVISION_CONFLICT");
    expect(fs.existsSync(path.join(executor.rootPath, "another.txt"))).toBe(false);
    expect(await executor.listFiles()).toEqual(["a.txt", "new.txt"]);
  });
  it("rejects a write when an external edit changes the read snapshot", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    fs.writeFileSync(path.join(root, "outside-edit.txt"), "original");
    const snapshot = await executor.readFileSnapshot("outside-edit.txt");
    fs.writeFileSync(path.join(root, "outside-edit.txt"), "external update");

    await expect(
      executor.writeFile("outside-edit.txt", "agent update", {
        expectedRevision: snapshot.revision,
      }),
    ).rejects.toThrow("REVISION_CONFLICT");
    expect(await executor.readFile("outside-edit.txt")).toBe("external update");
  });
  it("bounds actual UTF-8 byte sizes and rejects an aborted write before creating paths", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    await expect(executor.writeFile("big.txt", "你".repeat(400_000))).rejects.toThrow();
    fs.writeFileSync(path.join(root, "big.txt"), Buffer.alloc(1024 * 1024 + 1));
    await expect(executor.readFile("big.txt")).rejects.toThrow("byte limit");
    const controller = new AbortController();
    controller.abort();
    await expect(
      executor.writeFile("new/path.txt", "no", { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fs.existsSync(path.join(root, "new"))).toBe(false);
  });
  it("disables actual Git hooks/global config/external diff and refuses local executable config", async () => {
    const root = path.join(makeTempDir(), "repo");
    await scaffoldLocalProject(root, "Safe Git", "blank");
    const executor = executorAt(root);
    fs.appendFileSync(
      path.join(root, ".git", "config"),
      "\n[user]\n name = Offline Test\n email = offline@example.test\n",
    );
    const hookMarker = path.join(root, "hook-ran.txt").replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(root, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\nprintf unsafe > '${hookMarker}'\nexit 1\n`,
      { mode: 0o755 },
    );
    const maliciousGlobal = path.join(makeTempDir(), "gitconfig");
    fs.writeFileSync(
      maliciousGlobal,
      "[include]\n path = /does/not/exist\n[core]\n fsmonitor = arbitrary-program\n",
    );
    vi.stubEnv("GIT_CONFIG_GLOBAL", maliciousGlobal);
    vi.stubEnv("GIT_EXTERNAL_DIFF", "arbitrary-program");
    const committed = await executor.gitCommit("safe initial commit");
    expect(committed.exitCode, committed.stdout).toBe(0);
    expect(fs.existsSync(hookMarker)).toBe(false);
    const readme = await executor.readFileSnapshot("README.md");
    await executor.writeFile("README.md", "changed\n", { expectedRevision: readme.revision });
    expect(await executor.gitDiff()).toContain("+changed");
    fs.appendFileSync(
      path.join(root, ".git", "config"),
      '\n[filter "evil"]\n clean = arbitrary-program\n',
    );
    await expect(executor.gitStatus()).rejects.toThrow("Unsafe Git config");
    await expect(executor.gitCommit("must not run filter")).rejects.toThrow("Unsafe Git config");
  });
  it("does not show or stage protected secret content through git diff/commit", async () => {
    const root = path.join(makeTempDir(), "repo");
    await scaffoldLocalProject(root, "Safe Git", "blank");
    const executor = executorAt(root);
    fs.appendFileSync(
      path.join(root, ".git", "config"),
      "\n[user]\n name = Offline Test\n email = offline@example.test\n",
    );
    fs.writeFileSync(path.join(root, ".env"), "SECRET_TOKEN=value");
    expect((await executor.gitCommit("safe commit")).exitCode).toBe(0);
    expect(await executor.gitDiff()).not.toContain("SECRET_TOKEN");
    await expect(executor.gitDiff(".env")).rejects.toThrow();
    // A protected file staged outside the executor must not be accidentally included by commit.
    const staged = spawn("git", ["add", ".env"], {
      cwd: root,
      env: buildSafeChildEnv(),
      stdio: "ignore",
    });
    await new Promise<void>((resolve, reject) => {
      staged.once("error", reject);
      staged.once("exit", (code) =>
        code === 0 ? resolve() : reject(new Error("Fixture git add failed")),
      );
    });
    await expect(executor.gitCommit("refused secret")).rejects.toThrow(
      "Protected files are staged",
    );
  });
  it("aborts a real multi-level process tree and waits for every live descendant to exit", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    fs.writeFileSync(path.join(root, "grandchild.cjs"), "setInterval(()=>{},1000);");
    fs.writeFileSync(
      path.join(root, "child.cjs"),
      "const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['grandchild.cjs'],{stdio:'ignore'});fs.writeFileSync('descendants.json',JSON.stringify([process.pid,c.pid]));setInterval(()=>{},1000);",
    );
    const controller = new AbortController();
    const running = executor.execCommand(
      `"${process.execPath}" child.cjs`,
      20_000,
      controller.signal,
    );
    const stopped = expect(running).rejects.toMatchObject({ name: "AbortError" });
    await waitFor(() => fs.existsSync(path.join(root, "descendants.json")));
    const pids = JSON.parse(
      fs.readFileSync(path.join(root, "descendants.json"), "utf8"),
    ) as number[];
    expect(pids.every(alive)).toBe(true);
    controller.abort();
    await stopped;
    await waitFor(() => pids.every((pid) => !alive(pid)));
    expect(pids.every((pid) => !alive(pid))).toBe(true);
  }, 20_000);
  it("times out a real child process tree and reports 124 only after termination", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    fs.writeFileSync(
      path.join(root, "wait.cjs"),
      "const fs=require('node:fs');const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync('pids.json',JSON.stringify([process.pid,c.pid]));setInterval(()=>{},1000);",
    );
    const result = await executor.execCommand(`"${process.execPath}" wait.cjs`, 1200);
    expect(result.exitCode).toBe(124);
    expect(result.timedOut).toBe(true);
    expect(result.stderr).toContain("process tree terminated");
    const pids = JSON.parse(fs.readFileSync(path.join(root, "pids.json"), "utf8")) as number[];
    await waitFor(() => pids.every((pid) => !alive(pid)));
  }, 20_000);
});
