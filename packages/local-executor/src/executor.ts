import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  AgentToolSchemas,
  CreateProjectInputSchema,
  MAX_FILE_BYTES,
  ProjectRelativePathSchema,
  isProtectedProjectPath,
  parseAgentToolInput,
  type AgentToolExecutor,
  type FileReadSnapshot,
  type FileWriteOptions,
  type FileWriteResult,
} from "@ai-workspace/agent-core";
import {
  assertNoLinkedAncestors,
  resolveInsideProject,
  validateProjectRoot,
} from "./path-guard.js";
import { buildSafeChildEnv, ProcessSupervisor, type ProcessResult } from "./process-utils.js";

const IGNORED_DIRS = new Set(["node_modules", "dist", ".wrangler", "release"]);
function exists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
function revision(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}
function fileWriteLockPath(target: string): string {
  // Existing aliases (including Windows short names) and case share one lock.
  const canonicalTarget = exists(target)
    ? fs.realpathSync(target)
    : path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
  const identity = process.platform === "win32" ? canonicalTarget.toLowerCase() : canonicalTarget;
  return path.join(path.dirname(target), `.epowork-write-${revision(identity)}.lock`);
}
function acquireFileWriteLock(lockPath: string): number {
  try {
    return fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        "REVISION_CONFLICT: Another save owns this path, or a previous save left a lock requiring manual recovery",
        { cause: error },
      );
    throw error;
  }
}

export class FileWriteCleanupError extends AggregateError {
  readonly code = "FILE_WRITE_CLEANUP_FAILED";
  constructor(
    readonly temporaryPath: string,
    cleanupErrors: unknown[],
    operationError?: unknown,
    readonly lockPath?: string,
  ) {
    const errors =
      operationError === undefined ? cleanupErrors : [operationError, ...cleanupErrors];
    super(
      errors,
      `FILE_WRITE_CLEANUP_FAILED: Save cleanup is unconfirmed: ${[temporaryPath, lockPath].filter(Boolean).join(", ")}; ${cleanupErrors
        .map((error) => (error instanceof Error ? error.message : String(error)))
        .join("; ")}`,
      { cause: operationError },
    );
    this.name = "FileWriteCleanupError";
  }
}

export class LocalProjectExecutor implements AgentToolExecutor {
  readonly rootPath: string;
  private readonly processes = new ProcessSupervisor();
  // Cleanup uncertainty survives later cleanup attempts; cancellation must not hide it.
  private readonly fileCleanupFailures: FileWriteCleanupError[] = [];
  constructor(projectRoot: string) {
    this.rootPath = validateProjectRoot(projectRoot);
  }
  async cleanup(): Promise<void> {
    const errors: unknown[] = [...this.fileCleanupFailures];
    try {
      await this.processes.cleanup();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      const error = new AggregateError(errors, "Executor cleanup failed", { cause: errors[0] });
      if (this.fileCleanupFailures.length) error.name = "FileWriteCleanupError";
      throw error;
    }
  }

