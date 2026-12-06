import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startWorkerMessageLoop, type WorkerOutboundMessage } from "./process-host.js";
import { ProcessSupervisor } from "./process-utils.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("worker cancellation before command startup", () => {
  it("rejects an already cancelled supervisor request before creating a helper or target", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "epowork-pre-abort-"));
    roots.push(root);
    const controller = new AbortController();
    controller.abort(new DOMException("Cancelled before launch", "AbortError"));
    const events: unknown[] = [];
    const supervisor = new ProcessSupervisor({ onEvent: (event) => events.push(event) });
    expect(() =>
      supervisor.run(
        process.execPath,
        ["-e", "require('fs').writeFileSync('sentinel.txt','bad')"],
        root,
        { signal: controller.signal },
      ),
    ).toThrow("Cancelled before launch");
    await supervisor.cleanup();
    expect(events).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it("registers before the execution barrier and cancels twice without launching a command", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "epowork-start-barrier-"));
    roots.push(root);
    const entered = deferred();
    const release = deferred();
    const finished = deferred();
    const messages: WorkerOutboundMessage[] = [];
    const descriptors = ["connected", "send"].map(
      (key) => [key, Object.getOwnPropertyDescriptor(process, key)] as const,
    );
    Object.defineProperty(process, "connected", { configurable: true, value: true });
    Object.defineProperty(process, "send", {
      configurable: true,
      value: (message: WorkerOutboundMessage) => {
        messages.push(message);
        if (message.type === "project.result") finished.resolve();
        return true;
      },
    });
    const loop = startWorkerMessageLoop({
      beforeProjectStart: async (_id, signal) => {
        expect(signal.aborted).toBe(false);
        entered.resolve();
        await release.promise;
      },
    });
    try {
      process.emit(
        "message",
        {
          type: "project",
          requestId: "before-start",
          projectId: "project",
          projectRoot: root,
          operation: "run_command",
          input: { command: "node -e \"require('fs').writeFileSync('sentinel.txt','bad')\"" },
          userInitiated: true,
          executionMode: "trusted_project",
          trustedExecution: { runId: "before-start", projectId: "project", confirmedByUser: true },
        },
        undefined,
      );
      await entered.promise;
      process.emit("message", { type: "cancel", runId: "before-start" }, undefined);
      process.emit("message", { type: "cancel", runId: "before-start" }, undefined);
      expect(messages).toEqual([]);
      expect(fs.readdirSync(root)).toEqual([]);
      release.resolve();
      await finished.promise;
      expect(messages).toEqual([
        expect.objectContaining({
          type: "project.result",
          requestId: "before-start",
          ok: false,
          cancelled: true,
          interrupted: false,
        }),
      ]);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      release.resolve();
      await loop.close();
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(process, key, descriptor);
        else Reflect.deleteProperty(process, key);
      }
    }
  });
});
