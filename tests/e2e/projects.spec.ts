import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures/desktop";

async function seedProject(directory: string): Promise<void> {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "keep.txt"), "existing project: preserve exactly\n");
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({
      name: "fixture-local-project",
      private: true,
      scripts: { build: "node build.mjs" },
    }),
  );
  fs.writeFileSync(
    path.join(directory, "build.mjs"),
    `import fs from 'node:fs';
fs.appendFileSync('build-count.txt', 'build\\n');
console.log('REAL_FIXTURE_BUILD_OK');
`,
  );
}

test("G4/G8: opening existing files does not scaffold; optimistic edits reject concurrent disk changes", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  const originalPackage = fs.readFileSync(path.join(desktop.projectDir, "package.json"), "utf8");
  await desktop.start();
  const project = await desktop.page.evaluate(
    async (rootPath) =>
      (await window.epocanvas.projects.open({ rootPath, name: "Existing 中文 project" })).project,
    desktop.projectDir,
  );
  expect(fs.readFileSync(path.join(desktop.projectDir, "package.json"), "utf8")).toBe(
    originalPackage,
  );
  expect(fs.existsSync(path.join(desktop.projectDir, "src"))).toBe(false);
  await expect(
    desktop.page.evaluate(
      async (rootPath) =>
        window.epocanvas.projects.create({
          rootPath,
          name: "Must not overwrite",
          template: "node-ts",
        }),
      desktop.projectDir,
    ),
  ).rejects.toThrow();
  expect(fs.readFileSync(path.join(desktop.projectDir, "keep.txt"), "utf8")).toBe(
    "existing project: preserve exactly\n",
  );
  await expect(
    desktop.page.evaluate(
      (id) => window.epocanvas.projects.writeFile(id, "keep.txt", "revision-free overwrite"),
      project.id,
    ),
  ).rejects.toThrow(/conflict|changed|revision/i);
  const created = await desktop.page.evaluate(
    (id) => window.epocanvas.projects.writeFile(id, "new-file.txt", "new contents\n"),
    project.id,
  );
  expect(created.created).toBe(true);
  await expect(
    desktop.page.evaluate(
      (id) => window.epocanvas.projects.writeFile(id, "new-file.txt", "second create overwrite"),
      project.id,
    ),
  ).rejects.toThrow(/conflict|changed|revision/i);
  expect(fs.readFileSync(path.join(desktop.projectDir, "new-file.txt"), "utf8")).toBe(
    "new contents\n",
  );
  const file = await desktop.page.evaluate(
    async (id) => window.epocanvas.projects.readFile(id, "keep.txt"),
    project.id,
  );
  expect(file.revision).toBeTruthy();
  fs.writeFileSync(path.join(desktop.projectDir, "keep.txt"), "external concurrent edit\n");
  await expect(
    desktop.page.evaluate(
      async ({ id, revision }) =>
        window.epocanvas.projects.writeFile(id, "keep.txt", "stale editor draft\n", revision),
      { id: project.id, revision: file.revision },
    ),
  ).rejects.toThrow(/conflict|changed|revision/i);
  expect(fs.readFileSync(path.join(desktop.projectDir, "keep.txt"), "utf8")).toBe(
    "external concurrent edit\n",
  );
  const refreshed = await desktop.page.evaluate(
    async (id) => window.epocanvas.projects.readFile(id, "keep.txt"),
    project.id,
  );
  const saved = await desktop.page.evaluate(
    async ({ id, revision }) =>
      window.epocanvas.projects.writeFile(id, "keep.txt", "explicit fresh edit\n", revision),
    { id: project.id, revision: refreshed.revision },
  );
  expect(saved).toEqual({
    created: false,
    bytes: Buffer.byteLength("explicit fresh edit\n"),
    revision: createHash("sha256").update("explicit fresh edit\n").digest("hex"),
  });
  expect(fs.readFileSync(path.join(desktop.projectDir, "keep.txt"), "utf8")).toBe(
    "explicit fresh edit\n",
  );
  await desktop.restart();
  expect((await desktop.page.evaluate(() => window.epocanvas.projects.list())).projects).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: project.id, root_path: desktop.projectDir }),
    ]),
  );
});