  async listFiles(dir = ".", signal?: AbortSignal): Promise<string[]> {
    const args = parseAgentToolInput("list_files", { dir });
    const start = resolveInsideProject(this.rootPath, args.dir);
    if (!exists(start)) return [];
    const results: string[] = [];
    let visited = 0;
    const walk = (current: string, depth: number) => {
      signal?.throwIfAborted();
      if (depth > 48 || visited > 10_000) throw new Error("Project listing budget exceeded");
      const relative = path.relative(this.rootPath, current).replace(/\\/g, "/") || ".";
      resolveInsideProject(this.rootPath, relative);
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        visited += 1;
        if (results.length >= 1500) return;
        if (
          IGNORED_DIRS.has(entry.name) ||
          isProtectedProjectPath(entry.name) ||
          entry.isSymbolicLink()
        )
          continue;
        const rel = path
          .relative(this.rootPath, path.join(current, entry.name))
          .replace(/\\/g, "/");
        if (!ProjectRelativePathSchema.safeParse(rel).success) continue;
        try {
          resolveInsideProject(this.rootPath, rel);
        } catch {
          continue;
        }
        if (entry.isDirectory()) walk(path.join(current, entry.name), depth + 1);
        else if (entry.isFile()) results.push(rel);
      }
    };
    walk(start, 0);
    return results.sort();
  }

  private readBuffer(relPath: string, signal?: AbortSignal): Buffer {
    signal?.throwIfAborted();
    const target = resolveInsideProject(
      this.rootPath,
      parseAgentToolInput("read_file", { path: relPath }).path,
    );
    const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink > 1)
        throw new Error("Only regular, unlinked files are accessible");
      if (stat.size > MAX_FILE_BYTES) throw new Error("File exceeds byte limit");
      // Bounded read even if another process grows the file after fstat.
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (size > MAX_FILE_BYTES) throw new Error("File exceeds byte limit");
      return buffer.subarray(0, size);
    } finally {
      fs.closeSync(fd);
    }
  }
  async readFile(relPath: string, signal?: AbortSignal): Promise<string> {
    return this.readBuffer(relPath, signal).toString("utf8");
  }
  async readFileSnapshot(relPath: string, signal?: AbortSignal): Promise<FileReadSnapshot> {
    const buffer = this.readBuffer(relPath, signal);
    return { path: relPath, content: buffer.toString("utf8"), revision: revision(buffer) };
  }
  async writeFile(
    relPath: string,
    content: string,
    options: FileWriteOptions = {},
  ): Promise<FileWriteResult> {
    const args = parseAgentToolInput("write_file", {
      path: relPath,
      content,
      expectedRevision: options.expectedRevision,
    });
    const signal = options.signal;
    signal?.throwIfAborted();
    let target = resolveInsideProject(this.rootPath, args.path);
    const created = !exists(target);
    if (!created && !fs.lstatSync(target).isFile())
      throw new Error("Cannot overwrite an existing directory or special file");
    const prior = created ? null : revision(this.readBuffer(args.path, signal));
    const expectedRevision = args.expectedRevision;
    if (created) {
      if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== "")
        throw new Error("REVISION_CONFLICT: New files require a create-only revision");
    } else if (
      typeof expectedRevision !== "string" ||
      expectedRevision.length === 0 ||
      expectedRevision !== prior
    ) {
      throw new Error("REVISION_CONFLICT: Existing files require their current revision");
    }
    const parentRelative = path.relative(this.rootPath, path.dirname(target));
    const temporary = path.join(path.dirname(target), `.epowork-${randomUUID()}.tmp`);
    const bytes = Buffer.from(args.content, "utf8");
    const createdParents: string[] = [];
    let lockPath: string | undefined;
    let handle: FileHandle | undefined;
    let lockFd: number | undefined;
    let ownsLock = false;
    let failure: unknown;
    let result!: FileWriteResult;
    let committed = false;
    let ownsTemporary = false;
    try {
      let parent = this.rootPath;
      for (const part of parentRelative.split(path.sep).filter(Boolean)) {
        signal?.throwIfAborted();
        parent = path.join(parent, part);
        if (!exists(parent)) {
          try {
            fs.mkdirSync(parent);
            createdParents.push(parent);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
        resolveInsideProject(this.rootPath, path.relative(this.rootPath, parent));
      }
      target = resolveInsideProject(this.rootPath, args.path);
      lockPath = fileWriteLockPath(target);
      handle = await fs.promises.open(temporary, "wx", 0o600);
      ownsTemporary = true;
      for (let offset = 0; offset < bytes.length;) {
        signal?.throwIfAborted();
        const { bytesWritten } = await handle.write(
          bytes,
          offset,
          Math.min(64 * 1024, bytes.length - offset),
          offset,
        );
        if (bytesWritten < 1) throw new Error("File write made no progress");
        offset += bytesWritten;
      }
      signal?.throwIfAborted();
      await handle.sync();
      await handle.close();
      handle = undefined;
      // Let queued IPC cancellation run before the synchronous commit. Only the temporary
      // file has been touched so far, including when cancellation arrives during an I/O await.
      await setImmediate();
      signal?.throwIfAborted();
      resolveInsideProject(this.rootPath, args.path);
      lockFd = acquireFileWriteLock(lockPath);
      ownsLock = true;
      const current = exists(target) ? revision(this.readBuffer(args.path, signal)) : null;
      if (current !== prior) throw new Error("REVISION_CONFLICT: File changed while saving");
      signal?.throwIfAborted();
      // The exclusive lock coordinates normal application writers across processes.
      // Do not reap a crashed writer's lock by PID: recovery must explicitly inspect it.
      // No await under the lock. Content revisions/sidecars are not a portable filesystem
      // CAS against a malicious same-account process that can bypass the protocol.
      if (created) {
        try {
          // Exclusive even if another process creates the destination after the last check.
          fs.linkSync(temporary, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            throw new Error("REVISION_CONFLICT: File appeared while creating", { cause: error });
          throw error;
        }
      } else {
        fs.renameSync(temporary, target);
        ownsTemporary = false;
      }
      committed = true;
      result = { created, bytes: bytes.length, revision: revision(bytes) };
    } catch (error) {
      failure = error;
    }
    const cleanupErrors: unknown[] = [];
    if (handle) {
      try {
        await handle.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (ownsTemporary) {
      try {
        fs.unlinkSync(temporary);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (lockFd !== undefined) {
      try {
        fs.closeSync(lockFd);
        lockFd = undefined;
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (ownsLock && lockFd === undefined && lockPath !== undefined) {
      try {
        fs.unlinkSync(lockPath);
        ownsLock = false;
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (!committed) {
      // Only remove empty directories exclusively created by this save. Never
      // recursively remove a parent that another editor may now be using.
      for (const directory of createdParents.reverse()) {
        try {
          fs.rmdirSync(directory);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") cleanupErrors.push(error);
        }
      }
    }
    if (cleanupErrors.length) {
      const error = new FileWriteCleanupError(
        temporary,
        cleanupErrors,
        failure,
        ownsLock ? lockPath : undefined,
      );
      this.fileCleanupFailures.push(error);
      throw error;
    }
    if (failure !== undefined) throw failure;
    return result;
  }
  async deleteFile(relPath: string, signal?: AbortSignal): Promise<{ deleted: boolean }> {
    signal?.throwIfAborted();
    const args = parseAgentToolInput("delete_file", { path: relPath });
    const target = resolveInsideProject(this.rootPath, args.path);
    if (!exists(target)) return { deleted: false };
    if (!fs.lstatSync(target).isFile()) throw new Error("Only regular files may be deleted");
    const lockPath = fileWriteLockPath(target);
    const lockFd = acquireFileWriteLock(lockPath);
    let failure: unknown;
    let result!: { deleted: boolean };
    try {
      // Deletes must honor the same cross-process commit lock as saves. There is
      // no await between validation, deletion and releasing this lock.
      signal?.throwIfAborted();
      resolveInsideProject(this.rootPath, args.path);
      if (!exists(target)) result = { deleted: false };
      else {
        if (!fs.lstatSync(target).isFile()) throw new Error("Only regular files may be deleted");
        fs.unlinkSync(target);
        result = { deleted: true };
      }
    } catch (error) {
      failure = error;
    }
    const cleanupErrors: unknown[] = [];
    let closed = false;
    try {
      fs.closeSync(lockFd);
      closed = true;
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (closed) {
      try {
        fs.unlinkSync(lockPath);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length) {
      const error = new FileWriteCleanupError("", cleanupErrors, failure, lockPath);
      this.fileCleanupFailures.push(error);
      throw error;
    }
    if (failure !== undefined) throw failure;
    return result;
  }
  async grepFiles(
    pattern: string,
    dir = ".",
    signal?: AbortSignal,
  ): Promise<Array<{ path: string; line: number; text: string }>> {
    const args = parseAgentToolInput("grep_files", { pattern, dir });
    const files = await this.listFiles(args.dir, signal);
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let scanned = 0;
    for (const rel of files) {
      signal?.throwIfAborted();
      if (matches.length >= 100 || scanned >= 8 * MAX_FILE_BYTES) break;
      const stat = fs.statSync(resolveInsideProject(this.rootPath, rel));
      if (stat.size > MAX_FILE_BYTES) continue;
      const content = this.readBuffer(rel, signal).toString("utf8");
      scanned += Buffer.byteLength(content);
      if (content.includes("\0")) continue;
      const lines = content.split(/\r?\n/);
      for (let index = 0; index < lines.length && matches.length < 100; index += 1) {
        const line = lines[index] ?? "";
        if (line.includes(args.pattern))
          matches.push({ path: rel, line: index + 1, text: line.slice(0, 240) });
      }
    }
    return matches;
  }

  private assertSafeRepository(): void {
    validateProjectRoot(this.rootPath);
    const git = path.join(this.rootPath, ".git");
    if (!exists(git) || !fs.lstatSync(git).isDirectory() || fs.lstatSync(git).isSymbolicLink())
      throw new Error("A direct .git directory is required (linked worktrees are not supported)");
    assertNoLinkedAncestors(git);
    let visited = 0;
    const scan = (directory: string) => {
      if (++visited > 25_000) throw new Error("Git metadata budget exceeded");
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1))
          throw new Error("Linked Git metadata is not supported");
        if (stat.isDirectory()) scan(full);
      }
    };
    scan(git);
    for (const rel of ["commondir", "config.worktree", "objects/info/alternates", "info/grafts"])
      if (exists(path.join(git, rel)))
        throw new Error("External Git storage/configuration is not supported");
    const configPath = path.join(git, "config");
    if (!exists(configPath)) return;
    if (fs.statSync(configPath).size > 64 * 1024) throw new Error("Git config exceeds limit");
    let section = "";
    for (const raw of fs.readFileSync(configPath, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || /^[#;]/.test(line)) continue;
      const heading = /^\[([a-z]+)(?:\s+"[^"\r\n]*")?\]$/i.exec(line);
      if (heading) {
        section = heading[1]!.toLowerCase();
        continue;
      }
      const setting = /^([a-z][a-z0-9]*)\s*=\s*([^\\]*)$/i.exec(line);
      const allowed: Record<string, readonly string[]> = {
        core: [
          "repositoryformatversion",
          "filemode",
          "bare",
          "logallrefupdates",
          "ignorecase",
          "symlinks",
          "precomposeunicode",
          "autocrlf",
        ],
        user: ["name", "email"],
        remote: ["url", "fetch", "pushurl"],
        branch: ["remote", "merge", "rebase"],
        init: ["defaultbranch"],
        extensions: ["objectformat"],
      };
      if (!setting || !allowed[section]?.includes(setting[1]!.toLowerCase()))
        throw new Error(
          "Unsafe Git config: executable hooks, filters, includes or configuration are not allowed",
        );
      if (
        section === "core" &&
        setting[1]!.toLowerCase() === "bare" &&
        setting[2]!.trim() !== "false"
      )
        throw new Error("Bare repositories are not supported");
    }
  }
  private async git(
    args: string[],
    signal?: AbortSignal,
    initialize = false,
  ): Promise<ProcessResult> {
    signal?.throwIfAborted();
    if (!initialize) this.assertSafeRepository();
    const hooks = fs.mkdtempSync(path.join(os.tmpdir(), "epowork-no-hooks-"));
    const emptyConfig = path.join(hooks, "empty-config");
    fs.writeFileSync(emptyConfig, "", { flag: "wx", mode: 0o600 });
    const env = {
      ...buildSafeChildEnv(),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: emptyConfig,
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "",
      GIT_LITERAL_PATHSPECS: "1",
      GIT_CEILING_DIRECTORIES: path.dirname(this.rootPath),
    };
    try {
      return await this.processes.run(
        "git",
        [
          "--no-pager",
          "-c",
          `core.hooksPath=${hooks}`,
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.untrackedCache=false",
          "-c",
          "core.attributesFile=" + emptyConfig,
          "-c",
          "credential.helper=",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "tag.gpgSign=false",
          "-c",
          "diff.external=",
          "-c",
          "submodule.recurse=false",
          ...args,
        ],
        this.rootPath,
        { signal, timeoutMs: 15_000, env },
      );
    } finally {
      fs.rmSync(hooks, { recursive: true, force: true });
    }
  }
  async initializeGit(signal?: AbortSignal): Promise<void> {
    const result = await this.git(["init"], signal, true);
    if (result.exitCode !== 0) throw new Error(result.stderr || "Git initialization failed");
  }
  async gitStatus(signal?: AbortSignal): Promise<{ stdout: string; clean: boolean }> {
    parseAgentToolInput("git_status", {});
    const result = await this.git(["status", "--porcelain", "--ignore-submodules=all"], signal);
    if (result.exitCode !== 0) throw new Error(result.stderr || "git status failed");
    return { stdout: result.stdout, clean: !result.stdout.trim() };
  }
  private async safeTrackedFiles(signal?: AbortSignal): Promise<string[]> {
    const result = await this.git(["ls-files", "-z"], signal);
    if (result.exitCode !== 0) throw new Error(result.stderr || "git ls-files failed");
    return result.stdout
      .split("\0")
      .filter((file) => file && ProjectRelativePathSchema.safeParse(file).success)
      .map((file) => {
        resolveInsideProject(this.rootPath, file);
        return file;
      });
  }
  async gitDiff(relPath?: string, signal?: AbortSignal): Promise<string> {
    const args = parseAgentToolInput("git_diff", { path: relPath });
    const files = args.path ? [args.path] : await this.safeTrackedFiles(signal);
    if (args.path) resolveInsideProject(this.rootPath, args.path);
    if (!files.length) return "";
    if (files.length > 1500) throw new Error("Git diff file budget exceeded");
    const result = await this.git(
      ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--", ...files],
      signal,
    );
    if (result.exitCode !== 0) throw new Error(result.stderr || "git diff failed");
    return result.stdout;
  }
  async gitCommit(
    message: string,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; exitCode: number }> {
    const args = parseAgentToolInput("git_commit", { message });
    const staged = await this.git(
      ["diff", "--cached", "--name-only", "-z", "--no-ext-diff", "--no-textconv"],
      signal,
    );
    if (staged.exitCode !== 0) throw new Error(staged.stderr || "Cannot inspect staged files");
    if (
      staged.stdout
        .split("\0")
        .some((file) => file && !ProjectRelativePathSchema.safeParse(file).success)
    )
      throw new Error("Protected files are staged; commit refused");
    const files = [
      ...new Set([
        ...(await this.listFiles(".", signal)),
        ...(await this.safeTrackedFiles(signal)),
      ]),
    ];
    if (files.length > 1500) throw new Error("Git commit file budget exceeded");
    if (files.length) {
      const add = await this.git(["add", "-A", "--", ...files], signal);
      if (add.exitCode !== 0) return { stdout: add.stderr || add.stdout, exitCode: add.exitCode };
    }
    const result = await this.git(
      ["commit", "--no-verify", "--no-gpg-sign", "-m", args.message],
      signal,
    );
    return { stdout: `${result.stdout}\n${result.stderr}`.trim(), exitCode: result.exitCode };
  }
  async execCommand(
    command: string,
    timeoutMs = 60_000,
    signal?: AbortSignal,
  ): Promise<ProcessResult> {
    const args = parseAgentToolInput("run_command", { command });
    validateProjectRoot(this.rootPath);
    // This low-level primitive is not a sandbox. All model/RPC callers must first authorize it.
    if (process.platform === "win32") {
      const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
      return this.processes.run(
        path.join(systemRoot, "System32", "cmd.exe"),
        ["/d", "/s", "/c", `"${args.command}"`],
        this.rootPath,
        { timeoutMs, signal, windowsVerbatimArguments: true },
      );
    }
    return this.processes.run("/bin/sh", ["-c", args.command], this.rootPath, {
      timeoutMs,
      signal,
    });
  }
}

export type StarterTemplateId = "blank" | "node-ts" | "react-vite";
/** Create is deliberately separate from open: an existing directory is never scaffolded over. */
export async function scaffoldLocalProject(
  projectRoot: string,
  name: string,
  template: StarterTemplateId,
  signal?: AbortSignal,
): Promise<void> {
  const input = CreateProjectInputSchema.parse({ name, template });
  signal?.throwIfAborted();
  if (!path.isAbsolute(projectRoot))
    throw new Error("An absolute trusted project root is required");
  assertNoLinkedAncestors(path.dirname(projectRoot));
  if (exists(projectRoot))
    throw new Error("PROJECT_EXISTS: Open the existing directory instead of creating over it");
  fs.mkdirSync(projectRoot); // exclusive; never recursive over a pre-existing directory
  const executor = new LocalProjectExecutor(projectRoot);
  try {
    if (input.template === "blank")
      await executor.writeFile(
        "README.md",
        `# ${input.name}\n\nCreated with EpoCanvas Desktop.\n`,
        { signal },
      );
    else if (input.template === "node-ts") {
      await executor.writeFile(
        "package.json",
        JSON.stringify(
          {
            name: input.name.toLowerCase().replace(/[^a-z0-9-]/g, "-") || "local-app",
            version: "0.1.0",
            type: "module",
            scripts: {
              build: "node --check src/index.mjs && node -e \"console.log('Build check OK')\"",
              test: "node --test src/index.test.mjs",
              start: "node src/index.mjs",
            },
          },
          null,
          2,
        ),
        { signal },
      );
      await executor.writeFile(
        "src/index.mjs",
        'export function greet(target = "World") {\n  return `Hello, ${target}!`;\n}\n\nconsole.log(greet());\n',
        { signal },
      );
      await executor.writeFile(
        "src/index.test.mjs",
        'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { greet } from "./index.mjs";\ntest("greets the requested name", () => assert.equal(greet("EpoCanvas"), "Hello, EpoCanvas!"));\n',
        { signal },
      );
    } else {
      await executor.writeFile(
        "package.json",
        JSON.stringify(
          {
            name: input.name.toLowerCase().replace(/[^a-z0-9-]/g, "-") || "react-app",
            version: "0.1.0",
            type: "module",
            scripts: { dev: "vite", build: "vite build" },
            dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
            devDependencies: { "@vitejs/plugin-react": "^5.0.0", vite: "^7.0.0" },
          },
          null,
          2,
        ),
        { signal },
      );
      await executor.writeFile(
        "index.html",
        '<!doctype html>\n<html>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.jsx"></script>\n  </body>\n</html>\n',
        { signal },
      );
      await executor.writeFile(
        "src/main.jsx",
        'import { createRoot } from "react-dom/client";\nimport { App } from "./App.jsx";\ncreateRoot(document.getElementById("root")).render(<App />);\n',
        { signal },
      );
      await executor.writeFile(
        "src/App.jsx",
        `export function App() {\n  return <main style={{ padding: 24 }}><h1>{${JSON.stringify(input.name).replace(/</g, "\\u003c")}}</h1></main>;\n}\n`,
        { signal },
      );
    }
    await executor.initializeGit(signal);
  } catch (error) {
    await executor.cleanup();
    // This directory was exclusively created by this call; no user directory is removed.
    if (exists(projectRoot)) {
      validateProjectRoot(projectRoot);
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
    throw error;
  }
}

// Keep the shared schema visible to consumers without introducing another schema implementation.
export { AgentToolSchemas };
