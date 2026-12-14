import { fork, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApprovalManager,
  NativeAgentLoop,
  createLoopbackTestProviders,
  dispatchAgentTool,
  type ApprovalBinding,
} from "@ai-workspace/agent-core";
import type { AgentEvent } from "@ai-workspace/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileWriteCleanupError,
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
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
function writeBarrier(root: string, expectedWrites = 1) {
  const arrived = deferred<string[]>();
  const released = deferred<void>();
  const open = fs.promises.open.bind(fs.promises);
  const temporaryPaths: string[] = [];
  const spy = vi.spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    const temporary = String(file);
    if (path.dirname(temporary) === root && /^\.epowork-.*\.tmp$/.test(path.basename(temporary))) {
      const write = handle.write.bind(handle);
      let paused = false;
      vi.spyOn(handle, "write").mockImplementation(async (...args) => {
        // Pause after real partial I/O, rather than delaying on a timer or exposing a
        // production test knob. The actual executor still performs all writes/checks.
        const result = await write(...args);
        if (!paused) {
          paused = true;
          temporaryPaths.push(temporary);
          if (temporaryPaths.length >= expectedWrites) arrived.resolve([...temporaryPaths]);
          await released.promise;
        }
        return result;
      });
    }
    return handle;
  });
  return {
    waitFor: (...writes: Promise<unknown>[]) =>
      Promise.race([
        arrived.promise,
        ...writes.map((write) =>
          write.then(() => {
            throw new Error("Write completed before reaching the deterministic I/O barrier");
          }),
        ),
      ]),
    release: () => released.resolve(),
    restore: () => spy.mockRestore(),
  };
}
function temporaryFiles(root: string): string[] {
  return fs.readdirSync(root).filter((file) => /^\.epowork-.*\.tmp$/.test(file));
}
function writeLocks(root: string): string[] {
  return fs.readdirSync(root).filter((file) => /^\.epowork-write-[a-f0-9]{64}\.lock$/.test(file));
}
async function makeRevisionProcessFixture(): Promise<string> {
  const scripts = makeTempDir("epowork-revision-scripts-");
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const desktopRequire = createRequire(path.join(repo, "apps/desktop/package.json"));
  const bundlerRequire = createRequire(desktopRequire.resolve("tsup"));
  const esbuild = bundlerRequire("esbuild") as {
    build: (options: Record<string, unknown>) => Promise<unknown>;
  };
  await esbuild.build({
    entryPoints: [fileURLToPath(new URL("./executor.ts", import.meta.url))],
    outfile: path.join(scripts, "executor.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    logLevel: "silent",
  });
  const fixture = path.join(scripts, "revision-process.cjs");
  // The barrier is entirely in this generated fixture. No production constructor,
  // RPC message, argument or environment variable accepts test synchronization.
  fs.writeFileSync(
    fixture,
    `
const fs = require("node:fs");
const net = require("node:net");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
if (!isMainThread) {
  const gate = new Int32Array(workerData);
  const server = net.createServer((socket) => {
    socket.once("data", () => {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      socket.end();
      server.close();
    });
  });
  server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
} else {
  const [root, relPath, content, expectedRevision] = process.argv.slice(2);
  const { LocalProjectExecutor } = require("./executor.cjs");
  const shared = new SharedArrayBuffer(4);
  const gate = new Int32Array(shared);
  const control = new Worker(__filename, { workerData: shared });
  const send = (message) => new Promise((resolve) => process.send({ ...message, pid: process.pid }, resolve));
  const rename = fs.renameSync.bind(fs);
  fs.renameSync = (...args) => {
    // The real final revision check has run, and a correct implementation owns
    // the real exclusive sidecar lock. The separate control thread releases us.
    fs.writeSync(1, JSON.stringify({ type: "beforeCommit", pid: process.pid }) + "\\n");
    if (Atomics.wait(gate, 0, 0, 15000) === "timed-out") throw new Error("Commit barrier was not released");
    return rename(...args);
  };
  control.once("message", (port) => {
    process.once("message", async () => {
      const executor = new LocalProjectExecutor(root);
      try {
        const result = await executor.writeFile(relPath, content, { expectedRevision });
        await executor.cleanup();
        await send({ type: "result", ok: true, result });
      } catch (caught) {
        let error = caught;
        try { await executor.cleanup(); } catch (cleanup) { error = cleanup; }
        await send({ type: "result", ok: false, error: error instanceof Error ? error.message : String(error) });
      } finally {
        await control.terminate();
        process.disconnect();
      }
    });
    void send({ type: "ready", port });
  });
}
`,
    { flag: "wx" },
  );
  return fixture;
}
interface RevisionProcessMessage {
  type: string;
  pid: number;
  port?: number;
  ok?: boolean;
  result?: { revision: string };
  error?: string;
}
class RevisionProcess {
  readonly child: ChildProcess;
  private readonly messages: RevisionProcessMessage[] = [];
  private readonly events = new EventEmitter();
  private readonly exited: Promise<unknown>;
  private stderr = "";
  constructor(fixture: string, root: string, relPath: string, content: string, revision: string) {
    this.child = fork(fixture, [root, relPath, content, revision], {
      cwd: path.dirname(fixture),
      execArgv: [],
      env: buildSafeChildEnv(),
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    let stdout = "";
    const record = (message: RevisionProcessMessage) => {
      this.messages.push(message);
      this.events.emit("message", message);
    };
    this.child.on("message", (message) => record(message as RevisionProcessMessage));
    this.child.stdout!.on("data", (chunk) => {
      stdout += String(chunk);
      for (let end = stdout.indexOf("\n"); end >= 0; end = stdout.indexOf("\n")) {
        record(JSON.parse(stdout.slice(0, end)) as RevisionProcessMessage);
        stdout = stdout.slice(end + 1);
      }
    });
    this.child.stderr!.on("data", (chunk) => {
      this.stderr += String(chunk);
    });
    this.exited = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
      this.child.once("error", resolve);
    });
  }
  async waitFor(...types: string[]): Promise<RevisionProcessMessage> {
    const existing = this.messages.find((message) => types.includes(message.type));
    if (existing) return existing;
    let listener!: (message: RevisionProcessMessage) => void;
    const next = new Promise<RevisionProcessMessage>((resolve) => {
      listener = (message) => {
        if (types.includes(message.type)) resolve(message);
      };
      this.events.on("message", listener);
    });
    try {
      return await Promise.race([
        next,
        this.exited.then(() => {
          throw new Error(`Revision worker exited before ${types.join("/")}: ${this.stderr}`);
        }),
      ]);
    } finally {
      this.events.removeListener("message", listener);
    }
  }
  start(): void {
    this.child.send({ type: "write" });
  }
  async release(port: number): Promise<void> {
    const socket = createConnection({ host: "127.0.0.1", port });
    await once(socket, "connect");
    socket.end("release");
    await once(socket, "close");
  }
  finish(): Promise<unknown> {
    return this.exited;
  }
  async close(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    await this.exited;
  }
}
afterEach(async () => {
  vi.restoreAllMocks();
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
  }, 20_000);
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
  it("rejects invented revisions rather than creating a new file with them", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    for (const expectedRevision of ["missing", "a".repeat(63), "A".repeat(64)])
      await expect(executor.writeFile("new.txt", "no", { expectedRevision })).rejects.toThrow();
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it("allows only one of two editors saving the same read revision", async () => {
    const root = makeTempDir();
    const firstEditor = executorAt(root);
    const secondEditor = executorAt(root);
    await firstEditor.writeFile("shared.txt", "original");
    const firstRead = await firstEditor.readFileSnapshot("shared.txt");
    const secondRead = await secondEditor.readFileSnapshot("shared.txt");
    expect(secondRead.revision).toBe(firstRead.revision);
    const barrier = writeBarrier(firstEditor.rootPath, 2);
    const first = firstEditor.writeFile("shared.txt", "first editor", {
      expectedRevision: firstRead.revision,
    });
    const second = secondEditor.writeFile("shared.txt", "second editor", {
      expectedRevision: secondRead.revision,
    });
    const completed = Promise.allSettled([first, second]);
    try {
      await barrier.waitFor(first, second);
      expect(temporaryFiles(root)).toHaveLength(2);
      expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("original");
      barrier.release();
      const results = await completed;
      const successes = results.filter((result) => result.status === "fulfilled");
      const failures = results.filter((result) => result.status === "rejected");
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        reason: { message: expect.stringContaining("REVISION_CONFLICT") },
      });
      const winningContent = results[0]?.status === "fulfilled" ? "first editor" : "second editor";
      const saved = await firstEditor.readFileSnapshot("shared.txt");
      expect(saved.content).toBe(winningContent);
      expect(successes[0]).toMatchObject({ value: { created: false, revision: saved.revision } });
      expect(temporaryFiles(root)).toEqual([]);
    } finally {
      barrier.release();
      await completed;
      barrier.restore();
    }
  });
  it("serializes the same revision across two real executor processes, including path aliases", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    const initial = await executor.writeFile("shared.txt", "original");
    const fixture = await makeRevisionProcessFixture();
    const first = new RevisionProcess(
      fixture,
      root,
      "shared.txt",
      "first process",
      initial.revision,
    );
    const second = new RevisionProcess(
      fixture,
      root,
      process.platform === "win32" ? "SHARED.TXT" : "./shared.txt",
      "second process",
      initial.revision,
    );
    try {
      const [firstReady, secondReady] = await Promise.all([
        first.waitFor("ready"),
        second.waitFor("ready"),
      ]);
      expect(new Set([process.pid, firstReady.pid, secondReady.pid]).size).toBe(3);
      first.start();
      await first.waitFor("beforeCommit");
      expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("original");
      expect(writeLocks(root)).toHaveLength(1);
      second.start();
      const secondPhase = await second.waitFor("beforeCommit", "result");
      // If locking regresses, release the second writer after its final revision
      // check as well. Both real renames then succeed, so this deterministically fails.
      if (secondPhase.type === "beforeCommit") await second.release(secondReady.port!);
      const secondResult = await second.waitFor("result");
      await first.release(firstReady.port!);
      const firstResult = await first.waitFor("result");
      expect([firstResult, secondResult].filter((result) => result.ok)).toHaveLength(1);
      expect(firstResult.ok).toBe(true);
      expect(secondResult).toMatchObject({
        ok: false,
        error: expect.stringContaining("REVISION_CONFLICT"),
      });
      const snapshot = await executor.readFileSnapshot("shared.txt");
      expect(snapshot.content).toBe("first process");
      expect(firstResult.result?.revision).toBe(snapshot.revision);
      expect(fs.readdirSync(root)).toEqual(["shared.txt"]);
      expect(await first.finish()).toMatchObject({ code: 0 });
      expect(await second.finish()).toMatchObject({ code: 0 });
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  }, 30_000);
  it("coordinates deletes with another executor process holding the save lock", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    const initial = await executor.writeFile("shared.txt", "original");
    const fixture = await makeRevisionProcessFixture();
    const writer = new RevisionProcess(fixture, root, "shared.txt", "saved", initial.revision);
    let port: number | undefined;
    try {
      const ready = await writer.waitFor("ready");
      port = ready.port!;
      writer.start();
      await writer.waitFor("beforeCommit");
      expect(writeLocks(root)).toHaveLength(1);
      await expect(executor.deleteFile("shared.txt")).rejects.toThrow("REVISION_CONFLICT");
      expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("original");
      expect(writeLocks(root)).toHaveLength(1);
      await writer.release(port);
      port = undefined;
      expect(await writer.waitFor("result")).toMatchObject({ ok: true });
      expect(await writer.finish()).toMatchObject({ code: 0 });
      expect(fs.readdirSync(root)).toEqual(["shared.txt"]);
      expect(await executor.readFile("shared.txt")).toBe("saved");
      await expect(executor.deleteFile("shared.txt")).resolves.toEqual({ deleted: true });
      await expect(executor.deleteFile("shared.txt")).resolves.toEqual({ deleted: false });
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      if (port !== undefined) {
        await writer.release(port);
        await writer.waitFor("result");
      }
      await writer.close();
    }
  }, 30_000);
  it("leaves a crashed executor's revision lock in place and fails closed without PID recovery", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    const initial = await executor.writeFile("shared.txt", "original");
    const fixture = await makeRevisionProcessFixture();
    const crashed = new RevisionProcess(
      fixture,
      root,
      "shared.txt",
      "never committed",
      initial.revision,
    );
    try {
      await crashed.waitFor("ready");
      crashed.start();
      await crashed.waitFor("beforeCommit");
      const locks = writeLocks(root);
      expect(locks).toHaveLength(1);
      await crashed.close();
      expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("original");
      await expect(
        executor.writeFile("shared.txt", "must not reap the lock", {
          expectedRevision: initial.revision,
        }),
      ).rejects.toThrow("REVISION_CONFLICT");
      expect(writeLocks(root)).toEqual(locks);
      expect(await executor.listFiles()).toEqual(["shared.txt"]);
      await expect(executor.readFile(locks[0]!)).rejects.toThrow();
      await expect(executor.deleteFile(locks[0]!)).rejects.toThrow();
      expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("original");
      await expect(executor.cleanup()).resolves.toBeUndefined();
    } finally {
      await crashed.close();
    }
  }, 30_000);
  it("retains a failed revision lock release and propagates cleanup uncertainty", async () => {
    const root = makeTempDir();
    const executor = new LocalProjectExecutor(root);
    const initial = await executor.writeFile("shared.txt", "original");
    const originalUnlink = fs.unlinkSync.bind(fs);
    const cleanupError = new Error("deterministic revision lock release failure");
    const unlink = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (/\.epowork-write-[a-f0-9]{64}\.lock$/.test(String(file))) throw cleanupError;
      originalUnlink(file);
    });
    let failure: unknown;
    try {
      failure = await executor
        .writeFile("shared.txt", "complete replacement", { expectedRevision: initial.revision })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FileWriteCleanupError);
      expect((failure as FileWriteCleanupError).errors).toEqual([cleanupError]);
      expect((failure as FileWriteCleanupError).lockPath).toBe(
        path.join(root, writeLocks(root)[0]!),
      );
      expect(writeLocks(root)).toHaveLength(1);
      expect(temporaryFiles(root)).toEqual([]);
      expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("complete replacement");
      await expect(executor.cleanup()).rejects.toBe(failure);
    } finally {
      unlink.mockRestore();
    }
    const other = executorAt(root);
    const current = await other.readFileSnapshot("shared.txt");
    await expect(
      other.writeFile("shared.txt", "must not bypass retained lock", {
        expectedRevision: current.revision,
      }),
    ).rejects.toThrow("REVISION_CONFLICT");
    expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("complete replacement");
    expect(writeLocks(root)).toHaveLength(1);
    await expect(executor.cleanup()).rejects.toBe(failure);
  });
  it("rejects an external edit made after staging begins and removes the staged file", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    const initial = await executor.writeFile("shared.txt", "original");
    const barrier = writeBarrier(executor.rootPath);
    const saving = executor.writeFile("shared.txt", "editor update", {
      expectedRevision: initial.revision,
    });
    const rejected = expect(saving).rejects.toThrow("REVISION_CONFLICT");
    try {
      await barrier.waitFor(saving);
      fs.writeFileSync(path.join(root, "shared.txt"), "external while saving");
      barrier.release();
      await rejected;
      expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("external while saving");
      expect(temporaryFiles(root)).toEqual([]);
    } finally {
      barrier.release();
      await Promise.allSettled([saving]);
      barrier.restore();
    }
  });
  it("create-only refuses a destination that appears while staging", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    const barrier = writeBarrier(executor.rootPath);
    const saving = executor.writeFile("new.txt", "editor create");
    const rejected = expect(saving).rejects.toThrow("REVISION_CONFLICT");
    try {
      await barrier.waitFor(saving);
      fs.writeFileSync(path.join(root, "new.txt"), "external create", { flag: "wx" });
      barrier.release();
      await rejected;
      expect(fs.readFileSync(path.join(root, "new.txt"), "utf8")).toBe("external create");
      expect(temporaryFiles(root)).toEqual([]);
    } finally {
      barrier.release();
      await Promise.allSettled([saving]);
      barrier.restore();
    }
  });
  it("create-only remains exclusive when a destination appears after the last revision check", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    const target = path.join(root, "new.txt");
    const link = fs.linkSync.bind(fs);
    const commit = vi.spyOn(fs, "linkSync").mockImplementation((source, destination) => {
      if (String(destination) === target)
        fs.writeFileSync(target, "external at commit", { flag: "wx" });
      return link(source, destination);
    });
    try {
      await expect(executor.writeFile("new.txt", "must not overwrite")).rejects.toThrow(
        "REVISION_CONFLICT",
      );
      expect(commit).toHaveBeenCalledOnce();
      expect(fs.readFileSync(target, "utf8")).toBe("external at commit");
      expect(fs.readdirSync(root)).toEqual(["new.txt"]);
    } finally {
      commit.mockRestore();
    }
  });
  it.each(["new/inner/target.txt", "existing/new/target.txt"])(
    "cancels a staged nested create without leaving directories: %s",
    async (relative) => {
      const root = makeTempDir();
      fs.mkdirSync(path.join(root, "existing"));
      const executor = executorAt(root);
      const controller = new AbortController();
      const barrier = writeBarrier(path.dirname(path.join(root, relative)));
      const saving = executor.writeFile(relative, "x".repeat(256 * 1024), {
        signal: controller.signal,
      });
      const rejected = expect(saving).rejects.toMatchObject({ name: "AbortError" });
      try {
        await barrier.waitFor(saving);
        controller.abort();
        barrier.release();
        await rejected;
        expect(fs.readdirSync(root)).toEqual(["existing"]);
        expect(fs.readdirSync(path.join(root, "existing"))).toEqual([]);
        await expect(executor.cleanup()).resolves.toBeUndefined();
      } finally {
        barrier.release();
        await Promise.allSettled([saving]);
        barrier.restore();
      }
    },
  );
  it("removes newly created parents when a later parent creation fails", async () => {
    const root = makeTempDir();
    const executor = executorAt(root);
    const mkdir = fs.mkdirSync.bind(fs);
    const fault = new Error("deterministic nested mkdir failure");
    const createParent = vi.spyOn(fs, "mkdirSync").mockImplementation((directory, options) => {
      if (String(directory) === path.join(root, "new", "inner")) throw fault;
      return mkdir(directory, options);
    });
    try {
      await expect(executor.writeFile("new/inner/target.txt", "no commit")).rejects.toBe(fault);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      createParent.mockRestore();
    }
  });
  it.each([false, true])(
    "cancels during a real partial temporary write without committing (existing=%s)",
    async (existing) => {
      const root = makeTempDir();
      const executor = executorAt(root);
      const initial = existing ? await executor.writeFile("target.txt", "original") : undefined;
      const controller = new AbortController();
      const barrier = writeBarrier(executor.rootPath);
      const content = "x".repeat(256 * 1024);
      const saving = executor.writeFile("target.txt", content, {
        expectedRevision: initial?.revision,
        signal: controller.signal,
      });
      const rejected = expect(saving).rejects.toMatchObject({ name: "AbortError" });
      try {
        const [temporary] = await barrier.waitFor(saving);
        expect(fs.statSync(temporary!).size).toBeGreaterThan(0);
        expect(fs.statSync(temporary!).size).toBeLessThan(Buffer.byteLength(content));
        expect(
          existing
            ? fs.readFileSync(path.join(root, "target.txt"), "utf8")
            : fs.existsSync(path.join(root, "target.txt")),
        ).toBe(existing ? "original" : false);
        controller.abort();
        barrier.release();
        await rejected;
        expect(
          existing
            ? fs.readFileSync(path.join(root, "target.txt"), "utf8")
            : fs.existsSync(path.join(root, "target.txt")),
        ).toBe(existing ? "original" : false);
        expect(temporaryFiles(root)).toEqual([]);
        await expect(executor.cleanup()).resolves.toBeUndefined();
      } finally {
        barrier.release();
        await Promise.allSettled([saving]);
        barrier.restore();
      }
    },
  );
  it("preserves cancellation and failed temporary cleanup errors and propagates them again from cleanup", async () => {
    const root = makeTempDir();
    // Do not register expected cleanup failures with the ordinary success-only fixture teardown.
    const executor = new LocalProjectExecutor(root);
    const initial = await executor.writeFile("target.txt", "original");
    const barrier = writeBarrier(executor.rootPath);
    const controller = new AbortController();
    const saving = executor.writeFile("target.txt", "replacement".repeat(12_000), {
      expectedRevision: initial.revision,
      signal: controller.signal,
    });
    const outcome = saving.catch((error: unknown) => error);
    let unlink: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const [temporary] = await barrier.waitFor(saving);
      const originalUnlink = fs.unlinkSync.bind(fs);
      const cleanupError = Object.assign(new Error("deterministic unlink failure"), {
        code: "EACCES",
      });
      unlink = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
        if (String(file) === temporary) throw cleanupError;
        originalUnlink(file);
      });
      controller.abort();
      barrier.release();
      const error = await outcome;
      expect(error).toBeInstanceOf(FileWriteCleanupError);
      expect(error).toMatchObject({
        name: "FileWriteCleanupError",
        code: "FILE_WRITE_CLEANUP_FAILED",
        temporaryPath: temporary,
        cause: { name: "AbortError" },
      });
      expect((error as FileWriteCleanupError).errors).toEqual([
        controller.signal.reason,
        cleanupError,
      ]);
      expect(fs.existsSync(temporary!)).toBe(true);
      expect(fs.readFileSync(path.join(root, "target.txt"), "utf8")).toBe("original");
      await expect(executor.cleanup()).rejects.toBe(error);
      unlink.mockRestore();
      await expect(executor.cleanup()).rejects.toBe(error);
    } finally {
      barrier.release();
      await outcome;
      unlink?.mockRestore();
      barrier.restore();
    }
  });
  it.each([false, true])(
    "waits for an active file tool and reports uncertain cleanup as interrupted (initial cleanup fails=%s)",
    async (initialCleanupFails) => {
      const root = makeTempDir();
      const executor = new LocalProjectExecutor(root);
      const approvals = new ApprovalManager();
      const controller = new AbortController();
      const payload = { path: "target.txt", content: "x".repeat(256 * 1024) };
      const events: AgentEvent[] = [];
      const protocolFailures: unknown[] = [];
      let requests = 0;
      // Only the provider response is a fixture. The SDK, approvals, file I/O,
      // cancellation and terminal events all run through their production code.
      const server = http.createServer((request, response) => {
        void (async () => {
          if (
            request.url !== "/v1/responses" ||
            request.headers.authorization !== "Bearer offline-fixture-key"
          )
            throw new Error("Unexpected loopback endpoint or key");
          let body = "";
          for await (const chunk of request) body += String(chunk);
          expect((JSON.parse(body) as { model: string }).model).toBe("gpt-6.1-sol");
          requests += 1;
          if (requests !== 1) throw new Error("Unexpected model step after cancellation");
          response.writeHead(200, { "content-type": "text/event-stream" });
          let sequence = 0;
          const emit = (type: string, data: Record<string, unknown>) =>
            response.write(
              `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`,
            );
          const base = {
            id: "resp_cleanup",
            object: "response",
            created_at: 1,
            model: "gpt-6.1-sol",
          };
          const item = {
            id: "item_cleanup",
            type: "function_call",
            call_id: "call_cleanup",
            name: "write_file",
          };
          const args = JSON.stringify(payload);
          emit("response.created", { response: { ...base, status: "in_progress" } });
          emit("response.output_item.added", {
            output_index: 0,
            item: { ...item, arguments: "", status: "in_progress" },
          });
          emit("response.function_call_arguments.delta", {
            output_index: 0,
            item_id: item.id,
            delta: args,
          });
          emit("response.function_call_arguments.done", {
            output_index: 0,
            item_id: item.id,
            arguments: args,
          });
          const output = { ...item, arguments: args, status: "completed" };
          emit("response.output_item.done", { output_index: 0, item: output });
          emit("response.completed", {
            response: {
              ...base,
              status: "completed",
              output: [output],
              usage: {
                input_tokens: 12,
                output_tokens: 8,
                total_tokens: 20,
                input_tokens_details: { cached_tokens: 0 },
                output_tokens_details: { reasoning_tokens: 0 },
              },
            },
          });
          response.end();
        })().catch((error: unknown) => {
          protocolFailures.push(error);
          response.destroy();
        });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback port");
      const loop = new NativeAgentLoop({
        executor,
        approvals,
        providers: createLoopbackTestProviders(`http://127.0.0.1:${address.port}/v1`),
      });
      const cleanupStarted = deferred<void>();
      const cleanup = executor.cleanup.bind(executor);
      const cleanupSpy = vi.spyOn(executor, "cleanup").mockImplementation(async () => {
        await cleanup();
        cleanupStarted.resolve();
        if (initialCleanupFails) throw new Error("deterministic initial cleanup failure");
      });
      const barrier = writeBarrier(executor.rootPath);
      const unlink = fs.unlinkSync.bind(fs);
      const unlinkFault = new Error("deterministic active file cleanup failure");
      let unlinkSpy: ReturnType<typeof vi.spyOn> | undefined;
      let settled = false;
      const running = loop
        .run({
          runId: "run_cleanup",
          projectId: "project_cleanup",
          providerId: "openai",
          modelId: "gpt-6.1-sol",
          apiKey: "offline-fixture-key",
          prompt: "Write a temporary fixture file",
          signal: controller.signal,
          onEvent(event) {
            events.push(event);
            if (event.type === "approval.required") {
              expect(
                approvals.resolve(String(event.payload.approvalId), "approve_once", {
                  runId: event.runId,
                  projectId: "project_cleanup",
                  toolCallId: "call_cleanup",
                  toolName: "write_file",
                  payload,
                }),
              ).not.toBeNull();
            }
          },
        })
        .finally(() => {
          settled = true;
        });
      try {
        const [temporary] = await barrier.waitFor(running);
        unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
          if (String(file) === temporary) throw unlinkFault;
          return unlink(file);
        });
        controller.abort();
        await cleanupStarted.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        expect(
          events.some((event) =>
            ["run.cancelled", "run.failed", "run.completed"].includes(event.type),
          ),
        ).toBe(false);
        barrier.release();
        const result = await running;
        expect(result.status).toBe("interrupted");
        expect(result.errorMessage).toContain("cleanup failure");
        expect(events.at(-1)).toMatchObject({ type: "run.failed", payload: { interrupted: true } });
        expect(events.some((event) => event.type === "run.cancelled")).toBe(false);
        expect(fs.existsSync(path.join(root, "target.txt"))).toBe(false);
        expect(fs.existsSync(temporary!)).toBe(true);
        expect(requests).toBe(1);
        expect(protocolFailures).toEqual([]);
      } finally {
        controller.abort();
        barrier.release();
        await running.catch(() => undefined);
        unlinkSpy?.mockRestore();
        cleanupSpy.mockRestore();
        barrier.restore();
        approvals.finishRun("run_cleanup");
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    15_000,
  );
  it("reports failed temporary cleanup after a complete create without claiming save success", async () => {
    const root = makeTempDir();
    const executor = new LocalProjectExecutor(root);
    const cleanupError = new Error("deterministic committed-create cleanup failure");
    const originalUnlink = fs.unlinkSync.bind(fs);
    const unlink = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (/\.epowork-.*\.tmp$/.test(String(file))) throw cleanupError;
      originalUnlink(file);
    });
    try {
      const error: unknown = await executor
        .writeFile("created.txt", "complete contents")
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(FileWriteCleanupError);
      expect((error as FileWriteCleanupError).errors).toEqual([cleanupError]);
      expect(fs.readFileSync(path.join(root, "created.txt"), "utf8")).toBe("complete contents");
      expect(temporaryFiles(root)).toHaveLength(1);
      await expect(executor.cleanup()).rejects.toBe(error);
    } finally {
      unlink.mockRestore();
    }
  });
  it.each([
    ["edit", "before"],
    ["edit", "after"],
    ["create", "before"],
    ["create", "after"],
  ] as const)(
    "an approval cannot overwrite an external %s made %s the approval decision",
    async (kind, timing) => {
      const root = makeTempDir();
      const executor = executorAt(root);
      const approvals = new ApprovalManager();
      const initial =
        kind === "edit" ? await executor.writeFile("approved.txt", "original") : undefined;
      const binding: ApprovalBinding = {
        runId: "run_revision",
        projectId: "project_revision",
        toolCallId: "write_revision",
        toolName: "write_file",
        payload: {
          path: "approved.txt",
          content: "approved content",
          ...(initial ? { expectedRevision: initial.revision } : {}),
        },
      };
      try {
        const approved = await approvals.requestApproval(
          { ...binding, summary: "exact write", riskLevel: "write", idempotencyKey: "revision" },
          (request) => {
            if (timing === "before")
              fs.writeFileSync(path.join(root, "approved.txt"), "external after approval");
            expect(approvals.resolve(request.id, "approve_once", binding)).not.toBeNull();
          },
        );
        if (timing === "after")
          fs.writeFileSync(path.join(root, "approved.txt"), "external after approval");
        expect(approvals.consume(approved.request.id, binding)).toBe(true);
        await expect(dispatchAgentTool(executor, "write_file", binding.payload)).rejects.toThrow(
          "REVISION_CONFLICT",
        );
        expect(approvals.consume(approved.request.id, binding)).toBe(false);
        expect(fs.readFileSync(path.join(root, "approved.txt"), "utf8")).toBe(
          "external after approval",
        );
        expect(temporaryFiles(root)).toEqual([]);
      } finally {
        approvals.finishRun(binding.runId);
      }
    },
  );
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