test("G4/G8: authorized source reads and editor saves stay exact while command output and errors redact", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  const token = "sk-fixture-source-must-stay-exact-123456789";
  const original = `export const token = "${token}";\n`;
  const originalCrLf = "first preserved\r\nsecond preserved\r\n\r\n";
  const editedCrLf = "first changed\r\nsecond preserved\r\n\r\n";
  fs.writeFileSync(path.join(desktop.projectDir, "source.mjs"), original);
  fs.writeFileSync(path.join(desktop.projectDir, "line-endings.txt"), originalCrLf);
  await desktop.start();
  const { project } = await desktop.page.evaluate(
    (rootPath) => window.epocanvas.projects.open({ rootPath }),
    desktop.projectDir,
  );
  const snapshot = await desktop.page.evaluate(
    (id) => window.epocanvas.projects.readFile(id, "source.mjs"),
    project.id,
  );
  expect(snapshot).toEqual({
    content: original,
    revision: createHash("sha256").update(original).digest("hex"),
  });
  await desktop.restart();
  await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
  await desktop.page.getByRole("button", { name: "source.mjs", exact: true }).click();
  const editor = desktop.page.getByRole("textbox", { name: "Edit source.mjs", exact: true });
  await expect
    .poll(() => editor.locator(".cm-line").allTextContents())
    .toEqual(original.split("\n"));
  const edited = `${original}// unrelated editor change\n`;
  await editor.fill(edited);
  await desktop.page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(desktop.page.getByText("Saved source.mjs", { exact: true })).toBeVisible();
  expect(fs.readFileSync(path.join(desktop.projectDir, "source.mjs"), "utf8")).toBe(edited);
  await desktop.page.getByRole("button", { name: "line-endings.txt", exact: true }).click();
  const crlfEditor = desktop.page.getByRole("textbox", {
    name: "Edit line-endings.txt",
    exact: true,
  });
  await expect
    .poll(() => crlfEditor.locator(".cm-line").allTextContents())
    .toEqual(originalCrLf.split("\r\n"));
  await crlfEditor.fill(editedCrLf);
  await expect(desktop.page.getByText(/Unsaved changes/, { exact: false })).toBeVisible();
  await desktop.page.getByRole("button", { name: "Save", exact: true }).click();
  const editedCrLfBytes = Buffer.from(editedCrLf);
  await expect
    .poll(() => fs.readFileSync(path.join(desktop.projectDir, "line-endings.txt")))
    .toEqual(editedCrLfBytes);
  const crlfSnapshot = await desktop.page.evaluate(
    ({ id, relPath }) => window.epocanvas.projects.readFile(id, relPath),
    { id: project.id, relPath: "line-endings.txt" },
  );
  expect(crlfSnapshot).toEqual({
    content: editedCrLf,
    revision: createHash("sha256").update(editedCrLfBytes).digest("hex"),
  });
  await expect(desktop.page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await crlfEditor.press("Control+z");
  await expect
    .poll(() => crlfEditor.locator(".cm-line").allTextContents())
    .toEqual(originalCrLf.split("\r\n"));
  await expect(desktop.page.getByText(/Unsaved changes/, { exact: false })).toBeVisible();
  expect(fs.readFileSync(path.join(desktop.projectDir, "line-endings.txt"))).toEqual(
    editedCrLfBytes,
  );
  await crlfEditor.press("Control+y");
  await expect
    .poll(() => crlfEditor.locator(".cm-line").allTextContents())
    .toEqual(editedCrLf.split("\r\n"));
  await expect(desktop.page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await desktop.setNativeBuildDecision(0);
  const output = await desktop.page.evaluate(
    (id) =>
      window.epocanvas.projects.execBuild(
        id,
        "node -e \"process.stdout.write(require('fs').readFileSync('source.mjs','utf8'))\"",
      ),
    project.id,
  );
  expect(output.exitCode).toBe(0);
  expect(output.stdout).toContain("[REDACTED]");
  expect(output.stdout).not.toContain(token);
  await expect(
    desktop.page.evaluate(({ id, relPath }) => window.epocanvas.projects.readFile(id, relPath), {
      id: project.id,
      relPath: "missing-" + token + ".txt",
    }),
  ).rejects.toThrow("[REDACTED]");
  expect(desktop.logs.join("\n")).not.toContain(token);
});

test("G4/G9: vetoing dirty-window quit keeps SQLite usable; approving discard closes the app", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  await desktop.start();
  const { project } = await desktop.page.evaluate(
    (rootPath) => window.epocanvas.projects.open({ rootPath }),
    desktop.projectDir,
  );
  await desktop.restart();
  const originalFile = await desktop.page.evaluate(
    async (id) => window.epocanvas.projects.readFile(id, "keep.txt"),
    project.id,
  );
  await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
  await desktop.page.getByRole("button", { name: "keep.txt", exact: true }).click();
  const originalBytes = fs.readFileSync(path.join(desktop.projectDir, "keep.txt"));
  expect(originalBytes).toEqual(Buffer.from("existing project: preserve exactly\n"));
  expect(originalFile.content).toBe(originalBytes.toString("utf8"));
  expect(originalFile.revision).toBe(createHash("sha256").update(originalBytes).digest("hex"));
  const projectsEditor = desktop.page.getByRole("textbox", { name: "Edit keep.txt", exact: true });
  await projectsEditor.fill("unsaved draft retained after quit veto\n");
  await expect(
    desktop.page.getByRole("status").filter({ hasText: "Unsaved changes" }),
  ).toBeVisible();
  await desktop.page.getByRole("button", { name: "Work", exact: true }).click();
  await desktop.app.evaluate(({ app, dialog }) => {
    const state = globalThis as unknown as { closePrompts: number };
    state.closePrompts = 0;
    dialog.showMessageBoxSync = () => {
      state.closePrompts += 1;
      return 0;
    };
    app.quit();
  });
  await expect
    .poll(() =>
      desktop.app.evaluate(() => (globalThis as unknown as { closePrompts: number }).closePrompts),
    )
    .toBe(1);
  expect(desktop.page.isClosed()).toBe(false);
  await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
  await expect
    .poll(() => projectsEditor.locator(".cm-line").allTextContents())
    .toEqual("unsaved draft retained after quit veto\n".split("\n"));
  const { projects } = await desktop.page.evaluate(() => window.epocanvas.projects.list());
  expect(projects).toContainEqual(expect.objectContaining({ id: project.id }));
  const diskBytes = fs.readFileSync(path.join(desktop.projectDir, "keep.txt"));
  expect(diskBytes).toEqual(originalBytes);
  expect(originalFile.revision).toBe(createHash("sha256").update(diskBytes).digest("hex"));
  expect(
    await desktop.page.evaluate(
      ({ projectId, filePath }) => window.epocanvas.projects.readFile(projectId, filePath),
      { projectId: project.id, filePath: "keep.txt" },
    ),
  ).toEqual(originalFile);
  expect(
    await desktop.page.evaluate(() => window.epocanvas.chat.listConversations()),
  ).toMatchObject({ conversations: [] });
  expect(await desktop.page.evaluate(() => window.epocanvas.getInfo())).toMatchObject({
    dbPath: path.join(desktop.userData, "epocanvas.sqlite"),
  });
  const pendingSave = await desktop.app.evaluateHandle(({ ipcMain }) => {
    type Handler = (event: Electron.IpcMainInvokeEvent, raw: unknown) => Promise<unknown>;
    const { _invokeHandlers: handlers } = ipcMain as unknown as {
      _invokeHandlers: Map<string, Handler>;
    };
    const write = handlers.get("projects:writeFile");
    if (!write) throw new Error("Missing real project write handler");
    let holding = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Delay only the acknowledgment after the real revision-checked disk write.
    handlers.set("projects:writeFile", async (event, raw) => {
      const result = await write(event, raw);
      holding = true;
      await gate;
      return result;
    });
    return {
      holding: () => holding,
      release,
      restore() {
        release();
        handlers.set("projects:writeFile", write);
      },
    };
  });
  try {
    await desktop.page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => pendingSave.evaluate((probe) => probe.holding())).toBe(true);
    await projectsEditor.press("Control+z");
    await expect
      .poll(() => projectsEditor.locator(".cm-line").allTextContents())
      .toEqual(originalFile.content.split("\n"));
    await expect(desktop.page.getByRole("status").filter({ hasText: "Saving…" })).toBeVisible();
    await expect(
      desktop.page.getByRole("button", { name: "Run Agent in Project", exact: true }),
    ).toBeDisabled();
    await desktop.page.getByRole("button", { name: "Work", exact: true }).click();
    await desktop.app.evaluate(({ app }) => app.quit());
    await expect
      .poll(() =>
        desktop.app.evaluate(
          () => (globalThis as unknown as { closePrompts: number }).closePrompts,
        ),
      )
      .toBe(2);
    expect(desktop.page.isClosed()).toBe(false);
    await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
    await expect
      .poll(() => projectsEditor.locator(".cm-line").allTextContents())
      .toEqual(originalFile.content.split("\n"));
    await pendingSave.evaluate((probe) => probe.release());
    await expect(
      desktop.page.getByRole("status").filter({ hasText: "Unsaved changes" }),
    ).toBeVisible();
    const savedBytes = fs.readFileSync(path.join(desktop.projectDir, "keep.txt"));
    expect(savedBytes).toEqual(Buffer.from("unsaved draft retained after quit veto\n"));
    expect(
      await desktop.page.evaluate(
        ({ projectId, filePath }) => window.epocanvas.projects.readFile(projectId, filePath),
        { projectId: project.id, filePath: "keep.txt" },
      ),
    ).toEqual({
      content: savedBytes.toString("utf8"),
      revision: createHash("sha256").update(savedBytes).digest("hex"),
    });
  } finally {
    await pendingSave.evaluate((probe) => probe.restore());
    await pendingSave.dispose();
  }
  await desktop.app.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 1;
  });
  await Promise.all([desktop.app.waitForEvent("close"), desktop.stop()]);
  expect(desktop.logs).toContain("[lifecycle] stop discarded code=0");
  expect(desktop.page.isClosed()).toBe(true);
});

