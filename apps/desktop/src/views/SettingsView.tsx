import { AcceptanceSettings } from "../components/AcceptanceSettings.js";
import { errorText } from "../errors.js";
import type { ProviderId } from "@ai-workspace/contracts";
import { Badge, Button, Card, Input } from "@ai-workspace/ui";
import { KeyRound, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ErrorNotice, Modal, type DesktopModel, type Theme } from "../components/DesktopUI.js";

const PROVIDERS: Array<{ id: ProviderId; label: string }> = [
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Anthropic" },
  { id: "google", label: "Google Gemini" },
];
type SettingsData = Awaited<ReturnType<Window["epocanvas"]["settings"]["get"]>>;
type Info = Awaited<ReturnType<Window["epocanvas"]["getInfo"]>>;

export function SettingsView({
  onUpdated,
  theme,
  onThemeChange,
  active,
}: {
  onUpdated: () => void;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  active: boolean;
}) {
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [models, setModels] = useState<DesktopModel[]>([]);
  const [drafts, setDrafts] = useState<Record<ProviderId, string>>({
    openai: "",
    anthropic: "",
    google: "",
  });
  const [storage, setStorage] = useState<Record<ProviderId, "persistent" | "session-only">>({
    openai: "session-only",
    anthropic: "session-only",
    google: "session-only",
  });
  const [providerId, setProviderId] = useState<ProviderId>("openai");
  const [modelId, setModelId] = useState("");
  const [temperature, setTemperature] = useState("");
  const [reasoning, setReasoning] = useState<"" | "low" | "medium" | "high">("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [confirmation, setConfirmation] = useState<{
    providerId: ProviderId;
    action: "replace" | "delete";
  } | null>(null);
  const selectedModel = models.find(
    (model) => model.id === modelId && model.providerId === providerId,
  );
  const load = useCallback(
    () =>
      Promise.all([
        window.epocanvas.getInfo(),
        window.epocanvas.settings.get(),
        window.epocanvas.chat.models(),
      ])
        .then(([nextInfo, nextSettings, nextModels]) => {
          setInfo(nextInfo);
          setSettings(nextSettings);
          setModels(nextModels.models);
          setProviderId(nextSettings.modelPreferences.defaultProviderId);
          setModelId(nextSettings.modelPreferences.defaultModelId);
          setTemperature(
            nextSettings.modelPreferences.temperature == null
              ? ""
              : String(nextSettings.modelPreferences.temperature),
          );
          setReasoning(nextSettings.modelPreferences.reasoningEffort ?? "");
        })
        .catch((reason: unknown) => setError(errorText(reason))),
    [],
  );
  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  const saveKey = async (id: ProviderId) => {
    setBusy(id);
    setError(null);
    setStatus("");
    try {
      await window.epocanvas.settings.saveApiKey(id, drafts[id].trim(), storage[id]);
      setDrafts((previous) => ({ ...previous, [id]: "" }));
      setConfirmation(null);
      await load();
      onUpdated();
      setStatus(
        `${id} key ${storage[id] === "persistent" ? "saved in the encrypted local vault" : "available for this app session only"}. No provider request was made.`,
      );
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(null);
    }
  };
  const deleteKey = async (id: ProviderId) => {
    setBusy(id);
    setError(null);
    setStatus("");
    try {
      await window.epocanvas.settings.deleteApiKey(id);
      setDrafts((previous) => ({ ...previous, [id]: "" }));
      setConfirmation(null);
      await load();
      onUpdated();
      setStatus(
        `${id} key removed from this app. Revoke it separately in your provider account if needed.`,
      );
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(null);
    }
  };
  const savePreferences = async () => {
    if (!selectedModel) return;
    setBusy("preferences");
    setError(null);
    setStatus("");
    try {
      await window.epocanvas.settings.saveModelPreferences({
        defaultProviderId: providerId,
        defaultModelId: modelId,
        temperature:
          selectedModel.supportsTemperature && temperature !== "" ? Number(temperature) : null,
        reasoningEffort:
          selectedModel.capabilities.reasoningControl && reasoning ? reasoning : null,
      });
      const result = await window.epocanvas.settings.get();
      if (
        result.modelPreferences.defaultModelId !== modelId ||
        result.modelPreferences.defaultProviderId !== providerId
      )
        throw new Error(
          "Saved preferences did not match the requested model. Reload and try again.",
        );
      setSettings(result);
      onUpdated();
      setStatus("Default model and supported parameters saved locally.");
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(null);
    }
  };

  const maintainData = async (operation: "backup" | "restore") => {
    setBusy(operation);
    setError(null);
    setStatus("");
    try {
      if (operation === "backup") {
        const result = await window.epocanvas.settings.backupData();
        if (!result.canceled)
          setStatus(
            `Backup verified: ${result.path}\nManifest: ${result.manifestPath}\nSHA256: ${result.sha256}\n${result.bytes} bytes. ${result.scope}`,
          );
      } else {
        const result = await window.epocanvas.settings.restoreData();
        if (!result.canceled)
          setStatus(
            `Backup restored and verified in ${result.dataDirectory}. The active data directory is unchanged; original data is preserved. Provider keys require reauthorization. SHA256: ${result.sha256}`,
          );
      }
    } catch (reason) {
      setError(
        `${errorText(reason)} Original application data was preserved. Check free disk space and folder permissions, then choose a new destination.`,
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="mx-auto max-w-3xl space-y-5">
        <div className="flex items-center justify-between">
          <h1 className="text-lg font-semibold">Settings</h1>
          <Button
            variant="ghost"
            size="sm"
            disabled={!!busy}
            onClick={() => {
              setError(null);
              void load();
            }}
          >
            <RefreshCw size={14} />
            Reload local settings
          </Button>
        </div>
        <ErrorNotice message={error} onRetry={() => void load()} />
        {status && (
          <p role="status" className="rounded-lg border border-[var(--border)] p-3 text-xs">
            {status}
          </p>
        )}
        <Card className="p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="flex items-center gap-2 text-base font-semibold">
                <KeyRound size={16} className="text-[var(--accent)]" />
                API Key Vault
              </h2>
              <p className="mt-1 text-xs text-[var(--fg-muted)]">
                Choose encrypted persistent storage or memory for this app session. Keys pass
                through this form to the main process; saved secrets are never returned to the UI.
              </p>
            </div>
            <Badge tone={settings?.vaultStatus.persistentAvailable ? "success" : "warning"}>
              <ShieldCheck size={12} />
              {settings?.vaultStatus.backend ?? "Loading security status"}
            </Badge>
          </div>
          {settings && (
            <p className="mt-3 text-xs text-[var(--fg-muted)]">
              {settings.vaultStatus.persistentAvailable
                ? "Encrypted persistent storage is available on this device."
                : "Persistent storage is unavailable. Use session-only storage or resolve the OS vault issue."}{" "}
              {settings.vaultStatus.reason}
            </p>
          )}
          <div className="mt-4 space-y-3">
            {PROVIDERS.map(({ id, label }) => {
              const saved = settings?.providers.find((provider) => provider.providerId === id);
              const unavailable = saved?.available === false;
              const connection =
                settings?.connections.find(
                  (item) =>
                    item.providerId === id &&
                    item.modelId ===
                      (id === providerId ? modelId : settings.modelPreferences.defaultModelId),
                ) ??
                settings?.connections.find(
                  (item) => item.providerId === id && item.state !== "CONNECTION_NOT_VERIFIED",
                );
              return (
                <div
                  key={id}
                  className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] p-3.5"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{label}</span>
                    <Badge tone={unavailable ? "danger" : "neutral"}>
                      {unavailable
                        ? "Reauthorization required"
                        : saved
                          ? `KEY_SAVED · ${saved.keyHint}`
                          : "Not configured"}
                    </Badge>
                    {saved && (
                      <Badge tone={connection?.state === "CONNECTION_OK" ? "success" : "warning"}>
                        {connection?.state ?? "CONNECTION_NOT_VERIFIED"}
                        {connection ? ` · ${connection.modelId}` : ""}
                      </Badge>
                    )}
                    {connection?.message && (
                      <p role="alert" className="text-xs text-[var(--danger)]">
                        {connection.message}
                      </p>
                    )}
                    {saved && (
                      <Badge tone="neutral">
                        {saved.storage === "session-only"
                          ? "Session only"
                          : saved.storage === "persistent"
                            ? "Persistent"
                            : saved.mode}
                      </Badge>
                    )}
                  </div>
                  {saved?.error && (
                    <p role="alert" className="text-xs text-[var(--danger)]">
                      {saved.error} Paste a replacement key below or delete this entry.
                    </p>
                  )}
                  <Input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`${label} API key`}
                    placeholder={
                      saved ? "Paste a replacement key to reauthorize…" : `Paste ${label} API key…`
                    }
                    value={drafts[id]}
                    onChange={(event) =>
                      setDrafts((previous) => ({ ...previous, [id]: event.target.value }))
                    }
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-xs text-[var(--fg-muted)]">
                      Save scope
                      <select
                        aria-label={`${label} key storage`}
                        value={storage[id]}
                        disabled={!!busy || !settings}
                        onChange={(event) =>
                          setStorage((previous) => ({
                            ...previous,
                            [id]: event.target.value as "persistent" | "session-only",
                          }))
                        }
                      >
                        <option value="session-only">Session only — cleared when app exits</option>
                        <option
                          value="persistent"
                          disabled={!settings?.vaultStatus.persistentAvailable}
                        >
                          Persistent — encrypted on this device
                        </option>
                      </select>
                    </label>
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        disabled={
                          !!busy ||
                          !settings ||
                          drafts[id].trim().length < 8 ||
                          (storage[id] === "persistent" &&
                            !settings.vaultStatus.persistentAvailable)
                        }
                        loading={busy === id}
                        onClick={() =>
                          saved
                            ? setConfirmation({ providerId: id, action: "replace" })
                            : void saveKey(id)
                        }
                      >
                        {saved ? (unavailable ? "Reauthorize" : "Replace") : "Save"}
                      </Button>
                      {saved && (
                        <Button
                          size="sm"
                          variant="danger"
                          aria-label={`Delete ${label} key`}
                          disabled={!!busy}
                          onClick={() => setConfirmation({ providerId: id, action: "delete" })}
                        >
                          <Trash2 size={14} />
                        </Button>
                      )}
                    </div>
                  </div>
                  {saved && (
                    <p className="text-[11px] text-[var(--fg-subtle)]">
                      Updated {new Date(saved.updatedAt).toLocaleString()}. Stored status does not
                      verify provider access or remaining credit.
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          <p className="mt-3 text-xs text-[var(--fg-muted)]">
            No automatic connection test or paid model request runs when you save or reload
            settings. Environment-provided keys, when present, are managed outside this form.
          </p>
        </Card>
        <AcceptanceSettings
          models={models}
          settings={settings}
          onUpdated={() => {
            void load();
            onUpdated();
          }}
        />
        <Card className="space-y-3 p-5">
          <h2 className="text-base font-semibold">Default model & parameters</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="field-label">
              Default Provider
              <select
                aria-label="Default Provider"
                value={providerId}
                disabled={!settings || !!busy}
                onChange={(event) => {
                  const id = event.target.value as ProviderId;
                  setProviderId(id);
                  setModelId(models.find((model) => model.providerId === id)?.id ?? "");
                  setTemperature("");
                  setReasoning("");
                }}
              >
                {PROVIDERS.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field-label">
              Default Model
              <select
                aria-label="Default Model"
                value={modelId}
                disabled={!settings || !!busy}
                onChange={(event) => {
                  setModelId(event.target.value);
                  setTemperature("");
                  setReasoning("");
                }}
              >
                {models
                  .filter((model) => model.providerId === providerId)
                  .map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.displayName}
                    </option>
                  ))}
              </select>
            </label>
            <Input
              label="Temperature (blank uses provider default)"
              type="number"
              min={0}
              max={2}
              step={0.1}
              disabled={!selectedModel?.supportsTemperature || !!busy}
              value={selectedModel?.supportsTemperature ? temperature : ""}
              onChange={(event) => setTemperature(event.target.value)}
            />
            <label className="field-label">
              Reasoning effort
              <select
                aria-label="Reasoning effort"
                disabled={!selectedModel?.capabilities.reasoningControl || !!busy}
                value={selectedModel?.capabilities.reasoningControl ? reasoning : ""}
                onChange={(event) => setReasoning(event.target.value as typeof reasoning)}
              >
                <option value="">Provider default</option>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
              </select>
            </label>
          </div>
          <p className="text-xs text-[var(--fg-muted)]">
            Only supported parameters are sent. Attachments and web search are not available in
            Desktop.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={
                !!busy ||
                !selectedModel ||
                !settings?.providers.some(
                  (item) => item.providerId === providerId && item.available,
                )
              }
              loading={busy === "connection"}
              onClick={() => {
                setBusy("connection");
                setError(null);
                setStatus("");
                void window.epocanvas.settings
                  .testConnection(providerId, modelId)
                  .then((result) => {
                    setStatus(result.message);
                    return load();
                  })
                  .then(onUpdated)
                  .catch((reason: unknown) => setError(errorText(reason)))
                  .finally(() => setBusy(null));
              }}
            >
              Review one connection test
            </Button>
          </div>
          <p className="text-xs text-[var(--fg-muted)]">
            A separate native confirmation names the provider, model, request and token limits
            before a billable test. Saving a key never starts it.
          </p>
          <Button
            size="sm"
            loading={busy === "preferences"}
            disabled={
              !!busy ||
              !selectedModel ||
              (temperature !== "" &&
                (!Number.isFinite(Number(temperature)) ||
                  Number(temperature) < 0 ||
                  Number(temperature) > 2))
            }
            onClick={() => void savePreferences()}
          >
            Save Preferences
          </Button>
        </Card>
        <Card className="space-y-3 p-5">
          <h2 className="text-base font-semibold">Local data maintenance</h2>
          <p className="text-xs text-[var(--fg-muted)]">
            Save a consistent SQLite snapshot with an integrity check and SHA256 manifest. The
            backup includes conversations, usage, preferences, project registrations and task
            history. Project source files, blobs, OS-bound credentials and acceptance authorizations
            are excluded. Backups can contain private conversation and task text; store them
            securely.
          </p>
          <p className="text-xs text-[var(--fg-muted)]">
            Finish chat requests, tasks and builds first. Restore validates the file and manifest,
            asks for confirmation, and creates a new independent directory. It preserves current
            data and does not switch the active data directory. Reauthorize provider keys after
            opening restored data. For startup database failures, use the recovery instructions in
            the user guide.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={!!busy}
              loading={busy === "backup"}
              onClick={() => void maintainData("backup")}
            >
              Back up SQLite data
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!!busy}
              loading={busy === "restore"}
              onClick={() => void maintainData("restore")}
            >
              Restore backup to new directory
            </Button>
          </div>
        </Card>
        <Card className="space-y-3 p-5">
          <h2 className="text-base font-semibold">About EpoCanvas AI Workspace</h2>
          <p className="text-xs text-[var(--fg-muted)]">
            EpoWork is the source repository name. EpoCanvas AI Workspace is the Windows product
            name. This Stage 1 alpha supports native text Chat, controlled Work and local projects.
            Image input, attachments, web search, cloud workspaces and a full IDE are outside this
            release.
          </p>
          <p className="text-xs text-[var(--fg-muted)]">
            Internal evaluation only until the release gates are approved. Code signing and public
            distribution are not approved by this build. Version and runtime details appear below.
            Report issues at github.com/shijianus/EpoWork/issues; remove API keys, private source,
            conversation text and local paths before sharing diagnostics.
          </p>
        </Card>
        <Card className="space-y-3 p-5">
          <h2 className="text-base font-semibold">Appearance & local privacy</h2>
          <label className="field-label max-w-xs">
            Theme
            <select
              aria-label="Theme"
              value={theme}
              onChange={(event) => onThemeChange(event.target.value as Theme)}
            >
              <option value="system">System</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          <p className="text-xs text-[var(--fg-muted)]">
            Theme is saved on this device. Conversations and run history are local; model requests
            send the selected conversation or project context to your provider. Project scripts run
            on your machine with your OS permissions after authorization. File checks are not an
            operating-system sandbox.
          </p>
          <dl className="diagnostics">
            <dt>App version</dt>
            <dd>{info?.appVersion ?? "Loading…"}</dd>
            <dt>Platform</dt>
            <dd>{info?.platform ?? "—"}</dd>
            <dt>Runtime</dt>
            <dd>
              Electron {info?.electronVersion ?? "—"} · Chromium {info?.chromeVersion ?? "—"} · Node{" "}
              {info?.nodeVersion ?? "—"}
            </dd>
            <dt>Local data</dt>
            <dd>{info?.storageLocation ?? "—"}</dd>
            <dt>SQLite DB</dt>
            <dd>{info?.dbPath ?? "—"}</dd>
            <dt>Execution boundary</dt>
            <dd>
              {info?.executionBoundary ??
                "Local executor process; see approval details before execution."}
            </dd>
          </dl>
        </Card>
        <Modal
          open={!!confirmation}
          title={confirmation?.action === "delete" ? "Delete saved key?" : "Replace saved key?"}
          description={
            confirmation?.action === "delete"
              ? "This removes the key from the app. Provider-side revocation is separate. New requests may fail until you reauthorize."
              : `The previous key will be replaced using ${confirmation ? storage[confirmation.providerId] : ""} storage. This does not revoke the old key with your provider.`
          }
          onClose={() => {
            if (!busy) setConfirmation(null);
          }}
        >
          <ErrorNotice message={error} />
          <div className="dialog-actions">
            <Button variant="ghost" disabled={!!busy} onClick={() => setConfirmation(null)}>
              Cancel
            </Button>
            <Button
              variant={confirmation?.action === "delete" ? "danger" : "primary"}
              loading={!!busy}
              onClick={() => {
                if (confirmation)
                  void (confirmation.action === "delete"
                    ? deleteKey(confirmation.providerId)
                    : saveKey(confirmation.providerId));
              }}
            >
              {confirmation?.action === "delete" ? "Delete key" : "Replace key"}
            </Button>
          </div>
        </Modal>
      </div>
    </div>
  );
}
