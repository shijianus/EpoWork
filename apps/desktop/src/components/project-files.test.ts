import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEditorFile } from "./project-files.js";

function snapshot(bytes: Buffer) {
  vi.stubGlobal("window", {
    epocanvas: {
      projects: {
        readFile: vi.fn().mockResolvedValue({
          content: bytes.toString("utf8"),
          revision: createHash("sha256").update(bytes).digest("hex"),
        }),
      },
    },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("project text editor byte preservation", () => {
  it("accepts exact UTF-8 source including Chinese, BOM, CRLF and replacement characters", async () => {
    const content = "\ufeff中文 source �\r\nnext line\r\n";
    snapshot(Buffer.from(content));
    expect((await readEditorFile("project", "中文 file.ts")).content).toBe(content);
  });

  it("refuses invalid UTF-8 even when it decodes to a plausible text buffer", async () => {
    snapshot(Buffer.from([0x61, 0xff, 0x62]));
    await expect(readEditorFile("project", "legacy.txt")).rejects.toThrow("not valid UTF-8");
  });

  it.each(["first\r\nsecond\n", "first\rsecond\r"])(
    "refuses line endings that would change during editing (%j)",
    async (content) => {
      snapshot(Buffer.from(content));
      await expect(readEditorFile("project", "mixed.txt")).rejects.toThrow("external editor");
    },
  );

  it("refuses binary NUL bytes even when their UTF-8 hash matches", async () => {
    snapshot(Buffer.from("binary\0contents"));
    await expect(readEditorFile("project", "binary.dat")).rejects.toThrow("binary");
  });
});
