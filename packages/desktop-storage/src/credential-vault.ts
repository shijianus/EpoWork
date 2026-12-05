import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProviderId } from "@ai-workspace/contracts";
import { maskSecret } from "@ai-workspace/shared";

export type VaultStorage = "persistent" | "session-only";
export type VaultState =
  "empty" | "ready" | "secure_store_unavailable" | "corrupt" | "reauthorization_required";

export interface VaultStatus {
  state: VaultState;
  persistentAvailable: boolean;
  backend: string;
  reason?: string;
  error?: string;
  legacyProviders: ProviderId[];
  unsafeProviders: ProviderId[];
}

export interface VaultHint {
  providerId: ProviderId;
  keyHint: string;
  mode: "electron_safe_storage" | "session_memory" | "local_aes_fallback";
  storage: VaultStorage;
  available: boolean;
  status: "available" | "reauthorization_required" | "corrupt";
  updatedAt: string;
  error?: string;
}

export interface CredentialCipherAdapter {
  readonly mode: "electron_safe_storage" | "session_memory";
  readonly backend?: string;
  /** Throws when the system secure store is unavailable. */
  ensureAvailable?(): Promise<void>;
  encrypt(plaintext: string, aad: string): Promise<{ payload: string; iv?: string }>;
  decrypt(
    payload: string,
    aad: string,
    iv?: string,
  ): Promise<{ plaintext: string; shouldReEncrypt?: boolean } | string>;
}

/** The async safeStorage surface available in Electron 45+. */
export interface AsyncSafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  getSelectedStorageBackend?(): string;
}

export class SecureStoreUnavailableError extends Error {
  constructor(message = "Electron safeStorage is unavailable") {
    super(message);
    this.name = "SecureStoreUnavailableError";
  }
}

export class VaultCorruptError extends Error {
  constructor(message = "Credential vault is corrupt and was not modified") {
    super(message);
    this.name = "VaultCorruptError";
  }
}

export class ReauthorizationRequiredError extends Error {
  readonly providerId: ProviderId;

  constructor(providerId: ProviderId) {
    super(`Provider ${providerId} requires reauthorization before it can be used`);
    this.name = "ReauthorizationRequiredError";
    this.providerId = providerId;
  }
}

/**
 * Creates the production credential cipher. It intentionally has no software
 * encryption fallback: persistent credentials are usable only through the
 * operating system's async safeStorage implementation.
 */
export function createSafeStorageAdapter(
  safeStorage: AsyncSafeStorageLike,
): CredentialCipherAdapter {
  return {
    mode: "electron_safe_storage",
    backend: "system safeStorage",
    async ensureAvailable() {
      let available = false;
      try {
        available = await safeStorage.isAsyncEncryptionAvailable();
      } catch (error) {
        throw new SecureStoreUnavailableError(
          error instanceof Error ? error.message : "safeStorage availability check failed",
        );
      }
      if (!available) throw new SecureStoreUnavailableError();
      if (process.platform === "linux") {
        const backend = safeStorage.getSelectedStorageBackend?.();
        if (!backend || backend === "basic_text" || backend === "unknown")
          throw new SecureStoreUnavailableError(
            "A protected Linux secret store is required; basic_text storage is refused.",
          );
      }
    },
    async encrypt(plaintext) {
      const encrypted = await safeStorage.encryptStringAsync(plaintext);
      return { payload: encrypted.toString("base64") };
    },
    async decrypt(payload) {
      const encrypted = Buffer.from(payload, "base64");
      const first = await safeStorage.decryptStringAsync(encrypted);
      return { plaintext: first.result, shouldReEncrypt: first.shouldReEncrypt };
    },
  };
}

interface VaultEntry {
  providerId: ProviderId;
  mode: "electron_safe_storage" | "local_aes_fallback";
  payload: string;
  iv?: string;
  keyHint: string;
  updatedAt: string;
}

type VaultFileMap = Partial<Record<ProviderId, VaultEntry>>;
type SessionEntry = { key: string; keyHint: string; updatedAt: string };

const PROVIDERS: readonly ProviderId[] = ["openai", "anthropic", "google"];
const UNSAFE_MODE = "local_aes_fallback";

function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDERS as readonly string[]).includes(value);
}

function isVaultEntry(value: unknown, providerId: ProviderId): value is VaultEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<VaultEntry>;
  // Entries without mode are historical safeStorage entries from the first
  // desktop implementation. They are normalized as safeStorage below.
  const mode = entry.mode ?? "electron_safe_storage";
  return (
    entry.providerId === providerId &&
    (mode === "electron_safe_storage" || mode === UNSAFE_MODE) &&
    typeof entry.payload === "string" &&
    entry.payload.length > 0 &&
    typeof entry.keyHint === "string" &&
    typeof entry.updatedAt === "string" &&
    (entry.iv === undefined || typeof entry.iv === "string")
  );
}