test("G4/G8: path traversal, absolute paths and junction escape cannot read/write outside project", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  const outside = path.join(desktop.root, "outside-private.txt");
  fs.writeFileSync(outside, "OUTSIDE_SENTINEL_DO_NOT_READ_OR_WRITE");
  const linked = path.join(desktop.projectDir, "outside-link");
  const outsideDir = path.join(desktop.root, "outside directory");
  fs.mkdirSync(outsideDir);
  fs.writeFileSync(path.join(outsideDir, "sentinel.txt"), "JUNCTION_SENTINEL");
  fs.symlinkSync(outsideDir, linked, process.platform === "win32" ? "junction" : "dir");
  await desktop.start();
  const { project } = await desktop.page.evaluate(
    async (rootPath) => window.epocanvas.projects.open({ rootPath }),
    desktop.projectDir,
  );
  for (const relPath of [
    "../outside-private.txt",
    "..\\outside-private.txt",
    outside,
    "outside-link/sentinel.txt",
  ]) {
    await expect(
      desktop.page.evaluate(
        async ({ id, relPath }) => window.epocanvas.projects.readFile(id, relPath),
        { id: project.id, relPath },
      ),
    ).rejects.toThrow();
    await expect(
      desktop.page.evaluate(
        async ({ id, relPath }) =>
          window.epocanvas.projects.writeFile(
            id,
            relPath,
            "FORBIDDEN_WRITE",
            "not-a-real-revision",
          ),
        { id: project.id, relPath },
      ),
    ).rejects.toThrow();
  }
  expect(fs.readFileSync(outside, "utf8")).toBe("OUTSIDE_SENTINEL_DO_NOT_READ_OR_WRITE");
  expect(fs.readFileSync(path.join(outsideDir, "sentinel.txt"), "utf8")).toBe("JUNCTION_SENTINEL");
});

