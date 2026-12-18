import fs from "node:fs";
import path from "node:path";
import { test, expect, repositoryRoot } from "./fixtures/desktop";

test("R3C first use: no-key Projects, CodeMirror save/conflict, data backup restore and restart", async ({
  desktop,
}) => {
  await desktop.start();
  const { page } = desktop;
  await expect(page.getByRole("region", { name: "Welcome guide" })).toBeVisible();
  expect((await page.evaluate(() => window.epocanvas.settings.get())).providers).toEqual([]);
  await page.getByRole("button", { name: "Start with local Projects", exact: true }).click();
  await page.getByRole("button", { name: "New Project", exact: true }).click();
  await page.getByLabel("Project name", { exact: true }).fill("R3C 中文 project");
  await page.getByLabel("Local directory path", { exact: true }).fill(desktop.projectDir);
  await page.getByRole("button", { name: "Create Project", exact: true }).click();
  await page.getByRole("button", { name: "src/index.mjs", exact: true }).click();
  await expect(page.locator(".cm-editor")).toBeVisible();
  await page
    .getByRole("textbox", { name: "Edit src/index.mjs", exact: true })
    .fill('console.log("中文 saved");\n');
  await expect(page.getByText(/Unsaved changes/)).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(() => fs.readFileSync(path.join(desktop.projectDir, "src/index.mjs"), "utf8"))
    .toBe('console.log("中文 saved");\n');
  await page.getByRole("button", { name: "Find (Ctrl+F)", exact: true }).click();
  await expect(page.locator(".cm-search")).toBeVisible();
  await page
    .getByRole("textbox", { name: "Edit src/index.mjs", exact: true })
    .fill('console.log("local buffer");\n');
  fs.writeFileSync(path.join(desktop.projectDir, "src/index.mjs"), 'console.log("external");\n');
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "File changed on disk" })).toBeVisible();
  expect(fs.readFileSync(path.join(desktop.projectDir, "src/index.mjs"), "utf8")).toContain(
    "external",
  );
  await page.getByRole("button", { name: "Reload disk version", exact: true }).click();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "Edit src/index.mjs", exact: true }),
  ).toContainText("external");
  const target = path.join(desktop.root, "backup.sqlite");
  await desktop.app.evaluate(({ dialog }, backup) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: backup });
  }, target);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Back up SQLite data", exact: true }).click();
  await expect.poll(() => fs.existsSync(`${target}.manifest.json`)).toBe(true);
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
  await page.getByRole("button", { name: "Restore backup to new directory", exact: true }).click();
  await expect(page.getByText(/Backup restored and verified/)).toBeVisible();
  const restored = fs
    .readdirSync(desktop.root)
    .find((name) => name.startsWith("EpoCanvas-restored-"));
  expect(restored).toBeTruthy();
  expect(fs.existsSync(path.join(desktop.root, restored!, "vault.json"))).toBe(false);
  expect(fs.existsSync(path.join(desktop.userData, "epocanvas.sqlite"))).toBe(true);
  await desktop.restart();
  await expect(desktop.page.getByRole("region", { name: "Welcome guide" })).toHaveCount(0);
  expect(
    (await desktop.page.evaluate(() => window.epocanvas.projects.list())).projects,
  ).toHaveLength(1);
  expect(repositoryRoot).toBeTruthy();
});
