import fs from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  WindowsJobInterruptedError,
  WindowsJobProtocol,
  startWindowsJob,
  windowsJobHelperPath,
  type WindowsJobEvent,
} from "./windows-job.js";

const token = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const identity = { token, helperPid: 101, ownerPid: 102, ancestorPid: 103 };
const prefix = `\x1eEPOJOB:${token}:`;
const nativeHelper = process.env.EPO_JOB_TEST_HELPER
  ? resolve(process.env.EPO_JOB_TEST_HELPER)
  : process.platform === "win32"
    ? windowsJobHelperPath()
    : "";

function ready(overrides: Record<string, unknown> = {}): WindowsJobEvent {
  return {
    protocolVersion: 1,
    event: "ready",
    helperPid: identity.helperPid,
    ownerPid: identity.ownerPid,
    ancestorPid: identity.ancestorPid,
    pid: 104,
    jobAssigned: true,
    ownerInJob: false,
    ancestorInJob: false,
    limitFlags: 0x2000,
    ...overrides,
  };
}

function completion(overrides: Record<string, unknown> = {}): WindowsJobEvent {
  return {
    protocolVersion: 1,
    event: "complete",
    helperPid: identity.helperPid,
    ownerPid: identity.ownerPid,
    ancestorPid: identity.ancestorPid,
    pid: 104,
    reason: "exited",
    exitCode: 17,
    activeProcesses: 0,
    pids: [],
    emptyObservations: 3,
    ...overrides,
  };
}

function accept(protocol: WindowsJobProtocol, event: WindowsJobEvent): void {
  protocol.acceptLine(`${prefix}${JSON.stringify(event)}`);
}