test("G4: native rejection executes nothing; native approval runs real project build exactly once", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  await desktop.start();
  const { project } = await desktop.page.evaluate(
    async (rootPath) => window.epocanvas.projects.open({ rootPath }),
    desktop.projectDir,
  );
  await desktop.setNativeBuildDecision(1);
  await expect(
    desktop.page.evaluate(
      async (id) => window.epocanvas.projects.startBuild(id, "npm run build"),
      project.id,
    ),
  ).rejects.toThrow(/cancel|authoriz|denied/i);
  expect(fs.existsSync(path.join(desktop.projectDir, "build-count.txt"))).toBe(false);
  await desktop.setNativeBuildDecision(0);
  await desktop.page.evaluate(() => {
    const events: unknown[] = [];
    (window as unknown as { buildEvents: unknown[] }).buildEvents = events;
    window.epocanvas.projects.onBuildEvent((event) => events.push(event));
  });
  const { buildId } = await desktop.page.evaluate(
    async (id) => window.epocanvas.projects.startBuild(id, "npm run build"),
    project.id,
  );
  await expect
    .poll(() =>
      desktop.page.evaluate(
        (id) =>
          (
            window as unknown as {
              buildEvents: Array<{ buildId: string; type: string; exitCode?: number }>;
            }
          ).buildEvents.find((event) => event.buildId === id && event.type === "completed")
            ?.exitCode,
        buildId,
      ),
    )
    .toBe(0);
  const events = await desktop.page.evaluate(
    () =>
      (window as unknown as { buildEvents: Array<{ type: string; text?: string }> }).buildEvents,
  );
  expect(events[0]?.type).toBe("started");
  expect(events.filter((event) => event.type === "completed")).toHaveLength(1);
  expect(
    events
      .filter((event) => event.type === "stdout")
      .map((event) => event.text)
      .join(""),
  ).toContain("REAL_FIXTURE_BUILD_OK");
  expect(fs.readFileSync(path.join(desktop.projectDir, "build-count.txt"), "utf8")).toBe("build\n");
});

