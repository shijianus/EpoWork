import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type * as sqlite from "node:sqlite";
import { test, expect, type DesktopSession } from "./fixtures/desktop";

async function createProject(desktop: DesktopSession, name = "R04 中文 project") {
  const { page } = desktop;
  await page.getByRole("button", { name: "New Project", exact: true }).click();
  await page.getByLabel("Project name", { exact: true }).fill(name);
  await page.getByLabel("Local directory path", { exact: true }).fill(desktop.projectDir);
  await page.getByRole("button", { name: "Create Project", exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

async function seedHistory(desktop: DesktopSession) {
  const { conversation } = await desktop.page.evaluate(() =>
    window.epocanvas.chat.createConversation({
      title: "Recovery fixture 历史对话",
      providerId: "openai",
      modelId: "gpt-4o-mini",
    }),
  );
  const { projects } = await desktop.page.evaluate(() => window.epocanvas.projects.list());
  const dbPath = (await desktop.page.evaluate(() => window.epocanvas.getInfo())).dbPath;
  await desktop.app.evaluate(
    (_electron, { databasePath, conversationId, projectId }) => {
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof sqlite;
      const database = new DatabaseSync(databasePath);
      const now = new Date().toISOString();
      try {
        database
          .prepare(
            "INSERT INTO messages (id, conversation_id, user_id, role, content_json, status, seq, created_at) VALUES (?, ?, 'usr_local_desktop', 'user', ?, 'completed', 1, ?)",
          )
          .run(
            "msg_recovery_fixture",
            conversationId,
            JSON.stringify({ text: "Historical fixture message 历史内容" }),
            now,
          );
        database
          .prepare(
            "INSERT INTO runs (id, user_id, project_id, conversation_id, harness_id, model_id, status, prompt, ended_at, created_at, updated_at) VALUES ('run_recovery_fixture', 'usr_local_desktop', ?, ?, 'offline-history-fixture', 'no-provider-request', 'completed', 'Recovery fixture 历史任务', ?, ?, ?)",
          )
          .run(projectId, conversationId, now, now, now);
        database
          .prepare(
            "INSERT INTO run_events (id, run_id, user_id, seq, type, payload_json, created_at) VALUES ('evt_recovery_fixture', 'run_recovery_fixture', 'usr_local_desktop', 1, 'run.completed', ?, ?)",
          )
          .run(JSON.stringify({ text: "Historical task fixture restored", offline: true }), now);
      } finally {
        database.close();
      }
    },
    { databasePath: dbPath, conversationId: conversation.id, projectId: projects[0]!.id },
  );
  return { conversationId: conversation.id, projectId: projects[0]!.id };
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

test("R04 recovery: verified backup, cancellation/error, new directory, actual restored SQLite and restart", async ({
  desktop,
}) => {
  test.setTimeout(180_000);
  await desktop.start();
  const { page } = desktop;
  await page.getByRole("button", { name: "Start with local Projects", exact: true }).click();
  await createProject(desktop, "Recovery project");
  const history = await seedHistory(desktop);
  const originalDb = path.join(desktop.userData, "epocanvas.sqlite");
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
  expect(createHash("sha256").update(fs.readFileSync(target)).digest("hex")).toBe(manifest.sha256);
  await desktop.capture("backup-verified");
  const bad = path.join(desktop.root, "broken.sqlite");
  fs.copyFileSync(target, bad);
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
  expect(fs.existsSync(path.join(restored, "vault.json"))).toBe(false);
  expect(fs.existsSync(path.join(restored, "epocanvas.sqlite"))).toBe(true);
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
  desktop.dataDirectory = restored;
  await desktop.start();
  expect((await desktop.page.evaluate(() => window.epocanvas.getInfo())).dbPath).toBe(
    path.join(restored, "epocanvas.sqlite"),
  );
  const recovered = await desktop.page.evaluate(
    async ({ conversationId, projectId }) => ({
      chat: await window.epocanvas.chat.getConversation(conversationId),
      projects: await window.epocanvas.projects.list(),
      run: await window.epocanvas.work.getRun("run_recovery_fixture"),
      file: await window.epocanvas.projects.readFile(projectId, "src/index.mjs"),
      settings: await window.epocanvas.settings.get(),
    }),
    history,
  );
  expect(recovered.chat.conversation.title).toBe("Recovery fixture 历史对话");
  expect(recovered.chat.messages[0]?.content.text).toBe("Historical fixture message 历史内容");
  expect(recovered.projects.projects).toContainEqual(
    expect.objectContaining({ id: history.projectId, root_path: desktop.projectDir }),
  );
  expect(recovered.run.run.status).toBe("completed");
  expect(recovered.run.events).toContainEqual(expect.objectContaining({ type: "run.completed" }));
  expect(recovered.settings.providers).toEqual([]);
  await desktop.page.getByRole("button", { name: "Dismiss welcome", exact: true }).click();
  await expect(
    desktop.page.getByText("Historical fixture message 历史内容", { exact: true }),
  ).toBeVisible();
  await desktop.page.getByRole("button", { name: "Work", exact: true }).click();
  await expect(
    desktop.page.getByRole("button", { name: /Recovery fixture 历史任务/ }),
  ).toBeVisible();
  await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
  await desktop.page.getByRole("button", { name: "src/index.mjs", exact: true }).click();
  const recoveredEditor = desktop.page.getByRole("textbox", {
    name: "Edit src/index.mjs",
    exact: true,
  });
  await recoveredEditor.fill('console.log("restored workspace usable");\n');
  await recoveredEditor.press("Control+s");
  await expect
    .poll(() => fs.readFileSync(path.join(desktop.projectDir, "src/index.mjs"), "utf8"))
    .toBe('console.log("restored workspace usable");\n');
  await desktop.capture("restored-database-open");
  await desktop.restart();
  expect(
    (await desktop.page.evaluate(() => window.epocanvas.work.getRun("run_recovery_fixture"))).run
      .status,
  ).toBe("completed");
  await desktop.stop();
  desktop.dataDirectory = desktop.userData;
  await desktop.start();
  expect((await desktop.page.evaluate(() => window.epocanvas.getInfo())).dbPath).toBe(originalDb);
  expect(
    (
      await desktop.page.evaluate(
        (id) => window.epocanvas.chat.getConversation(id),
        history.conversationId,
      )
    ).messages,
  ).toHaveLength(1);
  const integrity = await desktop.app.evaluate(
    (_electron, databasePath) => {
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof sqlite;
      const database = new DatabaseSync(databasePath, { readOnly: true });
      try {
        return {
          integrity: database.prepare("PRAGMA integrity_check").get(),
          foreignKeys: database.prepare("PRAGMA foreign_key_check").all(),
        };
      } finally {
        database.close();
      }
    },
    path.join(restored, "epocanvas.sqlite"),
  );
  expect(integrity).toEqual({ integrity: { integrity_check: "ok" }, foreignKeys: [] });
  await test.info().attach("recovery-verification", {
    body: JSON.stringify(
      {
        originalDb,
        restored,
        backup: target,
        manifest,
        recoveredConversation: recovered.chat,
        recoveredProjects: recovered.projects,
        recoveredRun: recovered.run,
        sourceFile: recovered.file,
        finalProjectContent: fs.readFileSync(
          path.join(desktop.projectDir, "src/index.mjs"),
          "utf8",
        ),
        integrity,
        realProviderRequests: 0,
      },
      null,
      2,
    ),
    contentType: "application/json",
  });
  expect(desktop.logs.filter((line) => line.startsWith("[pageerror]"))).toEqual([]);
});
