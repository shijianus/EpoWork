import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test, expect } from "./fixtures/desktop";

test("G1: main-frame bridge rejects invalid IPC without side effects or secret leakage", async ({
  desktop,
}) => {
  await desktop.start();
  const before = await desktop.page.evaluate(() => window.epocanvas.projects.list());
  const failures = await desktop.page.evaluate(async () => {
    const attempts = [
      () => window.epocanvas.settings.saveApiKey("invalid" as "openai", "sk-invalid-payload-1234"),
      () => window.epocanvas.settings.saveApiKey("openai", "short"),
      () => window.epocanvas.projects.create({ name: "", rootPath: "", template: "blank" }),
      () => window.epocanvas.projects.readFile("", "../escape"),
      () => window.epocanvas.work.approve("", "yes" as "reject"),
      () => window.epocanvas.chat.sendMessage({ conversationId: "", prompt: "" }),
    ];
    return Promise.all(
      attempts.map(async (attempt) => {
        try {
          await attempt();
          return { rejected: false, error: "" };
        } catch (error) {
          return { rejected: true, error: String(error) };
        }
      }),
    );
  });
  for (const result of failures) {
    expect(result.rejected).toBe(true);
    expect(result.error).not.toContain("sk-invalid-payload-1234");
  }
  expect(await desktop.page.evaluate(() => window.epocanvas.projects.list())).toEqual(before);
  expect((await desktop.page.evaluate(() => window.epocanvas.settings.get())).providers).toEqual(
    [],
  );
});

test("G1: untrusted file/data windows cannot invoke privileged IPC using a real sandboxed preload", async ({
  desktop,
}) => {
  await desktop.start();
  // This attacking preload exists only in the temporary test directory. It is never packaged.
  const preload = path.join(desktop.root, "attacker-preload.cjs");
  fs.writeFileSync(
    preload,
    `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('attackProbe', async () => {
  const calls = ['app:getInfo', 'settings:get', 'projects:list'];
  return Promise.all(calls.map(async channel => {
    try { await ipcRenderer.invoke(channel); return { channel, rejected: false }; }
    catch (error) { return { channel, rejected: true, error: String(error) }; }
  }));
});`,
  );
  const hostile = path.join(desktop.root, "untrusted 页面.html");
  fs.writeFileSync(hostile, "<!doctype html><title>Untrusted source</title>");
  for (const url of [pathToFileURL(hostile).href, "data:text/html,<title>Untrusted data</title>"]) {
    const results = await desktop.app.evaluate(
      async ({ BrowserWindow }, input) => {
        const attacker = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            preload: input.preload,
          },
        });
        try {
          await attacker.loadURL(input.url);
          return await attacker.webContents.executeJavaScript("window.attackProbe()");
        } finally {
          attacker.destroy();
        }
      },
      { preload, url },
    );
    expect(results).toHaveLength(3);
    for (const result of results) {
      expect(result.rejected).toBe(true);
      expect(result.error).toMatch(/untrusted|unauthori[sz]ed|sender|forbidden|source/i);
    }
  }
});

test("G1: child frames have no bridge, CSP blocks script execution and external connections", async ({
  desktop,
}) => {
  await desktop.start();
  const csp = await desktop.page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute("content");
  expect(csp).toContain("connect-src 'none'");
  expect(csp).toContain("frame-src 'none'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).not.toContain("'unsafe-eval'");
  expect(
    csp?.split(";").find((directive) => directive.trim().startsWith("script-src")),
  ).not.toContain("'unsafe-inline'");
  const result = await desktop.page.evaluate(async () => {
    const violations: string[] = [];
    document.addEventListener("securitypolicyviolation", (event) =>
      violations.push(event.violatedDirective),
    );
    const script = document.createElement("script");
    script.textContent = "window.__xssExecuted = true";
    document.body.append(script);
    const image = document.createElement("img");
    image.setAttribute("onerror", "window.__xssExecuted = true");
    image.src = "data:image/png,invalid";
    document.body.append(image);
    const iframe = document.createElement("iframe");
    iframe.src = "about:blank";
    document.body.append(iframe);
    const connection = await fetch("http://127.0.0.1:1/should-be-csp-blocked").then(
      () => false,
      () => true,
    );
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    let frameBridge = false;
    try {
      frameBridge = Boolean(
        (iframe.contentWindow as unknown as { epocanvas?: unknown })?.epocanvas,
      );
    } catch {
      /* A blocked/opaque child is not privileged. */
    }
    return {
      executed: Boolean((window as unknown as { __xssExecuted?: boolean }).__xssExecuted),
      frameBridge,
      connection,
      violations,
    };
  });
  expect(result.executed).toBe(false);
  expect(result.frameBridge).toBe(false);
  expect(result.connection).toBe(true);
  expect(result.violations).toEqual(
    expect.arrayContaining([expect.stringMatching(/^script-src/), "connect-src"]),
  );
});

test("G1: renderer-initiated file and remote navigation and popups are denied", async ({
  desktop,
}) => {
  await desktop.start();
  const hostile = path.join(desktop.root, "blocked-navigation.html");
  fs.writeFileSync(hostile, "<!doctype html><title>Navigation escaped</title>");
  const initialUrl = desktop.page.url();
  for (const destination of [pathToFileURL(hostile).href, "https://example.invalid/escape"]) {
    // Observe the real will-navigate event; do not make programmatic loadURL a security test.
    await desktop.app.evaluate(({ BrowserWindow }) => {
      const webContents = BrowserWindow.getAllWindows()[0]!.webContents;
      (globalThis as unknown as { navigationProbe: Promise<boolean> }).navigationProbe =
        new Promise((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("No renderer navigation attempt was observed")),
            5000,
          );
          webContents.once("will-frame-navigate", (event) => {
            clearTimeout(timeout);
            queueMicrotask(() => resolve(event.defaultPrevented));
          });
        });
    });
    await desktop.page.evaluate((href) => {
      const anchor = document.createElement("a");
      anchor.href = href;
      document.body.append(anchor);
      anchor.click();
    }, destination);
    const prevented = await desktop.app.evaluate(
      async () => (globalThis as unknown as { navigationProbe: Promise<boolean> }).navigationProbe,
    );
    expect(prevented).toBe(true);
    expect(desktop.page.url()).toBe(initialUrl);
  }
  const popups = await desktop.page.evaluate(() => window.open("https://example.invalid/popup"));
  expect(popups).toBeNull();
  expect(desktop.app.windows()).toHaveLength(1);
});