test("R1: cancellation before Main's deferred start never sends a command and is idempotent", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  await desktop.start();
  const { project } = await desktop.page.evaluate(
    (rootPath) => window.epocanvas.projects.open({ rootPath }),
    desktop.projectDir,
  );
  await desktop.setNativeBuildDecision(0);
  await desktop.page.evaluate(() => {
    const events: Array<{ buildId: string; type: string }> = [];
    (window as unknown as { immediateCancelEvents: typeof events }).immediateCancelEvents = events;
    window.epocanvas.projects.onBuildEvent((event) => events.push(event));
  });
  await desktop.app.evaluate(() => {
    const state = globalThis as unknown as {
      deferredStarts: Array<() => void>;
      restoreImmediate: () => void;
    };
    const original = globalThis.setImmediate;
    state.deferredStarts = [];
    state.restoreImmediate = () => {
      globalThis.setImmediate = original;
    };
    globalThis.setImmediate = ((callback: (...args: unknown[]) => void, ...args: unknown[]) => {
      if (callback.name === "start") {
        state.deferredStarts.push(() => callback(...args));
        return original(() => undefined);
      }
      return original(callback, ...args);
    }) as typeof setImmediate;
  });
  try {
    const { buildId } = await desktop.page.evaluate(
      (id) =>
        window.epocanvas.projects.startBuild(
          id,
          "node -e \"require('fs').writeFileSync('MUST_NOT_START.txt','forbidden')\"",
        ),
      project.id,
    );
    expect(
      await desktop.app.evaluate(
        () => (globalThis as unknown as { deferredStarts: unknown[] }).deferredStarts.length,
      ),
    ).toBe(1);
    const cancelled = await desktop.page.evaluate(
      async (id) =>
        Promise.all([
          window.epocanvas.projects.cancelBuild(id),
          window.epocanvas.projects.cancelBuild(id),
        ]),
      buildId,
    );
    expect(cancelled).toEqual([{ ok: true }, { ok: true }]);
    await desktop.app.evaluate(async () => {
      const state = globalThis as unknown as {
        deferredStarts: Array<() => void>;
        restoreImmediate: () => void;
      };
      state.restoreImmediate();
      for (const start of state.deferredStarts.splice(0)) start();
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
    const events = await desktop.page.evaluate(
      () =>
        (
          window as unknown as {
            immediateCancelEvents: Array<{ buildId: string; type: string }>;
          }
        ).immediateCancelEvents,
    );
    expect(events.filter((event) => event.buildId === buildId).map((event) => event.type)).toEqual([
      "cancelled",
    ]);
    expect(fs.existsSync(path.join(desktop.projectDir, "MUST_NOT_START.txt"))).toBe(false);
  } finally {
    await desktop.app.evaluate(() =>
      (globalThis as unknown as { restoreImmediate: () => void }).restoreImmediate(),
    );
  }
});

test("G4: a real nonzero project command persists failed instead of completed", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  await desktop.start();
  const { project } = await desktop.page.evaluate(
    async (rootPath) => window.epocanvas.projects.open({ rootPath }),
    desktop.projectDir,
  );
  await desktop.setNativeBuildDecision(0);
  await desktop.page.evaluate(() => {
    (window as unknown as { failedBuildEvents: unknown[] }).failedBuildEvents = [];
    window.epocanvas.projects.onBuildEvent((event) =>
      (window as unknown as { failedBuildEvents: unknown[] }).failedBuildEvents.push(event),
    );
  });
  const { buildId } = await desktop.page.evaluate(
    async (id) => window.epocanvas.projects.startBuild(id, 'node -e "process.exit(9)"'),
    project.id,
  );
  await expect
    .poll(() =>
      desktop.page.evaluate(
        (id) =>
          (
            window as unknown as {
              failedBuildEvents: Array<{ buildId: string; type: string; exitCode?: number }>;
            }
          ).failedBuildEvents.find((event) => event.buildId === id && event.type === "failed")
            ?.exitCode,
        buildId,
      ),
    )
    .toBe(9);
  const events = await desktop.page.evaluate(
    () =>
      (window as unknown as { failedBuildEvents: Array<{ buildId: string; type: string }> })
        .failedBuildEvents,
  );
  expect(events.filter((event) => event.buildId === buildId && event.type === "completed")).toEqual(
    [],
  );
});

