import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSafeStorageAdapter,
  DesktopCredentialVault,
  type CredentialCipherAdapter,
} from "./credential-vault.js";
import { createTestCipher } from "./test-cipher.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture(adapter: CredentialCipherAdapter = createTestCipher()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "epocanvas-credential-"));
  roots.push(root);
  const file = path.join(root, "vault.json");
  return { root, file, adapter, vault: new DesktopCredentialVault(file, adapter) };
}

describe("fail-closed desktop credential vault", () => {
  it("refuses persistence without the OS secure store and supports explicit session-only keys without a file", async () => {
    const adapter = createSafeStorageAdapter({
      isAsyncEncryptionAvailable: async () => false,
      encryptStringAsync: async () => {
        throw new Error("must not encrypt");
      },
      decryptStringAsync: async () => {
        throw new Error("must not decrypt");
      },
    });
    const { vault, file } = fixture(adapter);
    expect((await vault.getStatus()).persistentAvailable).toBe(false);
    await expect(vault.setKey("openai", "test-key-sensitive-value")).rejects.toThrow("unavailable");
    await vault.setKey("openai", "test-key-sensitive-value", "session-only");
    expect(await vault.getKey("openai")).toBe("test-key-sensitive-value");
    expect(fs.existsSync(file)).toBe(false);
    expect(await new DesktopCredentialVault(file, adapter).getKey("openai")).toBeNull();
  });

  it("preserves an unsafe Alpha credential and requires explicit reauthorization", async () => {
    const { vault, file } = fixture();
    const legacy = JSON.stringify({
      openai: {
        providerId: "openai",
        mode: "local_aes_fallback",
        payload: "old-ciphertext",
        iv: "old-iv",
        keyHint: "sk-x...1234",
        updatedAt: new Date().toISOString(),
      },
    });
    fs.writeFileSync(file, legacy);
    expect((await vault.getStatus()).state).toBe("reauthorization_required");
    await expect(vault.getKey("openai")).rejects.toThrow("reauthorization");
    expect(fs.readFileSync(file, "utf8")).toBe(legacy);
    await vault.setKey("openai", "replacement-key-12345");
    expect(await vault.getKey("openai")).toBe("replacement-key-12345");
  });

  it("keeps a malformed vault intact, reports a generic error and allows a non-persisted session", async () => {
    const { vault, file } = fixture();
    const malformed = '{"sensitive-bad-file-marker-123';
    fs.writeFileSync(file, malformed);
    const status = await vault.getStatus();
    expect(status.state).toBe("corrupt");
    expect(JSON.stringify(status)).not.toContain("sensitive-bad-file-marker");
    await expect(vault.setKey("openai", "replacement-key-12345")).rejects.toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe(malformed);
    await vault.setKey("openai", "session-key-12345", "session-only");
    expect(await vault.getKey("openai")).toBe("session-key-12345");
    expect(fs.readFileSync(file, "utf8")).toBe(malformed);
  });

  it("preserves the previous ciphertext when atomic replacement fails", async () => {
    const { vault, file } = fixture();
    await vault.setKey("openai", "original-key-12345");
    const before = fs.readFileSync(file, "utf8");
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("injected disk write error");
    });
    await expect(vault.setKey("openai", "replacement-key-12345")).rejects.toThrow("injected");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(await vault.getKey("openai")).toBe("original-key-12345");
    expect(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("reports a failed system decryption without exposing the error or replacing ciphertext", async () => {
    const cipher = createTestCipher();
    const { vault, file } = fixture({
      ...cipher,
      decrypt: async () => {
        throw new Error("sensitive-internal-error-marker");
      },
    });
    await vault.setKey("openai", "original-key-12345");
    const before = fs.readFileSync(file, "utf8");
    await expect(vault.getKey("openai")).rejects.toThrow("reauthorization");
    expect(vault.listHints()[0]?.available).toBe(false);
    expect((await vault.getStatus()).state).toBe("reauthorization_required");
    expect(JSON.stringify(vault.listHints())).not.toContain("sensitive-internal-error-marker");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("serializes concurrent persistent updates and replaces a session override after persistent save", async () => {
    const { vault, file, adapter } = fixture();
    await Promise.all([
      vault.setKey("openai", "openai-key-12345"),
      vault.setKey("anthropic", "anthropic-key-12345"),
    ]);
    const restarted = new DesktopCredentialVault(file, adapter);
    expect(await restarted.getKey("openai")).toBe("openai-key-12345");
    expect(await restarted.getKey("anthropic")).toBe("anthropic-key-12345");
    await vault.setKey("openai", "session-key-12345", "session-only");
    expect(vault.listHints().filter((hint) => hint.providerId === "openai")).toHaveLength(1);
    await vault.setKey("openai", "persistent-key-12345");
    expect(await vault.getKey("openai")).toBe("persistent-key-12345");
    expect(await vault.deleteKey("openai")).toBe(true);
    expect(await vault.getKey("openai")).toBeNull();
    expect(await restarted.getKey("anthropic")).toBe("anthropic-key-12345");
  });

  it("migrates old system ciphertext only after decryption succeeds and preserves it on refresh failure", async () => {
    const encrypted = vi.fn(async (value: string) => Buffer.from(`encrypted:${value}`));
    const decrypted = vi.fn(async () => ({ result: "actual-key-12345", shouldReEncrypt: true }));
    const adapter = createSafeStorageAdapter({
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptStringAsync: encrypted,
      decryptStringAsync: decrypted,
    });
    const { vault, file } = fixture(adapter);
    fs.writeFileSync(
      file,
      JSON.stringify({
        openai: {
          providerId: "openai",
          mode: "electron_safe_storage",
          payload: Buffer.from("old-ciphertext").toString("base64"),
          keyHint: "mask...2345",
          updatedAt: new Date().toISOString(),
        },
      }),
    );
    expect(await vault.getKey("openai")).toBe("actual-key-12345");
    expect(decrypted).toHaveBeenCalledTimes(1);
    expect(encrypted).toHaveBeenCalledWith("actual-key-12345");
    expect(fs.readFileSync(file, "utf8")).not.toContain("actual-key-12345");
    const before = fs.readFileSync(file, "utf8");
    encrypted.mockRejectedValueOnce(new Error("secure store refresh failed"));
    await expect(vault.getKey("openai")).rejects.toThrow("refresh failed");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
});
