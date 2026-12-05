// Imported by storage tests only. Never exported from the package entry point.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { CredentialCipherAdapter } from "./credential-vault.js";

export function createTestCipher(): CredentialCipherAdapter {
  const key = randomBytes(32);
  return {
    mode: "electron_safe_storage",
    async encrypt(plaintext, aad) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(aad));
      const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return { payload: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64") };
    },
    async decrypt(payload, aad) {
      const bytes = Buffer.from(payload, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(
        "utf8",
      );
    },
  };
}