test("G4/G7: queued reads and cancelled commands do not interrupt a valid build longer than the read watchdog", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  fs.writeFileSync(
    path.join(desktop.projectDir, "long-build.mjs"),
    "import fs from 'node:fs';fs.writeFileSync('long-running.txt',String(process.pid));setTimeout(()=>{fs.writeFileSync('long-completed.txt','completed');console.log('LONG_BUILD_COMPLETED');},45000);",
  );
  await desktop.start();
  const { project } = await desktop.page.evaluate(
    (rootPath) => window.epocanvas.projects.open({ rootPath }),
    desktop.projectDir,
  );
  await desktop.setNativeBuildDecision(0);
  await desktop.page.evaluate(() => {
    const events: Array<{ buildId: string; type: string }> = [];
    (window as unknown as { queuedBuildEvents: typeof events }).queuedBuildEvents = events;
    window.epocanvas.projects.onBuildEvent((event) => events.push(event));
  });
  const { buildId } = await desktop.page.evaluate(
    (id) => window.epocanvas.projects.startBuild(id, "node long-build.mjs"),
    project.id,
  );
  await expect
    .poll(() => fs.existsSync(path.join(desktop.projectDir, "long-running.txt")))
    .toBe(true);
  const read = desktop.page
    .evaluate((id) => window.epocanvas.projects.readFile(id, "keep.txt"), project.id)
    .then(
      (snapshot) => ({ snapshot, error: null }),
      (error: unknown) => ({ snapshot: null, error: String(error) }),
    );
  const cancelledId = await desktop.page.evaluate(async (id) => {
    const { buildId } = await window.epocanvas.projects.startBuild(
      id,
      "node -e \"require('fs').writeFileSync('MUST_NOT_QUEUE_WRITE.txt','forbidden')\"",
    );
    await window.epocanvas.projects.cancelBuild(buildId);
    return buildId;
  }, project.id);
  await expect
    .poll(() =>
      desktop.page.evaluate(
        (id) =>
          (
            window as unknown as { queuedBuildEvents: Array<{ buildId: string; type: string }> }
          ).queuedBuildEvents.filter((event) => event.buildId === id && event.type === "cancelled")
            .length,
        cancelledId,
      ),
    )
    .toBe(1);
  expect(fs.existsSync(path.join(desktop.projectDir, "long-completed.txt"))).toBe(false);
  await expect
    .poll(
      () =>
        desktop.page.evaluate(
          (id) =>
            (
              window as unknown as { queuedBuildEvents: Array<{ buildId: string; type: string }> }
            ).queuedBuildEvents.some((event) => event.buildId === id && event.type === "completed"),
          buildId,
        ),
      { timeout: 65_000 },
    )
    .toBe(true);
  expect(await read).toEqual({
    snapshot: {
      content: "existing project: preserve exactly\n",
      revision: createHash("sha256").update("existing project: preserve exactly\n").digest("hex"),
    },
    error: null,
  });
  expect(fs.readFileSync(path.join(desktop.projectDir, "long-completed.txt"), "utf8")).toBe(
    "completed",
  );
  expect(fs.existsSync(path.join(desktop.projectDir, "MUST_NOT_QUEUE_WRITE.txt"))).toBe(false);
});