describe("Windows Job protocol v1", () => {
  it("accepts the ordered ready/inspect/complete sequence and verifies the helper exit", () => {
    const onEvent = vi.fn();
    const protocol = new WindowsJobProtocol({ ...identity, onEvent });
    accept(protocol, ready());
    accept(protocol, {
      protocolVersion: 1,
      event: "inspect",
      helperPid: identity.helperPid,
      ownerPid: identity.ownerPid,
      ancestorPid: identity.ancestorPid,
      pid: 104,
      activeProcesses: 2,
      pids: [104, 105],
    });
    accept(protocol, completion());
    expect(protocol.finish(17, null)).toMatchObject({ event: "complete", exitCode: 17 });
    expect(onEvent).toHaveBeenCalledTimes(3);
  });

  it("rejects records with the wrong version, token, or process identity", () => {
    const wrongVersion = new WindowsJobProtocol(identity);
    expect(() => accept(wrongVersion, ready({ protocolVersion: 2 }))).toThrow(/version/i);

    const wrongToken = new WindowsJobProtocol(identity);
    expect(() =>
      wrongToken.acceptLine(`\x1eEPOJOB:${"0".repeat(32)}:${JSON.stringify(ready())}`),
    ).toThrow(/authenticated/i);

    const wrongIdentity = new WindowsJobProtocol(identity);
    expect(() => accept(wrongIdentity, ready({ helperPid: 999 }))).toThrow(/identity/i);
  });

  it("rejects duplicate, out-of-order, and incomplete records", () => {
    const inspectFirst = new WindowsJobProtocol(identity);
    expect(() =>
      accept(inspectFirst, {
        protocolVersion: 1,
        event: "inspect",
        helperPid: identity.helperPid,
        ownerPid: identity.ownerPid,
        ancestorPid: identity.ancestorPid,
        pid: 104,
        pids: [],
      }),
    ).toThrow(/out-of-order/i);

    const duplicateReady = new WindowsJobProtocol(identity);
    accept(duplicateReady, ready());
    expect(() => accept(duplicateReady, ready())).toThrow(/duplicate|out-of-order/i);
  });

  it("requires the same root PID and a fully empty Job at completion", () => {
    const wrongRoot = new WindowsJobProtocol(identity);
    accept(wrongRoot, ready());
    expect(() => accept(wrongRoot, completion({ pid: 999 }))).toThrow(
      /cleanup or completion identity/i,
    );

    const nonempty = new WindowsJobProtocol(identity);
    accept(nonempty, ready());
    expect(() => accept(nonempty, completion({ pids: [105] }))).toThrow(
      /cleanup or completion identity/i,
    );
  });

  it("verifies uint32 helper exit status and keeps natural exit 130 distinct from cancellation", () => {
    const protocol = new WindowsJobProtocol(identity);
    accept(protocol, ready());
    accept(protocol, completion({ exitCode: 130 }));
    expect(protocol.finish(130, null).reason).toBe("exited");
    expect(() => protocol.finish(0, null)).toThrow(/exit code did not match/i);

    const failedHelper = new WindowsJobProtocol(identity);
    accept(failedHelper, ready());
    accept(failedHelper, completion());
    expect(() => failedHelper.finish(null, "SIGKILL")).toThrow(/unexpectedly/i);
    const timeout = new WindowsJobProtocol(identity);
    accept(timeout, ready());
    accept(timeout, completion({ reason: "timeout", exitCode: 124 }));
    expect(timeout.finish(124, null).reason).toBe("timeout");

    const badTimeout = new WindowsJobProtocol(identity);
    accept(badTimeout, ready());
    expect(() => accept(badTimeout, completion({ reason: "timeout", exitCode: 0 }))).toThrow(
      /cleanup or completion identity/i,
    );
  });

  it("rejects inconsistent, duplicate, or wrong-root inspection accounting", () => {
    for (const overrides of [
      { activeProcesses: 0, pids: [104] },
      { activeProcesses: 2, pids: [104, 104] },
      { activeProcesses: 1, pids: [0] },
      { activeProcesses: 1, pids: [104], pid: 999 },
      { activeProcesses: undefined, pids: [] },
    ]) {
      const protocol = new WindowsJobProtocol(identity);
      accept(protocol, ready());
      expect(() =>
        accept(protocol, {
          protocolVersion: 1,
          event: "inspect",
          ...identity,
          pid: 104,
          ...overrides,
        }),
      ).toThrow(/inconsistent.*accounting/i);
    }
  });

  it("requires repeated empty accounting and never accepts cleanup after Query or Terminate failure", () => {
    for (const emptyObservations of [undefined, 0, 1, 2, -1, 3.5]) {
      const protocol = new WindowsJobProtocol(identity);
      accept(protocol, ready());
      expect(() => accept(protocol, completion({ emptyObservations }))).toThrow(/cleanup/i);
    }
    for (const operation of ["QueryInformationJobObject(accounting)", "TerminateJobObject"]) {
      const protocol = new WindowsJobProtocol(identity);
      accept(protocol, ready());
      accept(protocol, { protocolVersion: 1, event: "error", operation, win32Error: 5 });
      expect(() => protocol.finish(125, null)).toThrow(/containment failed/i);
      expect(() => accept(protocol, completion())).toThrow(/terminal/i);
      expect(() => protocol.finish(0, null)).toThrow(/terminal/i);
    }
  });

  it("reports an interruption with a stable error type and reason", () => {
    const error = new WindowsJobInterruptedError("ancestor-exit");
    expect(error).toMatchObject({
      name: "WindowsJobInterruptedError",
      reason: "ancestor-exit",
      message: "Windows Job execution interrupted (ancestor-exit)",
    });
  });
});

