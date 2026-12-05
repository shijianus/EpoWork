import { describe, expect, it } from "vitest";
import {
  assertTrustedIpcSender,
  createStreamingRedactor,
  isTrustedRendererUrl,
  rendererLocation,
} from "../../apps/desktop/electron/security.js";

describe("desktop IPC trust boundary", () => {
  const location = "file:///C:/Program%20Files/EpoCanvas/renderer/index.html";

  it("accepts only the exact renderer document, allowing hash navigation", () => {
    expect(isTrustedRendererUrl(`${location}#chat`, location)).toBe(true);
    for (const candidate of [
      "file:///C:/Users/Other/evil.html",
      `${location}?elevate=true`,
      "https://example.com/",
      "javascript:alert(1)",
      "data:text/html,hello",
      "not-a-url",
    ]) {
      expect(isTrustedRendererUrl(candidate, location)).toBe(false);
    }
  });

  it("rejects origin prefix confusion and remote development origins", () => {
    const dev = rendererLocation("ignored", "http://localhost:5173/");
    expect(isTrustedRendererUrl("http://localhost:5173.evil.example/", dev)).toBe(false);
    expect(isTrustedRendererUrl("http://localhost:51730/", dev)).toBe(false);
    expect(isTrustedRendererUrl("http://localhost:5173/untrusted.html", dev)).toBe(false);
    expect(() => rendererLocation("ignored", "https://example.com/")).toThrow();
    expect(() => rendererLocation("ignored", "http://localhost.evil.example/")).toThrow();
    expect(() => rendererLocation("ignored", "http://user:pass@localhost:5173/")).toThrow();
  });

  it("does not disclose a configured key split across streaming deltas", () => {
    const secret = "credential-test-value-987654";
    const filter = createStreamingRedactor(new Set([secret]), (value) =>
      value.split(secret).join("[REDACTED]"),
    );
    let displayed = "";
    for (const chunk of ["Reply: creden", "tial-test-", "value-987654", " done"]) {
      displayed += filter(chunk);
      expect(displayed).not.toContain(secret);
    }
    displayed += filter("", true);
    expect(displayed).toBe("Reply: [REDACTED] done");
  });

  it("binds every invocation to the owning window and its top frame", () => {
    const mainFrame = { url: location };
    const webContents = { mainFrame };
    const owner = { webContents };
    expect(() =>
      assertTrustedIpcSender({ sender: webContents, senderFrame: mainFrame }, owner, location),
    ).not.toThrow();
    for (const event of [
      { sender: { mainFrame }, senderFrame: mainFrame },
      { sender: webContents, senderFrame: { url: location } },
      { sender: webContents, senderFrame: { url: "https://evil.example/" } },
      { sender: webContents, senderFrame: null },
    ]) {
      expect(() => assertTrustedIpcSender(event, owner, location)).toThrow("Unauthorized");
    }
    expect(() =>
      assertTrustedIpcSender({ sender: webContents, senderFrame: mainFrame }, null, location),
    ).toThrow("Unauthorized");
  });
});
