import fs from "node:fs";
import path from "node:path";
import { test, expect, testKey } from "./fixtures/desktop";

test("G1/G2/G4/G13-offline: sandbox, encrypted vault, local project edit/build and Work selection", async ({
  desktop,
}) => {
  await desktop.start();
  const { page } = desktop;
  const isolation = await page.evaluate(() => ({
    hasNodeProcess: typeof (window as unknown as { process?: unknown }).process !== "undefined",
    hasRequire: typeof (window as unknown as { require?: unknown }).require !== "undefined",
    hasBridge: typeof window.epocanvas === "object",
  }));
  expect(isolation).toEqual({ hasNodeProcess: false, hasRequire: false, hasBridge: true });
  const security = await desktop.app.evaluate(({ BrowserWindow }) => {
    const prefs = (
      BrowserWindow.getAllWindows()[0]!.webContents as unknown as {
        getLastWebPreferences(): Record<string, unknown>;
      }
    ).getLastWebPreferences();
    return {
      sandbox: prefs.sandbox,
      contextIsolation: prefs.contextIsolation,
      nodeIntegration: prefs.nodeIntegration,
      webSecurity: prefs.webSecurity,
      argv: process.argv,
    };
  });
  expect(security).toMatchObject({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
  });
  expect(security.argv).not.toContain("--no-sandbox");
  expect(security.argv).not.toContain("--disable-web-security");

  await desktop.configureKey();
  const vaultContent = fs.readFileSync(path.join(desktop.userData, "vault.json"), "utf8");
  expect(vaultContent).not.toContain(testKey);
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await expect(page.getByText("CONNECTION_NOT_VERIFIED", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "New Project", exact: true }).click();
  await page.getByLabel("Project name", { exact: true }).fill("E2E Local App");
  await page.getByLabel("Local directory path", { exact: true }).fill(desktop.projectDir);
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create Project", exact: true })
    .click();
  await page.getByRole("button", { name: "src/index.mjs", exact: true }).click();
  const edited = 'console.log("E2E Edited OK");\n';
  await page.getByRole("textbox", { name: "Edit src/index.mjs", exact: true }).fill(edited);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(() => fs.readFileSync(path.join(desktop.projectDir, "src/index.mjs"), "utf8"))
    .toBe(edited);
  await desktop.setNativeBuildDecision(0);
  await page.getByRole("button", { name: "Run Build", exact: true }).click();
  await page.getByRole("button", { name: "Authorize and run build", exact: true }).click();
  await expect(page.getByText("Exit 0", { exact: true })).toBeVisible();
  await expect(page.getByText(/Build check OK/)).toBeVisible();
  await desktop.capture("real-local-build");

  await page.getByRole("button", { name: "Run Agent in Project", exact: true }).click();
  await expect(page.getByLabel("Target project", { exact: true })).toContainText("E2E Local App");
});

test("G2/G11: rotate/delete keys and preferences survive real process restarts without plaintext", async ({
  desktop,
}) => {
  await desktop.start();
  await desktop.configureKey();
  const initialVault = fs.readFileSync(path.join(desktop.userData, "vault.json"), "utf8");
  await desktop.page.getByLabel("Default Model", { exact: true }).selectOption("gpt-4o-mini");
  await desktop.page.getByRole("button", { name: "Save Preferences", exact: true }).click();
  await desktop.restart();
  const settings = await desktop.page.evaluate(() => window.epocanvas.settings.get());
  expect(settings.modelPreferences.defaultModelId).toBe("gpt-4o-mini");
  expect(settings.providers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ providerId: "openai", keyHint: "sk-o...9876" }),
    ]),
  );
  expect(JSON.stringify(settings)).not.toContain(testKey);
  expect((await desktop.page.evaluate(() => window.epocanvas.getInfo())).vaultMode).toBe(
    "electron_safe_storage",
  );
  const rotated = "sk-rotated-offline-only-2468";
  await desktop.configureKey(rotated);
  const rotatedVault = fs.readFileSync(path.join(desktop.userData, "vault.json"), "utf8");
  expect(rotatedVault).not.toBe(initialVault);
  expect(rotatedVault).not.toContain(testKey);
  expect(rotatedVault).not.toContain(rotated);
  await desktop.restart();
  await desktop.page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(desktop.page.getByText("KEY_SAVED · sk-r...2468", { exact: true })).toBeVisible();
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
    (await desktop.page.evaluate(() => window.epocanvas.chat.models())).models.filter(
      (model) => model.configured,
    ),
  ).toEqual([]);
});

test("G2: corrupt vault is visible and cannot silently overwrite the existing vault", async ({
  desktop,
}) => {
  await desktop.start();
  await desktop.configureKey();
  await desktop.stop();
  const vaultPath = path.join(desktop.userData, "vault.json");
  const corrupt = "{corrupt-vault-kept-for-recovery";
  fs.writeFileSync(vaultPath, corrupt);
  await desktop.start();
  const settings = await desktop.page.evaluate(() => window.epocanvas.settings.get());
  expect(settings.vaultStatus.persistentAvailable).toBe(false);
  expect(settings.vaultStatus.reason).toBeTruthy();
  await desktop.page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(desktop.page.getByText(/Persistent storage is unavailable\./)).toBeVisible();
  const result = await desktop.page.evaluate(async () => {
    try {
      return await window.epocanvas.settings.saveApiKey("openai", "sk-session-only-fixture-3579");
    } catch (error) {
      return { error: String(error) };
    }
  });
  expect("error" in result).toBe(true);
  await desktop.page.evaluate(() =>
    window.epocanvas.settings.saveApiKey("openai", "sk-session-only-fixture-3579", "session-only"),
  );
  expect((await desktop.page.evaluate(() => window.epocanvas.settings.get())).providers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ providerId: "openai", storage: "session-only" }),
    ]),
  );
  expect(fs.readFileSync(vaultPath, "utf8")).toBe(corrupt);
  await desktop.restart();
  expect((await desktop.page.evaluate(() => window.epocanvas.settings.get())).providers).toEqual(
    [],
  );
});
