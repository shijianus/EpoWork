import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type * as sqlite from "node:sqlite";
import { test, expect, testKey, type DesktopSession } from "./fixtures/desktop";
import { OfflineProvider } from "./fixtures/provider";

async function createProject(
  desktop: DesktopSession,
  name = "R04 中文 project",
  rootPath = desktop.projectDir,
) {
  const { page } = desktop;
  await page.getByRole("button", { name: "New Project", exact: true }).click();
  await page.getByLabel("Project name", { exact: true }).fill(name);
  await page.getByLabel("Local directory path", { exact: true }).fill(rootPath);
  await page.getByRole("button", { name: "Create Project", exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

async function createHistory(desktop: DesktopSession, provider: OfflineProvider) {
  const { page } = desktop;
  await desktop.configureKey();
  const sourceSettings = await page.evaluate(() => window.epocanvas.settings.get());
  expect(sourceSettings.providers).toContainEqual(
    expect.objectContaining({ providerId: "openai", storage: "persistent", available: true }),
  );
  expect(fs.existsSync(path.join(desktop.userData, "vault.json"))).toBe(true);
  const chatReply = "Offline recovery response 历史内容";
  const chatPrompt = `${provider.plan([{ text: chatReply }])} Recovery 历史对话`;
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await page.getByLabel("Select model", { exact: true }).selectOption("gpt-4o-mini");
  await page.getByRole("button", { name: "New Chat", exact: true }).click();
  await page.getByRole("textbox", { name: "Chat message", exact: true }).fill(chatPrompt);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText(chatReply, { exact: true })).toBeVisible();
  const { conversations } = await page.evaluate(() => window.epocanvas.chat.listConversations());
  const conversationId = conversations[0]!.id;
  await expect
    .poll(
      async () =>
        (
          await page.evaluate((id) => window.epocanvas.chat.getConversation(id), conversationId)
        ).messages.at(-1)?.status,
    )
    .toBe("completed");
  const { projects } = await page.evaluate(() => window.epocanvas.projects.list());
  const projectId = projects[0]!.id;
  const runPrompt = `${provider.plan([
    { tool: "read_file", input: { path: "src/index.mjs" } },
    { text: "Offline recovery task completed after a real local read." },
  ])} Recovery 历史任务`;
  await page.getByRole("button", { name: "Work", exact: true }).click();
  await page.getByLabel("Target project", { exact: true }).selectOption(projectId);
  await page.getByLabel("Agent model", { exact: true }).selectOption("gpt-4o-mini");
  await page.getByLabel("Agent task prompt", { exact: true }).fill(runPrompt);
  await page.getByRole("button", { name: "Start Agent Run", exact: true }).click();
  let runId = "";
  await expect
    .poll(async () => {
      const { runs } = await page.evaluate(() => window.epocanvas.work.listRuns());
      runId = runs.find((run) => run.prompt === runPrompt)?.id ?? "";
      return runId;
    })
    .not.toBe("");
  await expect
    .poll(
      async () => (await page.evaluate((id) => window.epocanvas.work.getRun(id), runId)).run.status,
    )
    .toBe("completed");
  const chat = await page.evaluate(
    (id) => window.epocanvas.chat.getConversation(id),
    conversationId,
  );
  const run = await page.evaluate((id) => window.epocanvas.work.getRun(id), runId);
  expect(run.events).toContainEqual(
    expect.objectContaining({
      type: "tool.completed",
      payload: expect.objectContaining({ toolName: "read_file" }),
    }),
  );
  expect(provider.requests).toHaveLength(3);
  expect(provider.errors).toEqual([]);
  await desktop.capture("source-history-created-through-product");
  return { conversationId, projectId, runId, chatReply, chat, run, sourceSettings };
}

async function inspectDatabase(desktop: DesktopSession, databasePath: string) {
  return desktop.app.evaluate((_electron, file) => {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof sqlite;
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      return {
        integrity: database.prepare("PRAGMA integrity_check").get(),
        foreignKeys: database.prepare("PRAGMA foreign_key_check").all(),
        conversations: database.prepare("SELECT * FROM conversations ORDER BY id").all(),
        messages: database.prepare("SELECT * FROM messages ORDER BY id").all(),
        projects: database.prepare("SELECT * FROM desktop_projects ORDER BY id").all(),
        runs: database.prepare("SELECT * FROM runs ORDER BY id").all(),
        events: database.prepare("SELECT * FROM run_events ORDER BY run_id, seq").all(),
      };
    } finally {
      database.close();
    }
  }, databasePath);
}

function digest(file: string) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function databaseBytes(file: string) {
  return Object.fromEntries(
    [file, `${file}-wal`]
      .filter((entry) => fs.existsSync(entry))
      .map((entry) => [entry, digest(entry)]),
  );
}

test("R04 first use: no-key Unicode Projects, independent tabs, search, save and unsaved protection", async ({
  desktop,
}) => {
  await desktop.start();
  const { page } = desktop;
  await expect(page.getByRole("region", { name: "Welcome guide" })).toBeVisible();
  expect((await page.evaluate(() => window.epocanvas.settings.get())).providers).toEqual([]);
  await page.getByRole("button", { name: "Start with local Projects", exact: true }).click();
  await createProject(desktop);
  await page.getByRole("button", { name: "src/index.mjs", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Edit src/index.mjs", exact: true });
  const saved = 'console.log("中文 saved");\n';
  await editor.fill(saved);
  await editor.press("Control+s");
  await expect(page.getByText("Saved src/index.mjs", { exact: true })).toBeVisible();
  expect(fs.readFileSync(path.join(desktop.projectDir, "src/index.mjs"), "utf8")).toBe(saved);
  await page.getByRole("button", { name: "Find (Ctrl+F)", exact: true }).click();
  await expect(page.locator(".cm-search:visible")).toBeVisible();
  await page.locator(".cm-search:visible input[name=search]").fill("中文");
  await page.locator(".cm-search:visible input[name=search]").press("Enter");
  await expect(page.locator(".cm-searchMatch").first()).toHaveText("中文");
  await editor.press("Escape");
  await editor.press("Control+End");
  await editor.press("x");
  await page.getByRole("button", { name: "package.json", exact: true }).click();
  const packageEditor = page.getByRole("textbox", { name: "Edit package.json", exact: true });
  const originalPackage = fs.readFileSync(path.join(desktop.projectDir, "package.json"), "utf8");
  await packageEditor.press("Control+End");
  await packageEditor.press("y");
  await page.getByRole("tab", { name: "src/index.mjs *", exact: true }).click();
  await expect(editor).toContainText("x");
  await editor.press("Control+z");
  await expect.poll(() => editor.locator(".cm-line").allTextContents()).toEqual(saved.split("\n"));
  await page.getByRole("tab", { name: "package.json *", exact: true }).click();
  await expect(packageEditor).toContainText("y");
  await page.getByRole("button", { name: "Close package.json", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Discard unsaved changes?" })).toBeVisible();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(packageEditor).toContainText("y");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await expect(packageEditor).toContainText("y");
  await page.getByRole("button", { name: "Close package.json", exact: true }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(page.getByRole("tab", { name: /package.json/ })).toHaveCount(0);
  expect(fs.readFileSync(path.join(desktop.projectDir, "package.json"), "utf8")).toBe(
    originalPackage,
  );
  await desktop.capture("no-key-editor-tabs");
  await desktop.restart();
  await expect(desktop.page.getByRole("region", { name: "Welcome guide" })).toHaveCount(0);
  await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
  await desktop.page.getByRole("button", { name: "src/index.mjs", exact: true }).click();
  await expect
    .poll(() =>
      desktop.page
        .getByRole("textbox", { name: "Edit src/index.mjs", exact: true })
        .locator(".cm-line")
        .allTextContents(),
    )
    .toEqual(saved.split("\n"));
});

test("R05 Projects: reopening the active folder refreshes the tree and switching keeps files separate", async ({
  desktop,
}) => {
  await desktop.start();
  const { page } = desktop;
  await page.getByRole("button", { name: "Start with local Projects", exact: true }).click();
  await createProject(desktop, "First project");
  const file = "src/index.mjs";
  const original = fs.readFileSync(path.join(desktop.projectDir, file), "utf8");
  const treeFile = page.getByRole("button", { name: file, exact: true });
  const editor = page.getByRole("textbox", { name: `Edit ${file}`, exact: true });
  await treeFile.click();
  await expect(editor).toContainText("greet");
  await page.getByLabel("Search project files").fill("index");
  const added = "新建 file.txt";
  fs.writeFileSync(path.join(desktop.projectDir, added), "new on disk\n");
  await page.getByRole("button", { name: "Open Existing Project", exact: true }).click();
  await page.getByLabel("Local directory path", { exact: true }).fill(desktop.projectDir);
  await page.getByRole("button", { name: "Open Project", exact: true }).click();
  await expect(page.getByRole("button", { name: added, exact: true })).toBeVisible();
  await expect(editor).toContainText("greet");
  expect((await page.evaluate(() => window.epocanvas.projects.list())).projects).toHaveLength(1);
  await createProject(desktop, "Second project", path.join(desktop.root, "第二个 folder"));
  await expect(page.getByRole("button", { name: added, exact: true })).toHaveCount(0);
  await treeFile.click();
  await editor.fill("discard second project edit");
  await page.getByRole("button", { name: /First project/ }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(page.getByRole("button", { name: added, exact: true })).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(0);
  await treeFile.click();
  await expect
    .poll(() => editor.locator(".cm-line").allTextContents())
    .toEqual(original.split("\n"));
  expect(fs.readFileSync(path.join(desktop.projectDir, file), "utf8")).toBe(original);
  await desktop.capture("reopened-and-switched-project");
});

test("R04 editor: external changes, revision merge, project switch and binary protection", async ({
  desktop,
}) => {
  fs.mkdirSync(desktop.projectDir, { recursive: true });
  const source = path.join(desktop.projectDir, "中文 file.txt");
  fs.writeFileSync(source, "original\n");
  const crlf = path.join(desktop.projectDir, "Windows 换行.txt");
  fs.writeFileSync(crlf, "first\r\nsecond\r\n");
  const binary = Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62]);
  fs.writeFileSync(path.join(desktop.projectDir, "binary.dat"), binary);
  const other = path.join(desktop.root, "另一个 project");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "keep.txt"), "untouched\n");
  await desktop.start();
  const { page } = desktop;
  await page.getByRole("button", { name: "Start with local Projects", exact: true }).click();
  for (const [rootPath, name] of [
    [other, "Other project"],
    [desktop.projectDir, "Existing project"],
  ]) {
    await page.getByRole("button", { name: "Open Existing Project", exact: true }).click();
    await page.getByLabel("Project name (optional)", { exact: true }).fill(name!);
    await page.getByLabel("Local directory path", { exact: true }).fill(rootPath!);
    await page.getByRole("button", { name: "Open Project", exact: true }).click();
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  }
  expect(fs.existsSync(path.join(desktop.projectDir, "package.json"))).toBe(false);
  await page.getByRole("button", { name: "Windows 换行.txt", exact: true }).click();
  const crlfEditor = page.getByRole("textbox", { name: "Edit Windows 换行.txt", exact: true });
  await crlfEditor.press("Control+End");
  await crlfEditor.press("x");
  await crlfEditor.press("Control+s");
  await expect.poll(() => fs.readFileSync(crlf, "utf8")).toBe("first\r\nsecond\r\nx");
  fs.writeFileSync(crlf, "external LF\nnext\n");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect
    .poll(() => crlfEditor.locator(".cm-line").allTextContents())
    .toEqual(["external LF", "next", ""]);
  await crlfEditor.press("Control+End");
  await crlfEditor.press("y");
  await crlfEditor.press("Control+s");
  await expect.poll(() => fs.readFileSync(crlf, "utf8")).toBe("external LF\nnext\ny");
  await page.getByRole("button", { name: "binary.dat", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("binary or is not valid UTF-8");
  expect(fs.readFileSync(path.join(desktop.projectDir, "binary.dat"))).toEqual(binary);
  await page.getByRole("button", { name: "中文 file.txt", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Edit 中文 file.txt", exact: true });
  fs.writeFileSync(source, "external clean update\n");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(editor).toContainText("external clean update");
  await editor.fill("local buffer\n");
  fs.writeFileSync(source, "external conflict\n");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.getByText("Changed on disk · Unsaved buffer retained", { exact: false }),
  ).toBeVisible();
  await expect(editor).toContainText("local buffer");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "File changed on disk" })).toBeVisible();
  expect(fs.readFileSync(source, "utf8")).toBe("external conflict\n");
  await page.getByRole("button", { name: "Keep my buffer", exact: true }).click();
  await expect(editor).toContainText("local buffer");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Use disk as merge baseline", exact: true }).click();
  await editor.fill("external conflict\nmerged local buffer\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(() => fs.readFileSync(source, "utf8"))
    .toBe("external conflict\nmerged local buffer\n");
  await editor.fill("discard candidate\n");
  await page.getByRole("button", { name: "Other project", exact: false }).click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(editor).toContainText("discard candidate");
  await page.getByRole("button", { name: "Reload file", exact: true }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(editor).toContainText("merged local buffer");
  await desktop.capture("revision-conflict-resolved");
});

test("R05 editor: cross-format paste keeps LF and CRLF files editable after save and reload", async ({
  desktop,
}) => {
  fs.mkdirSync(desktop.projectDir);
  const cases = [
    { file: "LF 中文.txt", separator: "\n", pasted: "paste Windows\r\nsecond\r\n" },
    { file: "CRLF 中文.txt", separator: "\r\n", pasted: "paste Unix\nsecond\n" },
  ];
  for (const item of cases) {
    fs.writeFileSync(path.join(desktop.projectDir, item.file), `original${item.separator}`);
  }
  await desktop.start();
  const { page } = desktop;
  await page.getByRole("button", { name: "Start with local Projects", exact: true }).click();
  await page.getByRole("button", { name: "Open Existing Project", exact: true }).click();
  await page.getByLabel("Project name (optional)", { exact: true }).fill("Clipboard project");
  await page.getByLabel("Local directory path", { exact: true }).fill(desktop.projectDir);
  await page.getByRole("button", { name: "Open Project", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Clipboard project", exact: true })).toBeVisible();
  for (const { file, separator, pasted } of cases) {
    await page.getByRole("button", { name: file, exact: true }).click();
    const editor = page.getByRole("textbox", { name: `Edit ${file}`, exact: true });
    await editor.press("Control+End");
    await editor.evaluate((element, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      element.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    }, pasted);
    await editor.press("Enter");
    await editor.press("x");
    const expected = `original${separator}${pasted.replace(/\r\n?|\n/g, separator)}${separator}x`;
    await editor.press("Control+s");
    await expect
      .poll(() => fs.readFileSync(path.join(desktop.projectDir, file), "utf8"))
      .toBe(expected);
    await page.getByRole("button", { name: `Close ${file}`, exact: true }).click();
    await page.getByRole("button", { name: file, exact: true }).click();
    await expect
      .poll(() => editor.locator(".cm-line").allTextContents())
      .toEqual(expected.split(separator));
  }
  await desktop.capture("cross-format-paste-saved-and-reopened");
});

test("R05 recovery: real product history, isolated restored writes, credentials excluded and original preserved", async ({
  desktop,
}) => {
  test.setTimeout(240_000);
  const provider = new OfflineProvider();
  await provider.start();
  try {
    await desktop.start(provider.url);
    const { page } = desktop;
    await page.getByRole("button", { name: "Start with local Projects", exact: true }).click();
    await createProject(desktop, "Recovery project");
    const history = await createHistory(desktop, provider);
    const originalDb = path.join(desktop.userData, "epocanvas.sqlite");
    const originalSource = fs.readFileSync(path.join(desktop.projectDir, "src/index.mjs"));
    const originalVault = path.join(desktop.userData, "vault.json");
    const vaultHash = digest(originalVault);
    const target = path.join(desktop.root, "备份 file.sqlite");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const maintenance = page.getByRole("region", { name: "Local data maintenance", exact: true });
    await page.evaluate(() => {
      const events: Array<{ operation: string; stage: string }> = [];
      (window as unknown as { maintenanceEvents: typeof events }).maintenanceEvents = events;
      window.epocanvas.settings.onMaintenanceProgress((event) => events.push(event));
    });
    await desktop.app.evaluate(({ dialog }) => {
      dialog.showSaveDialog = async () => ({ canceled: true, filePath: "" });
    });
    await maintenance.getByRole("button", { name: "Back up SQLite data", exact: true }).click();
    await expect(maintenance).toContainText("Backup canceled.");
    expect(fs.existsSync(target)).toBe(false);
    await desktop.app.evaluate(({ dialog }) => {
      dialog.showSaveDialog = () =>
        new Promise((resolve) => {
          (globalThis as unknown as { releaseBackup: (path: string) => void }).releaseBackup = (
            filePath,
          ) => resolve({ canceled: false, filePath });
        });
    });
    await maintenance.getByRole("button", { name: "Back up SQLite data", exact: true }).click();
    await expect(maintenance).toContainText("Backup request in progress");
    await expect(maintenance).toContainText("Choose a new backup filename in the Save dialog.");
    await expect(
      maintenance.getByRole("button", { name: "Restore backup to new directory", exact: true }),
    ).toBeDisabled();
    await desktop.app.evaluate((_electron, backup) => {
      (globalThis as unknown as { releaseBackup: (path: string) => void }).releaseBackup(backup);
    }, target);
    await expect(maintenance).toContainText("Backup verified.");
    const manifest = JSON.parse(fs.readFileSync(`${target}.manifest.json`, "utf8"));
    expect(digest(target)).toBe(manifest.sha256);
    expect(fs.statSync(target).size).toBe(manifest.bytes);
    expect(fs.readFileSync(target).includes(Buffer.from(testKey))).toBe(false);
    const originalRecords = await inspectDatabase(desktop, originalDb);
    const originalBytesDuringRestore = databaseBytes(originalDb);
    await desktop.capture("backup-verified");
    const bad = path.join(desktop.root, "broken.sqlite");
    fs.copyFileSync(target, bad);
    fs.copyFileSync(`${target}.manifest.json`, `${bad}.manifest.json`);
    fs.appendFileSync(bad, "damaged backup");
    await desktop.app.evaluate(
      ({ dialog }, { backup, parent }) => {
        let selected = false;
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [selected ? parent : ((selected = true), backup)],
        });
        dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
      },
      { backup: bad, parent: desktop.root },
    );
    await maintenance
      .getByRole("button", { name: "Restore backup to new directory", exact: true })
      .click();
    await expect(maintenance.getByRole("alert")).toContainText("Restore failed.");
    await expect(maintenance.getByRole("alert")).toContainText(
      "Backup checksum, size or format does not match.",
    );
    expect(databaseBytes(originalDb)).toEqual(originalBytesDuringRestore);
    expect(
      fs.readdirSync(desktop.root).filter((name) => name.startsWith("EpoCanvas-restored-")),
    ).toEqual([]);
    await desktop.app.evaluate(
      ({ dialog }, { backup, parent }) => {
        let selected = false;
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [selected ? parent : ((selected = true), backup)],
        });
        dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
      },
      { backup: target, parent: desktop.root },
    );
    await maintenance
      .getByRole("button", { name: "Restore backup to new directory", exact: true })
      .click();
    await expect(maintenance).toContainText("Backup restored and verified in a new directory.");
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { maintenanceEvents: Array<{ operation: string; stage: string }> })
            .maintenanceEvents,
      ),
    ).toEqual(
      expect.arrayContaining([
        { operation: "backup", stage: "select-destination" },
        { operation: "backup", stage: "backup" },
        { operation: "restore", stage: "select-backup" },
        { operation: "restore", stage: "select-destination" },
        { operation: "restore", stage: "confirm-restore" },
        { operation: "restore", stage: "restore" },
      ]),
    );
    const restoredName = fs
      .readdirSync(desktop.root)
      .find((name) => name.startsWith("EpoCanvas-restored-"));
    expect(restoredName).toBeTruthy();
    const restored = path.join(desktop.root, restoredName!);
    expect(fs.readdirSync(restored)).toContain("epocanvas.sqlite");
    expect(
      fs.readdirSync(restored).every((name) => /^epocanvas\.sqlite(?:-wal|-shm)?$/.test(name)),
    ).toBe(true);
    expect(digest(path.join(restored, "epocanvas.sqlite"))).toBe(manifest.sha256);
    expect(databaseBytes(originalDb)).toEqual(originalBytesDuringRestore);
    expect(await inspectDatabase(desktop, originalDb)).toEqual(originalRecords);
    expect(digest(originalVault)).toBe(vaultHash);
    expect((await page.evaluate(() => window.epocanvas.getInfo())).dbPath).toBe(originalDb);
    await expect(maintenance).toContainText("EPOCANVAS_USER_DATA");
    await maintenance
      .getByLabel("Installed application EXE path", { exact: true })
      .fill('"C:\\Users\\中文 user\\Programs\\EpoCanvas AI Workspace.exe"');
    const launchCommand = maintenance.getByLabel("PowerShell restore launch command", {
      exact: true,
    });
    await expect(launchCommand).toContainText(restored);
    await expect(launchCommand).toContainText("Start-Process -FilePath");
    await maintenance
      .getByRole("button", { name: "Copy PowerShell launch command", exact: true })
      .click();
    await expect(maintenance).toContainText("PowerShell launch command copied.");
    const clipboard = await desktop.app.evaluate(({ clipboard }) => clipboard.readText());
    expect(clipboard.replaceAll("\r\n", "\n")).toBe(await launchCommand.innerText());
    await desktop.capture("restore-instructions");
    await desktop.stop();
    const originalClosedBytes = databaseBytes(originalDb);
    desktop.dataDirectory = restored;
    // A restored profile must work locally without a test-provider override or inherited key.
    await desktop.start();
    const restoredDb = path.join(restored, "epocanvas.sqlite");
    const restoredRuntime = await desktop.app.evaluate(({ app }) => ({
      directory: process.env.EPOCANVAS_USER_DATA,
      session: app.getPath("sessionData"),
      userDataFlag: process.argv.some((arg) => arg.startsWith("--user-data-dir=")),
    }));
    expect(restoredRuntime).toEqual({
      directory: restored,
      session: path.join(restored, "chromium"),
      userDataFlag: false,
    });
    expect((await desktop.page.evaluate(() => window.epocanvas.getInfo())).dbPath).toBe(restoredDb);
    const recovered = await desktop.page.evaluate(
      async ({ conversationId, projectId, runId }) => ({
        chat: await window.epocanvas.chat.getConversation(conversationId),
        projects: await window.epocanvas.projects.list(),
        run: await window.epocanvas.work.getRun(runId),
        file: await window.epocanvas.projects.readFile(projectId, "src/index.mjs"),
        settings: await window.epocanvas.settings.get(),
      }),
      {
        conversationId: history.conversationId,
        projectId: history.projectId,
        runId: history.runId,
      },
    );
    expect(recovered.chat.messages).toEqual(history.chat.messages);
    expect(recovered.projects.projects).toContainEqual(
      expect.objectContaining({ id: history.projectId, root_path: desktop.projectDir }),
    );
    expect(recovered.run.run.status).toBe("completed");
    expect(recovered.run.events).toEqual(history.run.events);
    expect(recovered.settings.providers).toEqual([]);
    expect(fs.existsSync(path.join(restored, "vault.json"))).toBe(false);
    expect(await inspectDatabase(desktop, restoredDb)).toEqual(originalRecords);
    await desktop.page.getByRole("button", { name: "Dismiss welcome", exact: true }).click();
    await expect(desktop.page.getByText(history.chatReply, { exact: true })).toBeVisible();
    await desktop.page
      .getByRole("textbox", { name: "Chat message", exact: true })
      .fill("Needs reauthorization");
    await expect(desktop.page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await expect(
      desktop.page.evaluate(
        (id) =>
          window.epocanvas.chat.sendMessage({
            conversationId: id,
            prompt: "Must not send without a key",
          }),
        history.conversationId,
      ),
    ).rejects.toThrow(/key|configured|credentials/i);
    await desktop.page.getByRole("button", { name: "Work", exact: true }).click();
    await expect(desktop.page.getByRole("button", { name: /Recovery 历史任务/ })).toBeVisible();
    await desktop.capture("restored-task-history");
    await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
    await expect(
      desktop.page.getByRole("heading", { name: "Recovery project", exact: true }),
    ).toBeVisible();
    await desktop.page.getByRole("button", { name: "src/index.mjs", exact: true }).click();
    await expect(
      desktop.page.getByRole("textbox", { name: "Edit src/index.mjs", exact: true }),
    ).toContainText("greet");
    const localProjectDir = path.join(desktop.root, "恢复后 独立 project");
    await createProject(desktop, "Restored local project", localProjectDir);
    await desktop.page.getByRole("button", { name: "src/index.mjs", exact: true }).click();
    const recoveredEditor = desktop.page.getByRole("textbox", {
      name: "Edit src/index.mjs",
      exact: true,
    });
    const finalContent = 'console.log("restored workspace usable 中文");\n';
    await recoveredEditor.fill(finalContent);
    await recoveredEditor.press("Control+s");
    await expect
      .poll(() => fs.readFileSync(path.join(localProjectDir, "src/index.mjs"), "utf8"))
      .toBe(finalContent);
    const restoredProjects = await desktop.page.evaluate(() => window.epocanvas.projects.list());
    const localProject = restoredProjects.projects.find(
      (project) => project.root_path === localProjectDir,
    )!;
    expect(localProject.id).toBeTruthy();
    await desktop.capture("restored-database-new-project-saved");
    await desktop.page.getByRole("button", { name: "Chat", exact: true }).click();
    await desktop.page.getByRole("button", { name: "New Chat", exact: true }).click();
    const { conversations: restoredConversations } = await desktop.page.evaluate(() =>
      window.epocanvas.chat.listConversations(),
    );
    const localConversation = restoredConversations.find(
      (conversation) => conversation.id !== history.conversationId,
    )!;
    expect(localConversation.id).toBeTruthy();
    await desktop.restart();
    const afterRestart = await inspectDatabase(desktop, restoredDb);
    expect(afterRestart.integrity).toEqual({ integrity_check: "ok" });
    expect(afterRestart.foreignKeys).toEqual([]);
    expect(afterRestart.projects).toContainEqual(
      expect.objectContaining({ id: localProject.id, root_path: localProjectDir }),
    );
    expect(afterRestart.conversations).toContainEqual(
      expect.objectContaining({ id: localConversation.id }),
    );
    expect(
      (await desktop.page.evaluate((id) => window.epocanvas.work.getRun(id), history.runId)).events,
    ).toEqual(history.run.events);
    expect(
      (
        await desktop.page.evaluate(
          (id) => window.epocanvas.chat.getConversation(id),
          history.conversationId,
        )
      ).messages,
    ).toEqual(history.chat.messages);
    expect((await desktop.page.evaluate(() => window.epocanvas.settings.get())).providers).toEqual(
      [],
    );
    await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
    await desktop.page
      .getByRole("button", { name: "Restored local project", exact: false })
      .click();
    await desktop.page.getByRole("button", { name: "src/index.mjs", exact: true }).click();
    await expect
      .poll(() =>
        desktop.page
          .getByRole("textbox", { name: "Edit src/index.mjs", exact: true })
          .locator(".cm-line")
          .allTextContents(),
      )
      .toEqual(finalContent.split("\n"));
    await desktop.capture("restored-profile-restarted");
    const originalAfterRestoredUse = databaseBytes(originalDb);
    expect(originalAfterRestoredUse).toEqual(originalClosedBytes);
    expect(digest(originalVault)).toBe(vaultHash);
    expect(fs.readFileSync(path.join(desktop.projectDir, "src/index.mjs"))).toEqual(originalSource);
    expect(fs.existsSync(path.join(restored, "vault.json"))).toBe(false);
    await desktop.stop();
    const restoredClosedBytes = databaseBytes(restoredDb);
    desktop.dataDirectory = desktop.userData;
    await desktop.start(provider.url);
    expect((await desktop.page.evaluate(() => window.epocanvas.getInfo())).dbPath).toBe(originalDb);
    expect(await inspectDatabase(desktop, originalDb)).toEqual(originalRecords);
    expect(
      (await desktop.page.evaluate(() => window.epocanvas.settings.get())).providers,
    ).toContainEqual(
      expect.objectContaining({ providerId: "openai", storage: "persistent", available: true }),
    );
    expect(databaseBytes(restoredDb)).toEqual(restoredClosedBytes);
    expect(provider.requests).toHaveLength(3);
    expect(provider.errors).toEqual([]);
    await desktop.capture("original-profile-preserved");
    await test.info().attach("recovery-verification", {
      body: JSON.stringify(
        {
          originalDb,
          restoredDb,
          restoredRuntime,
          backup: target,
          manifest,
          historySource:
            "Real Desktop Chat and Work UI with loopback Responses fixture; no direct SQLite inserts",
          sourceHistory: { chat: history.chat, run: history.run, settings: history.sourceSettings },
          recovered,
          originalRecords,
          restoredAfterRestart: afterRestart,
          originalBytesDuringRestore,
          originalClosedBytes,
          originalAfterRestoredUse,
          originalVaultSha256: vaultHash,
          restoredVaultPresent: fs.existsSync(path.join(restored, "vault.json")),
          localProject,
          localConversation,
          finalProjectContent: fs.readFileSync(path.join(localProjectDir, "src/index.mjs"), "utf8"),
          originalSourceSha256: createHash("sha256").update(originalSource).digest("hex"),
          offlineProviderRequests: provider.requests.length,
          realProviderRequests: 0,
        },
        null,
        2,
      ),
      contentType: "application/json",
    });
    expect(desktop.logs.filter((line) => line.startsWith("[pageerror]"))).toEqual([]);
  } finally {
    await provider.close();
  }
});
