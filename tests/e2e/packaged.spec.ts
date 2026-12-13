import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestInfo } from "@playwright/test";
import { test, expect, installedArtifact, testKey, type DesktopSession } from "./fixtures/desktop";
import {
  cleanupMarkedProcess,
  clickNativeExecutionButton,
  inspectAncestry,
  nativeButtonEvidence,
  watchProcess,
  type MarkedProcess,
} from "./fixtures/packaged";

test.skip(!installedArtifact, "Packaged-only GUI acceptance requires EPOCANVAS_ACCEPTANCE_EXE");
test.skip(process.platform !== "win32", "Requires Windows native dialogs, DPAPI and Job Objects");

async function attachJson(info: TestInfo, name: string, value: unknown): Promise<void> {
  await info.attach(name, {
    body: JSON.stringify(value, null, 2),
    contentType: "application/json",
  });
}

async function packagedRuntime(desktop: DesktopSession, info: TestInfo) {
  const runtime = await desktop.app.evaluate(({ app, BrowserWindow }) => ({
    packaged: app.isPackaged,
    mainPid: process.pid,
    executable: process.execPath,
    resources: process.resourcesPath,
    appPath: app.getAppPath(),
    userData: app.getPath("userData"),
    argv: process.argv,
    forbiddenEnvironmentNames: Object.keys(process.env).filter((name) =>
      /KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|^VITE_|^NODE_OPTIONS$|^NODE_PATH$|^ELECTRON_RUN_AS_NODE$|^ELECTRON_NO_SANDBOX$|^EPOCANVAS_TEST_/i.test(
        name,
      ),
    ),
    preferences: (
      BrowserWindow.getAllWindows()[0]!.webContents as unknown as {
        getLastWebPreferences(): Record<string, unknown>;
      }
    ).getLastWebPreferences(),
  }));
  await attachJson(info, "packaged-runtime-read-only", runtime);
  expect(runtime.packaged).toBe(true);
  expect(path.resolve(runtime.executable)).toBe(
    path.resolve(process.env.EPOCANVAS_ACCEPTANCE_EXE!),
  );
  expect(path.resolve(runtime.appPath)).toBe(path.join(runtime.resources, "app.asar"));
  expect(path.resolve(runtime.resources)).toBe(
    path.join(path.dirname(runtime.executable), "resources"),
  );
  expect(path.resolve(runtime.userData)).toBe(desktop.userData);
  expect(runtime.forbiddenEnvironmentNames).toEqual([]);
  expect(runtime.preferences).toMatchObject({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
  });
  expect(
    runtime.argv.some((argument) => /^--(?:no-sandbox|disable-web-security)(?:=|$)/.test(argument)),
  ).toBe(false);
  const renderer = await desktop.page.evaluate(() => ({
    process: typeof (window as unknown as { process?: unknown }).process,
    require: typeof (window as unknown as { require?: unknown }).require,
    bridge: typeof window.epocanvas,
    protocol: location.protocol,
  }));
  expect(renderer).toEqual({
    process: "undefined",
    require: "undefined",
    bridge: "object",
    protocol: "file:",
  });
  const localInfo = await desktop.page.evaluate(() => window.epocanvas.getInfo());
  expect(localInfo.platform).toBe("win32");
  expect(path.resolve(localInfo.dbPath)).toBe(path.join(desktop.userData, "epocanvas.sqlite"));
  expect(path.resolve(localInfo.storageLocation)).toBe(desktop.userData);
  await attachJson(info, "packaged-local-info", { renderer, localInfo });
  return runtime;
}

function sqliteEvidence(dbPath: string) {
  expect(fs.readFileSync(dbPath).subarray(0, 16).toString("binary")).toBe("SQLite format 3\0");
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const integrity = database.prepare("PRAGMA integrity_check").all();
    expect(integrity).toEqual([expect.objectContaining({ integrity_check: "ok" })]);
    const foreignKeys = database.prepare("PRAGMA foreign_key_check").all();
    expect(foreignKeys).toEqual([]);
    const tables = database
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all();
    expect(tables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "desktop_projects" }),
        expect.objectContaining({ name: "conversations" }),
        expect.objectContaining({ name: "messages" }),
        expect.objectContaining({ name: "runs" }),
        expect.objectContaining({ name: "run_events" }),
      ]),
    );
    const migrations = database.prepare("SELECT name FROM _local_migrations ORDER BY name").all();
    expect(migrations.length).toBeGreaterThan(0);
    return { dbPath, readOnly: true, integrity, foreignKeys, tables, migrations };
  } finally {
    database.close();
  }
}

