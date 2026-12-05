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
  await desktop.page.evaluate(
    async ({ id, revision }) =>
      window.epocanvas.projects.writeFile(id, "keep.txt", "explicit fresh edit\n", revision),
    { id: project.id, revision: refreshed.revision },
  );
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

test("G4/G7: an immediate and repeated build cancellation is never dropped", async ({ desktop }) => {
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
    .poll(() => desktop.page.evaluate((id) =>
      (window as unknown as { immediateBuildEvents: Array<{ buildId: string; type: string }> })
        .immediateBuildEvents.filter((event) => event.buildId === id && event.type === "cancelled").length,
      buildId,
    ))
    .toBe(1);
  const pidFile = path.join(desktop.projectDir, "immediate-pid.txt");
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await expect.poll(() => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    }).toBe(false);
  }
  expect(fs.existsSync(path.join(desktop.projectDir, "LATE_SIDE_EFFECT.txt"))).toBe(false);
});