describe.skipIf(process.platform !== "win32")("Windows Job fd3 status channel", () => {
  it("keeps failed cleanup and every repeated stop rejected after helper death at ready", async () => {
    const directory = fs.mkdtempSync(join(os.tmpdir(), "epowork-failed-stop-"));
    const sentinel = join(directory, "must-not-start.txt");
    const controller = new AbortController();
    const events: WindowsJobEvent[] = [];
    try {
      const running = startWindowsJob(
        process.execPath,
        ["-e", `require('node:fs').writeFileSync(${JSON.stringify(sentinel)},'started')`],
        directory,
        { env: process.env, signal: controller.signal, timeoutMs: 10_000 },
        {
          helperPath: nativeHelper,
          onEvent: (event) => {
            events.push(event);
            if (event.event === "ready") {
              // Validated ready is the exact pre-go barrier: the real target
              // exists in the Job, and no target code has been permitted.
              process.kill(event.helperPid as number, "SIGKILL");
              controller.abort();
            }
          },
        },
      );
      const error: unknown = await running.done.catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        message: expect.stringMatching(/cleanup|interrupted|acknowledgement/i),
      });
      expect((error as Error).name).not.toBe("AbortError");
      const firstStop = running.stop();
      const secondStop = running.stop();
      expect(secondStop).toBe(firstStop);
      await expect(firstStop).rejects.toThrow(/cleanup|interrupted|acknowledgement/i);
      await expect(secondStop).rejects.toThrow(/cleanup|interrupted|acknowledgement/i);
      expect(events.map((event) => event.event)).toEqual(["ready"]);
      expect(fs.existsSync(sentinel)).toBe(false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it("honors cancellation from validated ready before permitting target execution", async () => {
    const directory = fs.mkdtempSync(join(os.tmpdir(), "epowork-before-go-"));
    const sentinel = join(directory, "must-not-start.txt");
    const controller = new AbortController();
    const events: WindowsJobEvent[] = [];
    try {
      const running = startWindowsJob(
        process.execPath,
        ["-e", `require('node:fs').writeFileSync(${JSON.stringify(sentinel)},'started')`],
        directory,
        { env: process.env, signal: controller.signal, timeoutMs: 10_000 },
        {
          helperPath: nativeHelper,
          onEvent: (event) => {
            events.push(event);
            if (event.event === "ready") controller.abort();
          },
        },
      );
      await expect(running.done).rejects.toMatchObject({ name: "AbortError" });
      await expect(running.stop()).resolves.toBeUndefined();
      expect(fs.existsSync(sentinel)).toBe(false);
      expect(events.find((event) => event.event === "complete")).toMatchObject({
        reason: "cancel",
        activeProcesses: 0,
        pids: [],
      });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it("keeps target stderr out of the authenticated protocol and preserves normal exit 130", async () => {
    const tokenLike = `\x1eEPOJOB:${"f".repeat(32)}:{"protocolVersion":1,"event":"complete","activeProcesses":0}`;
    const events: WindowsJobEvent[] = [];
    const running = startWindowsJob(
      process.execPath,
      ["-e", `process.stderr.write(${JSON.stringify(tokenLike)});process.exit(130)`],
      process.cwd(),
      { env: process.env, timeoutMs: 10_000 },
      { helperPath: nativeHelper, onEvent: (event) => events.push(event) },
    );

    const result = await running.done;
    expect(result.exitCode).toBe(130);
    expect(result.stderr).toContain(tokenLike);
    expect(events.map((event) => event.event)).toEqual(["ready", "complete"]);
    expect(events.every((event) => event.protocolVersion === 1)).toBe(true);
    expect(events[0]).toMatchObject({
      helperPid: expect.any(Number),
      ownerPid: process.pid,
      ancestorPid: process.ppid,
    });
  });

  it("returns the timeout contract only for a verified timeout completion", async () => {
    const result = await startWindowsJob(
      process.execPath,
      ["-e", "setInterval(()=>{},1000)"],
      process.cwd(),
      { env: process.env, timeoutMs: 250 },
      { helperPath: nativeHelper },
    ).done;
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain("Timed out after 250ms");
  });

  it("rejects explicit cleanup as an interruption after native cleanup is verified", async () => {
    let readyResolve!: () => void;
    let readyReject!: (error: unknown) => void;
    const readySeen = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const events: WindowsJobEvent[] = [];
    const running = startWindowsJob(
      process.execPath,
      ["-e", "setInterval(()=>{},1000)"],
      process.cwd(),
      { env: process.env, timeoutMs: 10_000 },
      {
        helperPath: nativeHelper,
        onEvent: (event) => {
          events.push(event);
          if (event.event === "ready") readyResolve();
        },
      },
    );

    void running.done.catch(readyReject);
    const outcome = running.done.then(
      () => new Error("Expected cleanup to interrupt the Windows Job"),
      (error: unknown) => error,
    );
    await readySeen;
    const stopResult = await running.stop().then(
      () => undefined,
      (error: unknown) => error,
    );
    const outcomeResult = await outcome;
    expect(
      stopResult,
      JSON.stringify({ events, outcomeResult: String(outcomeResult) }),
    ).toBeUndefined();
    expect(outcomeResult).toMatchObject({
      name: "WindowsJobInterruptedError",
      reason: "cleanup",
    });
  }, 15_000);
});