async function createProject(desktop: DesktopSession, name: string, rootPath: string) {
  const { page } = desktop;
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "New Project", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Local Project", exact: true });
  await dialog.getByLabel("Project name", { exact: true }).fill(name);
  await dialog.getByLabel("Local directory path", { exact: true }).fill(rootPath);
  await dialog.getByRole("button", { name: "Create Project", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

async function openProject(desktop: DesktopSession, name: string, rootPath: string) {
  const { page } = desktop;
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "Open Existing Project", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Open Existing Project", exact: true });
  await dialog.getByLabel("Project name (optional)", { exact: true }).fill(name);
  await dialog.getByLabel("Local directory path", { exact: true }).fill(rootPath);
  await dialog.getByRole("button", { name: "Open Project", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

async function authorizeBuild(
  desktop: DesktopSession,
  info: TestInfo,
  rootPath: string,
  command: string,
) {
  const { page } = desktop;
  await page.getByLabel("Build command", { exact: true }).fill(command);
  await page.getByRole("button", { name: "Run Build", exact: true }).click();
  const confirmation = page.getByRole("dialog", {
    name: "Authorize local build execution",
    exact: true,
  });
  await expect(confirmation).toContainText(rootPath);
  await expect(confirmation).toContainText(command);
  const pid = await desktop.app.evaluate(() => process.pid);
  // Start the external state poll before clicking the renderer confirmation.
  const native = clickNativeExecutionButton(pid, rootPath, command);
  const [clicked, observed] = await Promise.allSettled([
    confirmation.getByRole("button", { name: "Authorize and run build", exact: true }).click(),
    native,
  ]);
  if (observed.status === "rejected") throw observed.reason;
  await attachJson(info, "native-execution-authorization", observed.value);
  if (clicked.status === "rejected") throw clicked.reason;
  expect(nativeButtonEvidence(observed.value)).toMatchObject({
    pid,
    title: "Authorize project execution",
    button: "Run with my account permissions",
    projectRoot: rootPath,
    command,
    action: expect.stringMatching(/^(?:InvokePattern\.Invoke|BM_CLICK)$/),
  });
  await expect(confirmation).not.toBeVisible();
}

test("CLOSE-R2-D/G1/G2: packaged sandbox, local Chat/SQLite and Settings DPAPI across restarts", async ({
  desktop,
}, info) => {
  test.setTimeout(180_000);
  await desktop.start();
  await packagedRuntime(desktop, info);
  const { page } = desktop;
  expect((await page.evaluate(() => window.epocanvas.settings.get())).providers).toEqual([]);
  const { models } = await page.evaluate(() => window.epocanvas.chat.models());
  expect(models.length).toBeGreaterThan(0);
  expect(models.every((model) => !model.configured)).toBe(true);
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await page.getByLabel("Select model", { exact: true }).selectOption("gpt-6-luna");
  await expect(page.getByText("Configure API Key", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "New Chat", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.epocanvas.chat.listConversations())).conversations.length,
    )
    .toBe(1);
  const { conversations } = await page.evaluate(() => window.epocanvas.chat.listConversations());
  expect(conversations).toHaveLength(1);
  const conversation = conversations[0]!;
  await page
    .getByLabel("Chat message", { exact: true })
    .fill("Local missing-key acceptance; no provider request authorized");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  // The isolated vault and catalog were checked empty before this negative IPC call.
  await expect(
    page.evaluate(
      (id) =>
        window.epocanvas.chat.sendMessage({
          conversationId: id,
          prompt: "Reject locally before constructing a provider request",
        }),
      conversation.id,
    ),
  ).rejects.toThrow(/No API key configured for openai/i);
  expect(
    (await page.evaluate((id) => window.epocanvas.chat.getConversation(id), conversation.id))
      .messages,
  ).toEqual([]);
  await desktop.capture("packaged-chat-no-key");
  await desktop.restart();
  await packagedRuntime(desktop, info);
  const restored = await desktop.page.evaluate(
    (id) => window.epocanvas.chat.getConversation(id),
    conversation.id,
  );
  expect(restored.conversation.id).toBe(conversation.id);
  expect(restored.messages).toEqual([]);
  await verifySystemVault(desktop, info);
  const localInfo = await desktop.page.evaluate(() => window.epocanvas.getInfo());
  await desktop.stop();
  await attachJson(info, "packaged-sqlite-integrity", {
    ...sqliteEvidence(localInfo.dbPath),
    conversationId: conversation.id,
  });
});

async function verifySystemVault(desktop: DesktopSession, info: TestInfo): Promise<void> {
  await desktop.configureKey();
  const vaultPath = path.join(desktop.userData, "vault.json");
  const initial = fs.readFileSync(vaultPath, "utf8");
  const entry = (JSON.parse(initial) as Record<string, { mode: string; payload: string }>).openai!;
  expect(entry.mode).toBe("electron_safe_storage");
  expect(entry.payload.length).toBeGreaterThan(0);
  expect(initial).not.toContain(testKey);
  await desktop.page.getByLabel("Default Model", { exact: true }).selectOption("gpt-6-luna");
  await desktop.page.getByRole("button", { name: "Save Preferences", exact: true }).click();
  await expect(
    desktop.page.getByText("Default model and supported parameters saved locally.", {
      exact: true,
    }),
  ).toBeVisible();
  await desktop.restart();
  const settings = await desktop.page.evaluate(() => window.epocanvas.settings.get());
  expect((await desktop.page.evaluate(() => window.epocanvas.getInfo())).vaultMode).toBe(
    "electron_safe_storage",
  );
  expect(settings.vaultStatus.persistentAvailable).toBe(true);
  expect(settings.modelPreferences.defaultModelId).toBe("gpt-6-luna");
  expect(settings.providers).toEqual([
    expect.objectContaining({
      providerId: "openai",
      keyHint: "sk-o...9876",
      mode: "electron_safe_storage",
      storage: "persistent",
      available: true,
    }),
  ]);
  expect(JSON.stringify(settings)).not.toContain(testKey);
  // Settings hints do not decrypt credentials. Read-only safeStorage proves this
  // test ciphertext can be recovered in the new process without a provider call.
  const recoveredInitial = await desktop.app.evaluate(
    async ({ safeStorage }, input) => {
      const decrypted = await safeStorage.decryptStringAsync(Buffer.from(input.payload, "base64"));
      return {
        matchesTestFixture: decrypted.result === input.expected,
        shouldReEncrypt: decrypted.shouldReEncrypt,
      };
    },
    { payload: entry.payload, expected: testKey },
  );
  expect(recoveredInitial.matchesTestFixture).toBe(true);
  const rotated = "sk-packaged-fixture-only-not-a-real-key-2468";
  await desktop.configureKey(rotated);
  const replaced = fs.readFileSync(vaultPath, "utf8");
  expect(replaced).not.toBe(initial);
  expect(replaced).not.toContain(testKey);
  expect(replaced).not.toContain(rotated);
  await desktop.restart();
  const rotatedEntry = (JSON.parse(replaced) as Record<string, { payload: string }>).openai!;
  const recoveredRotated = await desktop.app.evaluate(
    async ({ safeStorage }, input) => {
      const decrypted = await safeStorage.decryptStringAsync(Buffer.from(input.payload, "base64"));
      return {
        matchesTestFixture: decrypted.result === input.expected,
        shouldReEncrypt: decrypted.shouldReEncrypt,
      };
    },
    { payload: rotatedEntry.payload, expected: rotated },
  );
  expect(recoveredRotated.matchesTestFixture).toBe(true);
  await desktop.page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(desktop.page.getByText("KEY_SAVED · sk-p...2468", { exact: true })).toBeVisible();
  await desktop.capture("packaged-dpapi-after-restart");
  await desktop.page.getByRole("button", { name: "Delete OpenAI key", exact: true }).click();
  await desktop.page.getByRole("button", { name: "Delete key", exact: true }).click();
  await expect(
    desktop.page.getByRole("button", { name: "Delete OpenAI key", exact: true }),
  ).toHaveCount(0);
  await desktop.restart();
  expect((await desktop.page.evaluate(() => window.epocanvas.settings.get())).providers).toEqual(
    [],
  );
  expect(
    (await desktop.page.evaluate(() => window.epocanvas.chat.models())).models.every(
      (model) => !model.configured,
    ),
  ).toBe(true);
  expect(desktop.logs.join("\n")).not.toContain(testKey);
  expect(desktop.logs.join("\n")).not.toContain(rotated);
  await attachJson(info, "packaged-system-vault", {
    platform: "win32",
    vaultMode: settings.vaultMode,
    vaultStatus: settings.vaultStatus,
    restoredProvider: settings.providers[0],
    initialCiphertextSha256: createHash("sha256").update(initial).digest("hex"),
    rotatedCiphertextSha256: createHash("sha256").update(replaced).digest("hex"),
    readOnlyDecryptionAfterRestart: { initial: recoveredInitial, rotated: recoveredRotated },
    restartAndRotationChecked: true,
    deletedAfterRestart: true,
    providerRequestsAuthorized: false,
  });
}

test("CLOSE-R2-D/G4/G8: GUI create/open/edit revisions and native-authorized build; Work selects project and rejects missing key", async ({
  desktop,
}, info) => {
  test.setTimeout(150_000);
  const existingRoot = path.join(desktop.root, `existing-project-${randomUUID()}`);
  fs.mkdirSync(existingRoot);
  const packageContents = '{"name":"packaged-existing-fixture","private":true}\n';
  fs.writeFileSync(path.join(existingRoot, "package.json"), packageContents);
  fs.writeFileSync(path.join(existingRoot, "keep.txt"), "existing contents preserved\n");
  fs.writeFileSync(
    path.join(existingRoot, "build.mjs"),
    `import assert from 'node:assert/strict';
import fs from 'node:fs';
assert.equal(fs.readFileSync('keep.txt', 'utf8'), 'explicitly merged GUI contents\\n');
fs.appendFileSync('build-count.txt', 'build\\n');
console.log('PACKAGED_REAL_BUILD_OK');
`,
  );
  await desktop.start();
  await packagedRuntime(desktop, info);
  await createProject(desktop, "Packaged Created Project", desktop.projectDir);
  const { page } = desktop;
  await page.getByRole("button", { name: "src/index.mjs", exact: true }).click();
  const createdEdit = 'console.log("PACKAGED_GUI_EDIT");\n';
  await page.getByRole("textbox", { name: "Edit src/index.mjs", exact: true }).fill(createdEdit);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved src/index.mjs", { exact: true })).toBeVisible();
  expect(fs.readFileSync(path.join(desktop.projectDir, "src/index.mjs"), "utf8")).toBe(createdEdit);
  await authorizeBuild(desktop, info, desktop.projectDir, "npm run build");
  await expect(page.getByText("Exit 0", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Build stdout", { exact: true })).toContainText("Build check OK");
  await desktop.capture("packaged-created-project-build");

  await openProject(desktop, "Packaged Existing Project", existingRoot);
  expect(fs.readFileSync(path.join(existingRoot, "package.json"), "utf8")).toBe(packageContents);
  expect(fs.existsSync(path.join(existingRoot, "src"))).toBe(false);
  await expect(
    page.getByText("Existing project opened. No template files written.", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "keep.txt", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Edit keep.txt", exact: true });
  await expect
    .poll(() => editor.locator(".cm-line").allTextContents())
    .toEqual("existing contents preserved\n".split("\n"));
  await editor.fill("stale GUI draft must not overwrite disk\n");
  fs.writeFileSync(path.join(existingRoot, "keep.txt"), "external concurrent fixture edit\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const conflict = page.getByRole("dialog", { name: "File changed on disk", exact: true });
  await expect(conflict).toContainText("external concurrent fixture edit");
  expect(fs.readFileSync(path.join(existingRoot, "keep.txt"), "utf8")).toBe(
    "external concurrent fixture edit\n",
  );
  await expect
    .poll(() => editor.locator(".cm-line").allTextContents())
    .toEqual("stale GUI draft must not overwrite disk\n".split("\n"));
  await desktop.capture("packaged-revision-conflict");
  await conflict.getByRole("button", { name: "Use disk as merge baseline", exact: true }).click();
  const merged = "explicitly merged GUI contents\n";
  await editor.fill(merged);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved keep.txt", { exact: true })).toBeVisible();
  expect(fs.readFileSync(path.join(existingRoot, "keep.txt"), "utf8")).toBe(merged);
  await authorizeBuild(desktop, info, existingRoot, "node build.mjs");
  await expect(page.getByText("Exit 0", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Build stdout", { exact: true })).toContainText(
    "PACKAGED_REAL_BUILD_OK",
  );
  expect(fs.readFileSync(path.join(existingRoot, "build-count.txt"), "utf8")).toBe("build\n");
  await desktop.capture("packaged-existing-project-build");
  await page.getByRole("button", { name: "Run Agent in Project", exact: true }).click();
  const projects = (await page.evaluate(() => window.epocanvas.projects.list())).projects;
  expect(projects).toHaveLength(2);
  const project = projects.find((item) => path.resolve(item.root_path) === existingRoot)!;
  expect(project).toBeTruthy();
  await expect(page.getByLabel("Target project", { exact: true })).toHaveValue(project.id);
  await page.getByLabel("Agent model", { exact: true }).selectOption("gpt-6-luna");
  await expect(page.getByLabel("Execution mode", { exact: true })).toHaveValue("controlled");
  await page
    .getByLabel("Agent task prompt", { exact: true })
    .fill("Local missing-key rejection; no model run authorized");
  await expect(page.getByRole("button", { name: "Start Agent Run", exact: true })).toBeDisabled();
  expect((await page.evaluate(() => window.epocanvas.settings.get())).providers).toEqual([]);
  expect(
    (await page.evaluate(() => window.epocanvas.chat.models())).models.every(
      (model) => !model.configured,
    ),
  ).toBe(true);
  await expect(
    page.evaluate(
      (projectId) =>
        window.epocanvas.work.startRun({
          projectId,
          providerId: "openai",
          modelId: "gpt-6-luna",
          prompt: "Reject locally without a provider key",
          executionMode: "controlled",
          requireApprovalForWrites: true,
        }),
      project.id,
    ),
  ).rejects.toThrow(/No API key configured for openai/i);
  expect((await page.evaluate(() => window.epocanvas.work.listRuns())).runs).toEqual([]);
  await desktop.capture("packaged-work-local-no-key");
  await desktop.restart();
  const restored = (await desktop.page.evaluate(() => window.epocanvas.projects.list())).projects;
  expect(restored.map((item) => item.id).sort()).toEqual(projects.map((item) => item.id).sort());
  await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
  await desktop.page.getByRole("button").filter({ hasText: "Packaged Existing Project" }).click();
  await desktop.page.getByRole("button", { name: "keep.txt", exact: true }).click();
  await expect
    .poll(() =>
      desktop.page
        .getByRole("textbox", { name: "Edit keep.txt", exact: true })
        .locator(".cm-line")
        .allTextContents(),
    )
    .toEqual(merged.split("\n"));
  const localInfo = await desktop.page.evaluate(() => window.epocanvas.getInfo());
  await desktop.stop();
  await attachJson(info, "packaged-project-persistence", {
    ...sqliteEvidence(localInfo.dbPath),
    projects: restored,
    mergedRevision: createHash("sha256").update(merged).digest("hex"),
    buildCount: fs.readFileSync(path.join(existingRoot, "build-count.txt"), "utf8"),
    workCoverage:
      "Local selection and missing-key rejection only; full provider approval remains BLOCKED",
  });
});

test("CLOSE-R2-D/G7: GUI cancellation kills marked detached descendants; running helper comes from app.asar.unpacked", async ({
  desktop,
}, info) => {
  test.setTimeout(120_000);
  const marker = `epocanvas-packaged-${randomUUID()}`;
  const projectRoot = path.join(desktop.root, marker);
  fs.mkdirSync(projectRoot);
  fs.writeFileSync(
    path.join(projectRoot, "package.json"),
    '{"name":"packaged-cancel-fixture","private":true}',
  );
  const identityScript = `import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const scriptPath = fileURLToPath(import.meta.url);
const root = path.dirname(scriptPath);
const marker = process.argv[2];
assert.equal(marker, ${JSON.stringify(marker)});
const identity = {pid: process.pid, ppid: process.ppid, marker, scriptPath, executablePath: process.execPath};
function record(name) { const target = path.join(root, name); fs.writeFileSync(target + '.tmp', JSON.stringify(identity)); fs.renameSync(target + '.tmp', target); }
`;
  fs.writeFileSync(
    path.join(projectRoot, "detached.mjs"),
    `${identityScript}
record('detached.json');
setInterval(() => {}, 1000);
`,
  );
  fs.writeFileSync(
    path.join(projectRoot, "parent.mjs"),
    `${identityScript}
import { spawn } from 'node:child_process';
record('parent.json');
const child = spawn(process.execPath, [path.join(root, 'detached.mjs'), marker], {cwd: root, detached: true, stdio: 'ignore'});
child.on('error', error => fs.writeFileSync(path.join(root, 'spawn-error.txt'), String(error)));
child.unref();
setInterval(() => {}, 1000);
`,
  );
  const identities = new Map<number, MarkedProcess>();
  const observers: Array<ReturnType<typeof watchProcess>> = [];
  let observations: Array<Awaited<ReturnType<typeof watchProcess>["result"]>> = [];
  const cleanup: unknown[] = [];
  const cleanupErrors: unknown[] = [];
  let cancellationVerified = false;
  const readIdentity = (name: "parent" | "detached"): MarkedProcess => {
    const identity = JSON.parse(
      fs.readFileSync(path.join(projectRoot, `${name}.json`), "utf8"),
    ) as MarkedProcess;
    expect(identity.marker).toBe(marker);
    expect(Number.isSafeInteger(identity.pid) && identity.pid > 0).toBe(true);
    expect(path.resolve(identity.scriptPath)).toBe(path.join(projectRoot, `${name}.mjs`));
    expect(path.isAbsolute(identity.executablePath)).toBe(true);
    identities.set(identity.pid, identity);
    return identity;
  };
  try {
    await desktop.start();
    const runtime = await packagedRuntime(desktop, info);
    await openProject(desktop, "Packaged Detached Cancellation", projectRoot);
    const command = `node "${path.join(projectRoot, "parent.mjs")}" ${marker}`;
    await authorizeBuild(desktop, info, projectRoot, command);
    await expect.poll(() => fs.existsSync(path.join(projectRoot, "detached.json"))).toBe(true);
    const parent = readIdentity("parent");
    const detached = readIdentity("detached");
    expect(detached.pid).not.toBe(parent.pid);
    expect(detached.ppid).toBe(parent.pid);
    const ancestry = await inspectAncestry(parent.pid, runtime.mainPid);
    expect(ancestry[0]).toMatchObject({ pid: parent.pid, executablePath: parent.executablePath });
    expect(ancestry[0]!.commandLine).toContain(parent.scriptPath);
    expect(ancestry[0]!.commandLine).toContain(marker);
    const expectedHelper = path.join(
      runtime.resources,
      "app.asar.unpacked",
      "dist",
      "native",
      "epowork-job.exe",
    );
    const helpers = ancestry.filter(
      (entry) => path.basename(entry.executablePath).toLowerCase() === "epowork-job.exe",
    );
    expect(helpers).toHaveLength(1);
    const helper = helpers[0]!;
    expect(path.resolve(helper.executablePath).toLowerCase()).toBe(
      path.resolve(expectedHelper).toLowerCase(),
    );
    expect(fs.statSync(expectedHelper).isFile()).toBe(true);
    await attachJson(info, "packaged-running-helper-identity", {
      marker,
      expectedHelper,
      actualHelper: {
        ...helper,
        commandLine: helper.commandLine.replace(/(--token\s+)\S+/i, "$1[REDACTED]"),
      },
      helperSha256: createHash("sha256").update(fs.readFileSync(expectedHelper)).digest("hex"),
      ancestry: ancestry.map((entry) => ({
        ...entry,
        commandLine: entry.commandLine.replace(/(--token\s+)\S+/i, "$1[REDACTED]"),
      })),
    });
    observers.push(...[parent.pid, detached.pid, helper.pid].map(watchProcess));
    await Promise.all(observers.map((observer) => observer.ready));
    for (const observer of observers) {
      expect(observer.records).toContainEqual(
        expect.objectContaining({
          event: "watching",
          pid: observer.pid,
          alive: true,
          heldHandle: true,
        }),
      );
    }
    for (const observer of observers.slice(0, 2)) {
      expect(observer.records).toContainEqual(
        expect.objectContaining({ event: "watching", pid: observer.pid, inJob: true }),
      );
    }
    await attachJson(
      info,
      "packaged-before-cancel-held-handles",
      observers.map((observer) => ({
        pid: observer.pid,
        probePath: observer.probePath,
        records: [...observer.records],
      })),
    );
    await desktop.capture("packaged-before-real-cancel");
    await desktop.page.getByRole("button", { name: "Cancel build", exact: true }).click();
    observations = await Promise.all(observers.map((observer) => observer.result));
    for (const [index, observation] of observations.entries()) {
      expect(observation.code).toBe(0);
      expect(observation.records).toContainEqual(
        expect.objectContaining({
          event: "observed-exit",
          pid: observers[index]!.pid,
          alive: false,
          heldHandle: true,
          exitCode: expect.any(Number),
        }),
      );
    }
    await expect(desktop.page.getByText("cancelled", { exact: true })).toBeVisible();
    await expect(
      desktop.page.getByRole("button", { name: "Run Build", exact: true }),
    ).toBeEnabled();
    await expect(
      desktop.page.getByRole("button", { name: "Cancel build", exact: true }),
    ).toHaveCount(0);
    cancellationVerified = true;
    await desktop.capture("packaged-cancelled-after-observed-exits");
  } finally {
    const observationsBeforeEmergencyCleanup = observations;
    // Discover only the two known fixture files. No image-name or broad process cleanup.
    for (const name of ["parent", "detached"] as const) {
      if (!fs.existsSync(path.join(projectRoot, `${name}.json`))) continue;
      try {
        readIdentity(name);
      } catch (error) {
        cleanupErrors.push(String(error));
      }
    }
    for (const identity of identities.values()) {
      try {
        const result = await cleanupMarkedProcess(identity);
        cleanup.push(result);
        if (result.code !== 0) cleanupErrors.push(result);
      } catch (error) {
        cleanupErrors.push(String(error));
      }
    }
    observations = await Promise.all(observers.map((observer) => observer.result));
    await attachJson(info, "packaged-cancellation-process-evidence", {
      marker,
      projectRoot,
      identities: [...identities.values()],
      productCancellationVerifiedBeforeEmergencyCleanup: cancellationVerified,
      observationsBeforeEmergencyCleanup,
      observers: observations,
      cleanup,
      cleanupErrors,
      observerRole:
        "External held-HANDLE observer only; not a packaged dependency or replacement helper",
    });
  }
  if (cleanupErrors.length)
    throw new AggregateError(cleanupErrors, "Exact-identity fixture cleanup failed");
});

for (const providerId of ["openai", "anthropic", "google"] as const) {
  for (const stage of ["NATIVE", "CHAT", "WORK"] as const) {
    // Existing evidence only: no DesktopSession fixture, product launch or request.
    // eslint-disable-next-line no-empty-pattern
    test(`CLOSE-R3B/${providerId}/${stage}: manual evidence consistency`, async ({}, info) => {
      const verifierUrl = new URL("../../../scripts/desktop-live-evidence.mjs", import.meta.url);
      const { evidencePathFor, verifyLiveEvidence, selectedEvidenceStatus } = await import(
        verifierUrl.href
      );
      const evidencePath = evidencePathFor(process.env, providerId, stage);
      const result = verifyLiveEvidence({
        evidencePath,
        providerId,
        stage,
        expectSourceSha: process.env.EPOCANVAS_LIVE_EXPECT_SOURCE_SHA,
        expectManifestSha256: process.env.EPOCANVAS_LIVE_EXPECT_MANIFEST_SHA256,
        expectedExecutable: process.env.EPOCANVAS_ACCEPTANCE_EXE,
      });
      await attachJson(info, "provider-stage-manual-evidence-matrix", result);
      expect(result.automaticLiveExecution).toBe("NOT_RUN");
      if (evidencePath === undefined) {
        const reason = `BLOCKED ${providerId}/${stage}: no stage, provider or global evidence path supplied. Follow docs/desktop-product-acceptance.md R3B Live; no paid execution is authorized by this test.`;
        info.annotations.push({ type: "BLOCKED", description: reason });
        test.skip(true, reason);
        return;
      }
      expect(
        selectedEvidenceStatus(result, providerId, stage),
        result.matrix[providerId][stage].missing.join("; "),
      ).toBe("MANUAL_EVIDENCE_VERIFIED");
      info.annotations.push({
        type: "MANUAL_EVIDENCE_VERIFIED",
        description:
          "Read-only consistency of supplied manual records; automaticLiveExecution NOT_RUN. Operator/export provenance requires independent human review.",
      });
    });
  }
}