for (const origin of ["executor", "watchdog"] as const) {
  test(`G4/G7: ${origin} timeout reaches Projects as failed with Timed out UI`, async ({
    desktop,
  }) => {
    await seedProject(desktop.projectDir);
    fs.writeFileSync(
      path.join(desktop.projectDir, "timeout.mjs"),
      "import fs from 'node:fs';fs.writeFileSync('timeout-running.txt',String(process.pid));setTimeout(()=>fs.writeFileSync('MUST_NOT_TIMEOUT_WRITE.txt','forbidden'),15000);setInterval(()=>{},1000);",
    );
    await desktop.start();
    await desktop.page.evaluate(
      (rootPath) => window.epocanvas.projects.open({ rootPath }),
      desktop.projectDir,
    );
    await desktop.restart();
    await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
    await desktop.page.getByRole("button", { name: "keep.txt", exact: true }).click();
    await desktop.setNativeBuildDecision(0);
    await desktop.app.evaluate((_electron, source) => {
      if (source === "watchdog") {
        const original = globalThis.setTimeout;
        // Accelerate only Main's 100s watchdog; real host execution/cleanup still run.
        globalThis.setTimeout = ((
          callback: (...args: unknown[]) => void,
          milliseconds?: number,
          ...args: unknown[]
        ) =>
          original(
            callback,
            milliseconds && milliseconds >= 99_000 && milliseconds <= 100_000 ? 3000 : milliseconds,
            ...args,
          )) as typeof setTimeout;
        return;
      }
      const child = (
        process as unknown as {
          _getActiveHandles(): Array<{
            spawnargs?: string[];
            send(message: Record<string, unknown>, ...args: unknown[]): boolean;
          }>;
        }
      )
        ._getActiveHandles()
        .find((handle) => handle.spawnargs?.some((arg) => arg.includes("executor-host.cjs")));
      if (!child) throw new Error("Missing actual executor process");
      const send = child.send.bind(child);
      // Reduce the real host's command budget, without injecting a terminal result.
      child.send = (message, ...args) =>
        send(
          message.type === "project" && message.operation === "run_command"
            ? { ...message, timeoutMs: 3000 }
            : message,
          ...args,
        );
    }, origin);
    await desktop.page.evaluate(() => {
      const events: Array<{ type: string; timedOut?: boolean }> = [];
      (window as unknown as { timeoutBuildEvents: typeof events }).timeoutBuildEvents = events;
      window.epocanvas.projects.onBuildEvent((event) => events.push(event));
    });
    await desktop.page
      .getByRole("textbox", { name: "Build command", exact: true })
      .fill("node timeout.mjs");
    await desktop.page.getByRole("button", { name: "Run Build", exact: true }).click();
    await desktop.page
      .getByRole("button", { name: "Authorize and run build", exact: true })
      .click();
    await expect(desktop.page.getByText("Timed out", { exact: true })).toBeVisible();
    const events = await desktop.page.evaluate(
      () =>
        (window as unknown as { timeoutBuildEvents: Array<{ type: string; timedOut?: boolean }> })
          .timeoutBuildEvents,
    );
    expect(events.filter((event) => event.type === "failed")).toEqual([
      expect.objectContaining({ type: "failed", timedOut: true }),
    ]);
    expect(
      events.some((event) => ["cancelled", "completed", "interrupted"].includes(event.type)),
    ).toBe(false);
    const pid = Number(
      fs.readFileSync(path.join(desktop.projectDir, "timeout-running.txt"), "utf8"),
    );
    expect(() => process.kill(pid, 0)).toThrow();
    expect(fs.existsSync(path.join(desktop.projectDir, "MUST_NOT_TIMEOUT_WRITE.txt"))).toBe(false);
  });
}