function normalizeEntry(providerId: ProviderId, value: unknown): VaultEntry | null {
  if (!isVaultEntry(value, providerId)) return null;
  const entry = value as VaultEntry;
  return {
    providerId,
    mode: entry.mode ?? "electron_safe_storage",
    payload: entry.payload,
    ...(entry.iv ? { iv: entry.iv } : {}),
    keyHint: entry.keyHint,
    updatedAt: entry.updatedAt,
  };
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A local encrypted vault for BYOK provider keys.
 *
 * The constructor never throws for malformed/missing files so Settings can
 * render a repair state. Persistent reads/writes still fail closed, and the
 * original corrupt or legacy file is never overwritten automatically.
 */
export class DesktopCredentialVault {
  private readonly sessionKeys = new Map<ProviderId, SessionEntry>();
  private readonly providerErrors = new Map<ProviderId, string>();
  private corruptReason: string | undefined;
  private cachedEntries: VaultFileMap = {};

  constructor(
    private readonly vaultPath: string,
    private readonly adapter: CredentialCipherAdapter,
  ) {
    this.loadFile();
  }

  get mode(): CredentialCipherAdapter["mode"] {
    return this.adapter.mode;
  }

  private loadFile(): void {
    if (!fs.existsSync(this.vaultPath)) {
      this.cachedEntries = {};
      return;
    }
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.vaultPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("vault root must be an object");
      }
      const entries: VaultFileMap = {};
      for (const [rawProviderId, value] of Object.entries(parsed)) {
        if (!isProviderId(rawProviderId) || !normalizeEntry(rawProviderId, value)) {
          throw new Error(`invalid vault entry for ${rawProviderId}`);
        }
        entries[rawProviderId] = normalizeEntry(rawProviderId, value) as VaultEntry;
      }
      this.cachedEntries = entries;
      this.corruptReason = undefined;
    } catch {
      this.cachedEntries = {};
      this.corruptReason =
        "The credential file is unreadable or malformed. It was preserved and must be repaired or restored before persistent changes.";
    }
  }

  private readAll(): VaultFileMap {
    // Reload on every operation so an external restore/update is observed,
    // while retaining the corrupt marker and never treating invalid JSON as {}.
    this.loadFile();
    if (this.corruptReason) throw new VaultCorruptError(this.corruptReason);
    return { ...this.cachedEntries };
  }

  private writeAll(data: VaultFileMap): void {
    if (this.corruptReason) throw new VaultCorruptError(this.corruptReason);
    fs.mkdirSync(path.dirname(this.vaultPath), { recursive: true });
    const temporaryPath = `${this.vaultPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(temporaryPath, "wx", 0o600);
      const bytes = Buffer.from(JSON.stringify(data, null, 2) + "\n", "utf8");
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      fs.renameSync(temporaryPath, this.vaultPath);
      try {
        fs.chmodSync(this.vaultPath, 0o600);
      } catch {
        // Windows does not expose POSIX mode bits consistently; rename was
        // already atomic and the file was created with restrictive mode.
      }
      this.cachedEntries = { ...data };
    } catch (error) {
      if (descriptor !== undefined) {
        try {
          fs.closeSync(descriptor);
        } catch {
          // Preserve the original write error.
        }
      }
      // A failed write must not remove or replace the previous vault. A
      // best-effort cleanup of only our newly-created temporary file is safe.
      try {
        if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
      } catch {
        // Do not hide the write failure or touch the original vault.
      }
      throw error;
    }
  }

  private unsafeProviders(entries: VaultFileMap): ProviderId[] {
    return Object.values(entries)
      .filter((entry): entry is VaultEntry => Boolean(entry) && entry.mode === UNSAFE_MODE)
      .map((entry) => entry.providerId);
  }

  private async ensurePersistentAvailable(): Promise<void> {
    if (!this.adapter.ensureAvailable) return;
    await this.adapter.ensureAvailable();
  }

  async getStatus(): Promise<VaultStatus> {
    this.loadFile();
    const unsafeProviders = this.unsafeProviders(this.cachedEntries);
    if (this.corruptReason) {
      return {
        state: "corrupt",
        persistentAvailable: false,
        backend: this.adapter.backend ?? "unknown",
        reason: this.corruptReason,
        error: this.corruptReason,
        legacyProviders: [],
        unsafeProviders,
      };
    }

    let persistentAvailable = true;
    let reason: string | undefined;
    try {
      await this.ensurePersistentAvailable();
    } catch (error) {
      persistentAvailable = false;
      reason = asErrorMessage(error);
    }

    const hasPersistentEntries = Object.keys(this.cachedEntries).length > 0;
    let state: VaultState = hasPersistentEntries || this.sessionKeys.size > 0 ? "ready" : "empty";
    if (!persistentAvailable) state = "secure_store_unavailable";
    if (unsafeProviders.length > 0 || this.providerErrors.size > 0)
      state = "reauthorization_required";
    return {
      state,
      persistentAvailable,
      backend: this.adapter.backend ?? "unknown",
      ...(reason ? { reason, error: reason } : {}),
      legacyProviders: [],
      unsafeProviders,
    };
  }

  async setKey(
    providerId: ProviderId,
    apiKey: string,
    storage: VaultStorage = "persistent",
  ): Promise<{
    providerId: ProviderId;
    keyHint: string;
    mode: CredentialCipherAdapter["mode"];
    storage: VaultStorage;
    status: "available";
    updatedAt: string;
  }> {
    const trimmed = apiKey.trim();
    if (!trimmed) throw new Error("API key cannot be empty");
    const now = new Date().toISOString();
    const keyHint = maskSecret(trimmed);

    if (storage === "session-only") {
      this.sessionKeys.set(providerId, { key: trimmed, keyHint, updatedAt: now });
      return {
        providerId,
        keyHint,
        mode: "session_memory",
        storage,
        status: "available",
        updatedAt: now,
      };
    }

    this.readAll();
    await this.ensurePersistentAvailable();
    const encrypted = await this.adapter.encrypt(trimmed, `desktop:${providerId}`);
    const all = this.readAll();
    all[providerId] = {
      providerId,
      mode: "electron_safe_storage",
      payload: encrypted.payload,
      ...(encrypted.iv ? { iv: encrypted.iv } : {}),
      keyHint,
      updatedAt: now,
    };
    this.writeAll(all);
    this.sessionKeys.delete(providerId);
    this.providerErrors.delete(providerId);
    return {
      providerId,
      keyHint,
      mode: "electron_safe_storage",
      storage,
      status: "available",
      updatedAt: now,
    };
  }

  async getKey(providerId: ProviderId): Promise<string | null> {
    const session = this.sessionKeys.get(providerId);
    if (session) return session.key;
    const all = this.readAll();
    const entry = all[providerId];
    if (!entry) return null;
    if (entry.mode === UNSAFE_MODE) throw new ReauthorizationRequiredError(providerId);
    await this.ensurePersistentAvailable();
    let decrypted: Awaited<ReturnType<CredentialCipherAdapter["decrypt"]>>;
    try {
      decrypted = await this.adapter.decrypt(entry.payload, `desktop:${providerId}`, entry.iv);
      this.providerErrors.delete(providerId);
    } catch {
      this.providerErrors.set(
        providerId,
        "The system could not decrypt this credential. The file was preserved; reauthorize or restore it with the original user profile.",
      );
      throw new ReauthorizationRequiredError(providerId);
    }
    const result = typeof decrypted === "string" ? decrypted : decrypted.plaintext;
    if (typeof decrypted !== "string" && decrypted.shouldReEncrypt) {
      // Re-encryption is best-effort only after successful decryption. Failure
      // leaves the old safeStorage ciphertext intact and is surfaced on the
      // next status/read rather than deleting the existing value.
      const refreshed = await this.adapter.encrypt(result, `desktop:${providerId}`);
      const latest = this.readAll();
      if (latest[providerId]?.payload === entry.payload)
        this.writeAll({
          ...latest,
          [providerId]: {
            ...entry,
            mode: "electron_safe_storage",
            payload: refreshed.payload,
            ...(refreshed.iv ? { iv: refreshed.iv } : {}),
            updatedAt: new Date().toISOString(),
          },
        });
    }
    return result;
  }

  async deleteKey(providerId: ProviderId): Promise<boolean> {
    const hadSession = this.sessionKeys.has(providerId);
    const all = this.readAll();
    const hadPersistent = Boolean(all[providerId]);
    if (hadPersistent) {
      delete all[providerId];
      this.writeAll(all);
    }
    this.sessionKeys.delete(providerId);
    return hadSession || hadPersistent;
  }

  listHints(): VaultHint[] {
    if (this.corruptReason) {
      return Array.from(this.sessionKeys.entries()).map(([providerId, entry]) => ({
        providerId,
        keyHint: entry.keyHint,
        mode: "session_memory",
        storage: "session-only",
        available: true,
        status: "available",
        updatedAt: entry.updatedAt,
      }));
    }
    const hints: VaultHint[] = Object.values(this.cachedEntries)
      .filter(
        (entry): entry is VaultEntry => Boolean(entry) && !this.sessionKeys.has(entry.providerId),
      )
      .map((entry) => {
        const unsafe = entry.mode === UNSAFE_MODE || this.providerErrors.has(entry.providerId);
        return {
          providerId: entry.providerId,
          keyHint: entry.keyHint,
          mode: entry.mode,
          storage: "persistent",
          available: !unsafe,
          status: unsafe ? "reauthorization_required" : "available",
          updatedAt: entry.updatedAt,
          ...(unsafe
            ? { error: "Historical software-encrypted entry requires reauthorization" }
            : {}),
        };
      });
    for (const [providerId, entry] of this.sessionKeys) {
      hints.push({
        providerId,
        keyHint: entry.keyHint,
        mode: "session_memory",
        storage: "session-only",
        available: true,
        status: "available",
        updatedAt: entry.updatedAt,
      });
    }
    return hints;
  }
}

export type { VaultEntry, VaultFileMap };
export const HISTORICAL_UNSAFE_VAULT_MODE = UNSAFE_MODE;