test("G4/G7: cancel build terminates the real child process before delayed side effects", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  fs.writeFileSync(
    path.join(desktop.projectDir, "wait.mjs"),
    `import fs from 'node:fs';
fs.writeFileSync('running.txt', String(process.pid));
setTimeout(() => fs.writeFileSync('MUST_NOT_EXIST.txt', 'late side effect'), 15000);
setInterval(() => {}, 1000);
`,
  );
  await desktop.start();
  const { project } = await desktop.page.evaluate(
    async (rootPath) => window.epocanvas.projects.open({ rootPath }),
    desktop.projectDir,
  );
  await desktop.setNativeBuildDecision(0);
  await desktop.page.evaluate(() => {
    (window as unknown as { buildEvents: unknown[] }).buildEvents = [];
    window.epocanvas.projects.onBuildEvent((event) =>
      (window as unknown as { buildEvents: unknown[] }).buildEvents.push(event),
    );
  });
  const { buildId } = await desktop.page.evaluate(
    async (id) => window.epocanvas.projects.startBuild(id, "node wait.mjs"),
    project.id,
  );
  await expect.poll(() => fs.existsSync(path.join(desktop.projectDir, "running.txt"))).toBe(true);
  const pid = Number(fs.readFileSync(path.join(desktop.projectDir, "running.txt"), "utf8"));
  await desktop.page.evaluate((id) => window.epocanvas.projects.cancelBuild(id), buildId);
  expect(() => process.kill(pid, 0)).toThrow();
  await expect
    .poll(() =>
      desktop.page.evaluate(
        (id) =>
          (
            window as unknown as { buildEvents: Array<{ buildId: string; type: string }> }
          ).buildEvents.some((event) => event.buildId === id && event.type === "cancelled"),
        buildId,
      ),
    )
    .toBe(true);
  await expect
    .poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    })
    .toBe(false);
  expect(fs.existsSync(path.join(desktop.projectDir, "MUST_NOT_EXIST.txt"))).toBe(false);
});

test("G4/G7: an immediate and repeated build cancellation is never dropped", async ({
  desktop,
}) => {
  await seedProject(desktop.projectDir);
  fs.writeFileSync(
    path.join(desktop.projectDir, "immediate.mjs"),
    `import fs from 'node:fs';
fs.writeFileSync('immediate-pid.txt', String(process.pid));
setTimeout(() => fs.writeFileSync('LATE_SIDE_EFFECT.txt', 'must not execute'), 15000);
setInterval(() => {}, 1000);
`,
  );
  await desktop.start();
  const { project } = await desktop.page.evaluate(
    async (rootPath) => window.epocanvas.projects.open({ rootPath }),
    desktop.projectDir,
  );
  await desktop.setNativeBuildDecision(0);
  const buildId = await desktop.page.evaluate(async (id) => {
    const events: Array<{ buildId: string; type: string }> = [];
    (window as unknown as { immediateBuildEvents: typeof events }).immediateBuildEvents = events;
    window.epocanvas.projects.onBuildEvent((event) => events.push(event));
    const { buildId } = await window.epocanvas.projects.startBuild(id, "node immediate.mjs");
    await window.epocanvas.projects.cancelBuild(buildId);
    await window.epocanvas.projects.cancelBuild(buildId);
    return buildId;
  }, project.id);
  await expect
    .poll(() =>
      desktop.page.evaluate(
        (id) =>
          (
            window as unknown as { immediateBuildEvents: Array<{ buildId: string; type: string }> }
          ).immediateBuildEvents.filter(
            (event) => event.buildId === id && event.type === "cancelled",
          ).length,
        buildId,
      ),
    )
    .toBe(1);
  const pidFile = path.join(desktop.projectDir, "immediate-pid.txt");
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
  }
  expect(fs.existsSync(path.join(desktop.projectDir, "LATE_SIDE_EFFECT.txt"))).toBe(false);
});
