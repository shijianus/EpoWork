import { createHash } from "node:crypto";
import { createEngineeringEvidence } from "./engineering-evidence.js";
import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  ChatUsageTracker,
  ConversationRepository,
  MessageRepository,
  UsageRepository,
} from "@ai-workspace/chat-core";
import {
  isAgentToolName,
  parseAgentToolInput,
  type ApprovalBinding,
} from "@ai-workspace/agent-core";
import { ProviderIdSchema, type AgentEvent, type ProviderId } from "@ai-workspace/contracts";
import { ModelPreferencesRepository } from "@ai-workspace/database";
import {
  DesktopCredentialVault,
  DesktopProjectRepository,
  DesktopRunRepository,
  LOCAL_DESKTOP_USER_ID,
  LocalFileBlobStore,
  createSafeStorageAdapter,
  openDesktopSqlite,
} from "@ai-workspace/desktop-storage";
import {
  buildSafeChildEnv,
  type ProjectOperation,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from "@ai-workspace/local-executor";
import { listModels } from "@ai-workspace/model-registry";
import {
  AcceptanceAuthorizationSchema,
  AcceptanceBudget,
  OpenAINativeAdapter,
  ProviderRegistry,
  type NativeResponseId,
  type ProviderDispatch,
  type UsageState,
} from "@ai-workspace/providers";
import { createId, createLogger, FREE_TIER_BUDGETS, redactString } from "@ai-workspace/shared";
import {
  BrowserWindow,
  app,
  dialog,
  ipcMain,
  safeStorage,
  type IpcMainInvokeEvent,
} from "electron";
import { z } from "zod";
import { backupDesktopData, restoreDesktopData } from "./data-maintenance.js";
import type { MaintenanceProgress } from "./preload.js";
import {
  DesktopAcceptanceStore,
  DesktopScopesSchema,
  type AcceptanceUsage,
} from "./acceptance-store.js";
import {
  assertTrustedIpcSender,
  createStreamingRedactor,
  isTrustedRendererUrl,
  rendererLocation,
} from "./security.js";

const logger = createLogger({ component: "desktop-main" });
let mainWindow: BrowserWindow | null = null;
let executorChild: ChildProcess | null = null;
const chatAborts = new Map<string, AbortController>();
const conversationStreams = new Map<string, string>();
const knownSecrets = new Set<string>();

// Explicit data directories include Chromium state, not just application records.
if (process.env.EPOCANVAS_USER_DATA) {
  const dataPath = process.env.EPOCANVAS_USER_DATA;
  if (!path.isAbsolute(dataPath))
    throw new Error("The application data directory must be absolute.");
  fs.mkdirSync(dataPath, { recursive: true });
  app.setPath("userData", dataPath);
  app.setPath("sessionData", path.join(dataPath, "chromium"));
}

function safeText(value: string): string {
  let text = value;
  for (const secret of knownSecrets) text = text.split(secret).join("[REDACTED]");
  return redactString(text);
}

function safePayload(value: unknown, depth = 0): unknown {
  if (depth > 20) return "[TRUNCATED]";
  if (typeof value === "string") return safeText(value);
  if (Array.isArray(value)) return value.map((item) => safePayload(item, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, safePayload(item, depth + 1)]),
    );
  return value;
}

function publicError(error: unknown): string {
  if (error instanceof z.ZodError) return "Invalid desktop request parameters.";
  return safeText(error instanceof Error ? error.message : "Desktop operation failed.").slice(
    0,
    2000,
  );
}

function rendererUrl(): string {
  return rendererLocation(
    path.join(__dirname, "../renderer/index.html"),
    app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL,
  );
}

function resolveMigrationsDir(): string {
  const candidates = [
    path.join(app.getAppPath(), "dist/migrations"),
    path.resolve(__dirname, "../migrations"),
    path.resolve(__dirname, "../../../infra/migrations"),
  ];
  const dir = candidates.find((candidate) => fs.existsSync(candidate));
  if (!dir)
    throw new Error("Application database migrations are missing. Reinstall the application.");
  return dir;
}

function testProviderUrl(): string | undefined {
  if (app.isPackaged || !process.env.EPOCANVAS_TEST_PROVIDER_URL) return undefined;
  const url = new URL(process.env.EPOCANVAS_TEST_PROVIDER_URL);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Offline test providers must use an unauthenticated 127.0.0.1 HTTP URL.");
  }
  return url.href.replace(/\/$/, "");
}

function createWindow(): BrowserWindow {
  const expectedUrl = rendererUrl();
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "EpoCanvas AI Workspace",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedRendererUrl(url, expectedUrl)) event.preventDefault();
  });
  win.webContents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame || !isTrustedRendererUrl(event.url, expectedUrl)) event.preventDefault();
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((contents, permission, callback) => {
    callback(
      contents === win.webContents &&
        permission === "clipboard-sanitized-write" &&
        isTrustedRendererUrl(contents.getURL(), expectedUrl),
    );
  });
  win.webContents.session.setPermissionCheckHandler(
    (contents, permission) =>
      contents === win.webContents &&
      permission === "clipboard-sanitized-write" &&
      isTrustedRendererUrl(contents.getURL(), expectedUrl),
  );
  win.webContents.on("preload-error", (_event, _file, error) => {
    logger.error("Desktop preload failed", { message: publicError(error) });
  });
  void win.loadURL(expectedUrl);
  return win;
}

app
  .whenReady()
  .then(async () => {
    if (
      app.isPackaged &&
      (app.commandLine.hasSwitch("no-sandbox") || app.commandLine.hasSwitch("disable-web-security"))
    ) {
      throw new Error(
        "This application cannot run with the Chromium sandbox or web security disabled.",
      );
    }
    const userDataDir = process.env.EPOCANVAS_USER_DATA || app.getPath("userData");
    fs.mkdirSync(userDataDir, { recursive: true });
    const dbPath = path.join(userDataDir, "epocanvas.sqlite");
    const { db, close: closeDb } = openDesktopSqlite(dbPath, resolveMigrationsDir());
    const vault = new DesktopCredentialVault(
      path.join(userDataDir, "vault.json"),
      createSafeStorageAdapter(safeStorage),
    );
    new LocalFileBlobStore(path.join(userDataDir, "blobs"));
    const prefsRepo = new ModelPreferencesRepository(db);
    const convRepo = new ConversationRepository(db);
    const msgRepo = new MessageRepository(db);
    const usageRepo = new UsageRepository(db);
    const projectRepo = new DesktopProjectRepository(db);
    const runRepo = new DesktopRunRepository(db);
    const acceptanceStore = new DesktopAcceptanceStore(
      path.join(userDataDir, "live-acceptance.json"),
    );
    const providerStates = new Map<
      string,
      {
        state: "CONNECTION_OK" | "REQUEST_FAILED" | "BUDGET_EXHAUSTED";
        message?: string;
        checkedAt: string;
      }
    >();
    const terminalWorkEvents = new Map<string, AgentEvent>();
    const runProviders = new Map<string, ProviderId>();
    const acceptanceRuns = new Set<string>();
    const runUsage = new Map<string, AcceptanceUsage>();
    const setProviderState = (
      providerId: ProviderId,
      modelId: string,
      state: "CONNECTION_OK" | "REQUEST_FAILED" | "BUDGET_EXHAUSTED",
      message?: string,
    ) => {
      if (offlineProvider && state === "CONNECTION_OK") return;
      providerStates.set(`${providerId}:${modelId}`, {
        state,
        ...(message ? { message: safeText(message) } : {}),
        checkedAt: new Date().toISOString(),
      });
    };
    function modelConnection(
      providerId: ProviderId,
      modelId: string,
      ledger: ReturnType<DesktopAcceptanceStore["list"]>,
    ) {
      const observed = providerStates.get(`${providerId}:${modelId}`);
      const grant = ledger.find(
        ({ authorization }) =>
          authorization.providerId === providerId && authorization.modelId === modelId,
      );
      if (grant?.blocked) return { ...observed, state: "BUDGET_EXHAUSTED" };
      return observed ?? { state: "CONNECTION_NOT_VERIFIED", message: undefined };
    }
    const offlineProvider = testProviderUrl();
    const providers = offlineProvider
      ? new ProviderRegistry([new OpenAINativeAdapter({ baseURL: offlineProvider })])
      : new ProviderRegistry();
    await runRepo.recoverInterruptedRuns();
    await db
      .prepare("UPDATE messages SET status = 'stopped' WHERE status = 'streaming' AND user_id = ?")
      .bind(LOCAL_DESKTOP_USER_ID)
      .run();

    function handle(
      channel: string,
      handler: (event: IpcMainInvokeEvent, raw: unknown) => unknown,
    ) {
      ipcMain.handle(channel, async (event, raw) => {
        try {
          assertTrustedIpcSender(event, mainWindow, rendererUrl());
          if (
            maintenanceBusy &&
            /^(chat:(sendMessage|editMessage|regenerate)|work:startRun|projects:(create|open|remove|writeFile|startBuild|execBuild)$)/.test(
              channel,
            )
          )
            throw new Error(
              "Wait for data maintenance to finish before changing projects or starting requests.",
            );
          return await handler(event, raw);
        } catch (error) {
          throw new Error(publicError(error));
        }
      });
    }

    const activeRuns = new Set<string>();
    const cancellationRequests = new Set<string>();
    const runSettlements = new Map<
      string,
      { promise: Promise<Error | undefined>; resolve: (error?: Error) => void }
    >();
    const workTextFilters = new Map<string, ReturnType<typeof createStreamingRedactor>>();
    const approvals = new Map<string, ApprovalBinding>();
    const pendingProjects = new Map<
      string,
      {
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
        projectId: string;
        projectRoot: string;
        operation: ProjectOperation;
        build: boolean;
        cancelling: boolean;
        sent: boolean;
        settled: Promise<Error | undefined>;
        timedOut: boolean;
        deadline: number;
        watchdogMs: number;
        onStart?: () => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    let messageQueue = Promise.resolve();
    let quitting = false;
    let quitRequested = false;
    let shutdownComplete = false;

    const send = (channel: string, payload: unknown) => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send(channel, payload);
      }
    };
    const clearApprovals = (runId: string) => {
      for (const [id, approval] of approvals) if (approval.runId === runId) approvals.delete(id);
    };
    const settleRun = (runId: string, error?: Error) => {
      const providerId = runProviders.get(runId);
      if (providerId && acceptanceRuns.delete(runId)) {
        const progress = runUsage.get(runId);
        try {
          acceptanceStore.finish(
            providerId,
            runId,
            progress ?? {
              requests: 0,
              inputTokens: 0,
              outputTokens: 0,
              toolRounds: 0,
              usageKnown: false,
              usageState: "UNKNOWN",
            },
            "interrupted: final usage unavailable",
            true,
          );
        } catch (ledgerError) {
          logger.error("Acceptance ledger requires review", { message: publicError(ledgerError) });
        }
      }
      runProviders.delete(runId);
      runUsage.delete(runId);
      clearApprovals(runId);
      cancellationRequests.delete(runId);
      workTextFilters.delete(runId);
      activeRuns.delete(runId);
      const terminalEvent = terminalWorkEvents.get(runId);
      if (terminalEvent) {
        terminalWorkEvents.delete(runId);
        send("work:event", terminalEvent);
      }
      runSettlements.get(runId)?.resolve(error);
      runSettlements.delete(runId);
    };
    const sendChild = (message: WorkerInboundMessage) => {
      const child = ensureExecutorChild();
      if (!child.connected) throw new Error("Local executor is not connected.");
      child.send(message, (error) => {
        if (error) logger.error("Executor IPC send failed", { message: publicError(error) });
      });
    };

    async function failActiveRuns(message: string) {
      for (const runId of [...activeRuns]) {
        try {
          const run = await runRepo.findById(runId);
          if (!run || !["completed", "failed", "cancelled", "interrupted"].includes(run.status)) {
            const event = await runRepo.transitionWithEvent(
              runId,
              { status: "interrupted", errorMessage: message },
              { type: "run.failed", payload: { error: message, interrupted: true } },
            );
            send("work:event", event);
          }
        } catch (error) {
          logger.error("Interrupted Run could not be persisted", {
            runId,
            message: publicError(error),
          });
        } finally {
          settleRun(runId, new Error(message));
        }
      }
      cancellationRequests.clear();
      for (const [id, pending] of pendingProjects) {
        clearTimeout(pending.timer);
        const error = new Error(message);
        error.name = "InterruptedError";
        pending.reject(error);
        pendingProjects.delete(id);
      }
    }

    async function onExecutorMessage(msg: WorkerOutboundMessage) {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "provider.dispatch") {
        let failure: string | undefined;
        try {
          const run = await runRepo.findById(msg.runId);
          const providerId = runProviders.get(msg.runId);
          if (
            !activeRuns.has(msg.runId) ||
            !run ||
            !providerId ||
            cancellationRequests.has(msg.runId) ||
            !["running", "starting"].includes(run.status) ||
            msg.dispatch.providerId !== providerId
          )
            throw new Error("Provider dispatch does not belong to an active authorized Run.");
          if (acceptanceRuns.has(msg.runId))
            await acceptanceStore.dispatch(providerId, msg.runId, msg.dispatch);
          const previous = runUsage.get(msg.runId);
          const dispatches = [...(previous?.dispatches ?? []), msg.dispatch];
          runUsage.set(msg.runId, {
            requests: dispatches.length,
            inputTokens: previous?.inputTokens ?? 0,
            outputTokens: previous?.outputTokens ?? 0,
            toolRounds: previous?.toolRounds ?? 0,
            usageKnown: false,
            usageState: "UNKNOWN",
            dispatches,
          });
        } catch (error) {
          failure = publicError(error);
        }
        const child = executorChild;
        if (!child?.connected)
          throw new Error("Executor disconnected before provider dispatch acknowledgement.");
        child.send({
          type: "provider.dispatch.ack",
          runId: msg.runId,
          dispatchId: msg.dispatch.dispatchId,
          ok: failure === undefined,
          ...(failure ? { error: failure } : {}),
        } satisfies WorkerInboundMessage);
        if (failure) throw new Error(failure);
        return;
      }
      if (msg.type === "project.started") {
        const pending = pendingProjects.get(msg.requestId);
        if (!pending || pending.cancelling) return;
        clearTimeout(pending.timer);
        pending.deadline = Date.now() + pending.watchdogMs;
        pending.timer = setTimeout(
          () => void cancelProjectRequest(msg.requestId, true).catch(() => undefined),
          pending.watchdogMs,
        );
        pending.onStart?.();
        pending.onStart = undefined;
        return;
      }
      if (msg.type === "project.result") {
        const pending = pendingProjects.get(msg.requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingProjects.delete(msg.requestId);
        if (msg.ok) {
          // Editable source is an authorized local file read, not a log or model output.
          // Its content must match the revision used by the optimistic-save contract.
          if (pending.operation === "read_file") {
            const snapshot = z
              .object({ content: z.string(), revision: z.string().regex(/^[a-f0-9]{64}$/) })
              .safeParse(msg.result);
            if (snapshot.success)
              pending.resolve({ content: snapshot.data.content, revision: snapshot.data.revision });
            else pending.reject(new Error("Invalid project file snapshot."));
          } else if (pending.operation === "write_file") {
            const written = z
              .object({
                created: z.boolean(),
                bytes: z.number().int().nonnegative(),
                revision: z.string().regex(/^[a-f0-9]{64}$/),
              })
              .strict()
              .safeParse(msg.result);
            if (written.success) pending.resolve(written.data);
            else pending.reject(new Error("Invalid project file write result."));
          } else pending.resolve(safePayload(msg.result));
        } else {
          const error = new Error(safeText(msg.error));
          if (msg.interrupted === true) error.name = "InterruptedError";
          else if (msg.timedOut === true || pending.timedOut) error.name = "TimeoutError";
          else if (msg.cancelled === true) error.name = "AbortError";
          pending.reject(error);
        }
        return;
      }
      if (msg.type === "event") {
        const original = msg.event;
        if (!activeRuns.has(original.runId)) return;
        const persistedRun = await runRepo.findById(original.runId);
        if (
          !persistedRun ||
          ["completed", "failed", "cancelled", "interrupted"].includes(persistedRun.status)
        )
          return;
        let event = safePayload(original) as AgentEvent;
        if (original.type === "message.delta" && typeof original.payload.delta === "string") {
          let filter = workTextFilters.get(original.runId);
          if (!filter) {
            filter = createStreamingRedactor(knownSecrets, safeText);
            workTextFilters.set(original.runId, filter);
          }
          event = {
            ...event,
            payload: { ...event.payload, delta: filter(original.payload.delta) },
          };
        }
        if (
          ["message.completed", "run.completed", "run.failed", "run.cancelled"].includes(
            original.type,
          )
        )
          workTextFilters.delete(original.runId);
        let updates: Parameters<DesktopRunRepository["updateStatus"]>[1] | undefined;
        if (event.type === "run.started")
          updates = persistedRun.status === "cancelling" ? undefined : { status: "running" };
        else if (event.type === "run.cancelling") updates = { status: "cancelling" };
        else if (event.type === "run.completed")
          updates = {
            status: "completed",
            inputTokens:
              typeof event.payload.inputTokens === "number" ? event.payload.inputTokens : undefined,
            outputTokens:
              typeof event.payload.outputTokens === "number"
                ? event.payload.outputTokens
                : undefined,
          };
        else if (event.type === "run.cancelled") updates = { status: "cancelled" };
        else if (event.type === "run.failed")
          updates = {
            status: event.payload.interrupted === true ? "interrupted" : "failed",
            errorMessage: typeof event.payload.error === "string" ? event.payload.error : null,
          };
        else if (event.type === "approval.required" || event.type === "approval.resolved") {
          const run = await runRepo.findById(event.runId);
          if (event.type === "approval.required" && run && run.status !== "cancelling")
            updates = { status: "waiting_approval" };
          else if (event.type === "approval.resolved" && run?.status === "waiting_approval")
            updates = { status: "running" };
        }
        const record = updates
          ? await runRepo.appendEventWithStatus(event, updates)
          : await runRepo.appendEvent(event);
        if (!record.inserted) return;
        if (event.type === "run.progress" && event.payload.providerRequest === true) {
          const { requests, inputTokens, outputTokens, usageKnown } = event.payload;
          if (
            [requests, inputTokens, outputTokens].every(
              (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
            )
          ) {
            const progress: AcceptanceUsage = {
              requests: requests as number,
              inputTokens: inputTokens as number,
              outputTokens: outputTokens as number,
              usageKnown: usageKnown === true,
              usageState: event.payload.usageState as UsageState | undefined,
              dispatches: event.payload.dispatches as ProviderDispatch[] | undefined,
              nativeResponseIds: event.payload.nativeResponseIds as NativeResponseId[] | undefined,
              toolRounds:
                typeof event.payload.toolRounds === "number" ? event.payload.toolRounds : undefined,
            };
            const providerId = runProviders.get(event.runId);
            if (providerId && acceptanceRuns.has(event.runId))
              acceptanceStore.progress(providerId, event.runId, progress);
            runUsage.set(event.runId, progress);
          }
        }
        if (event.type === "approval.required") {
          const run = await runRepo.findById(event.runId);
          if (run?.status === "waiting_approval" && typeof event.payload.approvalId === "string") {
            const { projectId, toolCallId, toolName, payload } = original.payload;
            if (
              typeof projectId !== "string" ||
              projectId !== run.project_id ||
              typeof toolCallId !== "string" ||
              typeof toolName !== "string" ||
              !isAgentToolName(toolName)
            )
              throw new Error("Invalid approval binding from executor.");
            approvals.set(event.payload.approvalId, {
              runId: original.runId,
              projectId,
              toolCallId,
              toolName,
              payload: parseAgentToolInput(toolName, payload) as Record<string, unknown>,
            });
          }
        } else if (
          event.type === "approval.resolved" &&
          typeof event.payload.approvalId === "string"
        )
          approvals.delete(event.payload.approvalId);
        if (["run.completed", "run.failed", "run.cancelled"].includes(event.type))
          terminalWorkEvents.set(event.runId, event);
        else send("work:event", event);
      } else if (msg.type === "done") {
        if (!activeRuns.has(msg.result.runId)) return;
        const run = await runRepo.findById(msg.result.runId);
        if (!run) throw new Error("Executor completion refers to a missing Run.");
        const terminal = ["completed", "failed", "cancelled", "interrupted"].includes(run.status);
        if (!terminal)
          throw new Error("Executor completion has no matching persisted terminal event.");
        if (run.status !== msg.result.status) {
          logger.warn("Late executor completion ignored after terminal Run state", {
            runId: msg.result.runId,
            persistedStatus: run.status,
            executorStatus: msg.result.status,
          });
        } else {
          await runRepo.recordFinalUsage(msg.result.runId, {
            inputTokens: msg.result.inputTokens,
            outputTokens: msg.result.outputTokens,
          });
        }
        const providerId = runProviders.get(msg.result.runId);
        const settlement: AcceptanceUsage = {
          requests: msg.result.requests ?? 0,
          toolRounds: msg.result.toolRounds ?? 0,
          inputTokens: msg.result.inputTokens,
          outputTokens: msg.result.outputTokens,
          usageKnown: msg.result.usageKnown === true,
          usageState: msg.result.usageState,
          dispatches: msg.result.dispatches,
          nativeResponseIds: msg.result.nativeResponseIds,
        };
        runUsage.set(msg.result.runId, settlement);
        if (providerId) {
          await usageRepo.record({
            userId: LOCAL_DESKTOP_USER_ID,
            providerId,
            modelId: run.model_id,
            operationType: "work",
            operationId: run.id,
            inputTokens: settlement.inputTokens,
            outputTokens: settlement.outputTokens,
          });
          if (acceptanceRuns.has(msg.result.runId)) {
            acceptanceStore.finish(
              providerId,
              msg.result.runId,
              settlement,
              msg.result.requests === 0 && msg.result.usageKnown === true
                ? "REFUSED_BEFORE_REQUEST"
                : run.status,
              msg.result.budgetBlocked || run.status !== msg.result.status,
            );
            acceptanceRuns.delete(msg.result.runId);
          }
          setProviderState(
            providerId,
            run.model_id,
            run.status === "completed" && msg.result.usageKnown === true
              ? "CONNECTION_OK"
              : "REQUEST_FAILED",
            run.error_message ?? undefined,
          );
        }
        settleRun(
          msg.result.runId,
          run.status === "interrupted" ||
            (cancellationRequests.has(run.id) && run.status === "failed")
            ? new Error(run.error_message || "Executor could not confirm cancellation cleanup.")
            : undefined,
        );
      } else if (msg.type === "error") {
        if (!activeRuns.has(msg.runId)) return;
        const current = await runRepo.findById(msg.runId);
        if (
          !current ||
          ["completed", "failed", "cancelled", "interrupted"].includes(current.status)
        ) {
          settleRun(msg.runId, new Error(safeText(msg.message)));
          return;
        }
        const event = await runRepo.transitionWithEvent(
          msg.runId,
          { status: "interrupted", errorMessage: safeText(msg.message) },
          { type: "run.failed", payload: { error: safeText(msg.message), interrupted: true } },
        );
        send("work:event", event);
        settleRun(msg.runId, new Error(safeText(msg.message)));
      }
    }

    function ensureExecutorChild(): ChildProcess {
      if (executorChild && !executorChild.killed && executorChild.connected) return executorChild;
      const hostPath = path.join(__dirname, "executor-host.cjs");
      if (!fs.existsSync(hostPath))
        throw new Error("Local executor bundle is missing. Reinstall the application.");
      const child = fork(
        hostPath,
        [
          "process-host",
          ...(!app.isPackaged && offlineProvider ? ["--executor-test-provider"] : []),
        ],
        {
          env: { ...buildSafeChildEnv(), ELECTRON_RUN_AS_NODE: "1" },
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        },
      );
      child.stdout?.on("data", () => undefined);
      child.stderr?.on("data", (data: Buffer) =>
        logger.warn("Executor diagnostic", { message: safeText(data.toString()).slice(0, 2000) }),
      );
      child.on("message", (msg: WorkerOutboundMessage) => {
        messageQueue = messageQueue
          .then(() => onExecutorMessage(msg))
          .catch(async (error: unknown) => {
            logger.error("Executor event persistence failed", { message: publicError(error) });
            child.kill();
            await failActiveRuns(
              "Executor event persistence failed. Review prior changes before retrying.",
            );
          });
      });
      const exited = (message: string) => {
        if (executorChild !== child) return;
        executorChild = null;
        messageQueue = messageQueue
          .then(() => failActiveRuns(message))
          .catch((error: unknown) => {
            logger.error("Executor recovery failed", { message: publicError(error) });
          });
      };
      child.on("error", () =>
        exited("Local executor failed. Review prior changes before retrying."),
      );
      child.on("exit", () =>
        exited("Local executor exited unexpectedly. Review prior changes before retrying."),
      );
      child.on("disconnect", () => {
        if (!quitting) exited("Local executor disconnected. No automatic replay was attempted.");
      });
      executorChild = child;
      return child;
    }

    async function cancelProjectRequest(requestId: string, timedOut = false): Promise<void> {
      const pending = pendingProjects.get(requestId);
      if (!pending) return;
      if (!pending.cancelling) {
        pending.cancelling = true;
        pending.timedOut = timedOut;
        clearTimeout(pending.timer);
        if (!pending.sent) {
          pendingProjects.delete(requestId);
          pending.reject(new DOMException("Cancelled before execution", "AbortError"));
        } else {
          const child = executorChild;
          if (child?.connected)
            child.send({ type: "cancel", runId: requestId } satisfies WorkerInboundMessage);
          else {
            pendingProjects.delete(requestId);
            const error = new Error("Executor disconnected; cleanup is unconfirmed.");
            error.name = "InterruptedError";
            pending.reject(error);
          }
          if (pendingProjects.has(requestId)) {
            pending.timer = setTimeout(() => {
              if (pendingProjects.get(requestId) === pending) child?.kill();
            }, 10_000);
            pending.timer.unref();
          }
        }
      }
      const error = await pending.settled;
      if (error && error.name !== "AbortError") throw error;
    }

    function projectRequest(
      projectId: string,
      root: string,
      operation: ProjectOperation,
      input: Record<string, unknown>,
      options: {
        requestId?: string;
        trusted?: boolean;
        build?: boolean;
        deferStart?: boolean;
        onStart?: () => void;
      } = {},
    ) {
      const requestId = options.requestId ?? createId("rpc");
      return new Promise<unknown>((resolve, reject) => {
        const projectRoot = path.resolve(root).toLowerCase();
        const watchdogMs = operation === "run_command" ? 100_000 : 30_000;
        // The host serializes project RPCs. Queue wait consumes the predecessors'
        // budgets; this request gets its own execution budget after project.started.
        let queueDeadline = Date.now();
        for (const pending of pendingProjects.values())
          if (pending.projectRoot === projectRoot)
            queueDeadline = Math.max(queueDeadline, pending.deadline);
        const deadline = queueDeadline + watchdogMs;
        const timer = setTimeout(
          () => void cancelProjectRequest(requestId, true).catch(() => undefined),
          deadline - Date.now(),
        );
        let settle!: (error?: Error) => void;
        const settled = new Promise<Error | undefined>((complete) => {
          settle = complete;
        });
        pendingProjects.set(requestId, {
          resolve: (value) => {
            resolve(value);
            settle();
          },
          reject: (error) => {
            reject(error);
            settle(error);
          },
          projectId,
          projectRoot,
          operation,
          build: options.build ?? false,
          cancelling: false,
          sent: false,
          settled,
          timedOut: false,
          deadline,
          watchdogMs,
          onStart: options.onStart,
          timer,
        });
        const start = () => {
          try {
            const pending = pendingProjects.get(requestId);
            if (!pending) return;
            if (pending.cancelling || quitting)
              throw new DOMException("Cancelled before execution", "AbortError");
            pending.sent = true;
            sendChild({
              type: "project",
              requestId,
              projectId,
              projectRoot: root,
              operation,
              input,
              userInitiated: true,
              executionMode: options.trusted ? "trusted_project" : "controlled",
              ...(options.trusted
                ? { trustedExecution: { runId: requestId, projectId, confirmedByUser: true } }
                : {}),
              timeoutMs: operation === "run_command" ? 90_000 : 25_000,
            });
          } catch (error) {
            const pending = pendingProjects.get(requestId);
            clearTimeout(pending?.timer);
            pendingProjects.delete(requestId);
            if (pending) pending.reject(error instanceof Error ? error : new Error(String(error)));
            else reject(error);
          }
        };
        if (options.deferStart) setImmediate(start);
        else start();
      });
    }

    function assertProjectLocation(root: string) {
      const protectedRoots = [
        userDataDir,
        app.getPath("appData"),
        process.env.SystemRoot,
        ...[".ssh", ".aws", ".azure", ".config", ".zcode", ".claude", ".codex", ".gemini"].map(
          (name) => path.join(app.getPath("home"), name),
        ),
      ].filter((value): value is string => Boolean(value));
      const candidate = path.resolve(root).toLowerCase();
      const contains = (parent: string, child: string) => {
        const rel = path.relative(parent, child);
        return (
          rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
        );
      };
      if (
        protectedRoots.some((protectedRoot) => {
          const target = path.resolve(protectedRoot).toLowerCase();
          return contains(target, candidate) || contains(candidate, target);
        })
      )
        throw new Error(
          "Project directories cannot contain or overlap application, operating-system or credential data directories.",
        );
    }

    async function projectById(id: string) {
      const project = await projectRepo.findById(id);
      if (!project) throw new Error("Project not found.");
      assertProjectLocation(project.root_path);
      return project;
    }

    async function resolveDesktopApiKey(providerId: ProviderId): Promise<string> {
      const saved = await vault.getKey(providerId);
      const envMap: Record<ProviderId, string | undefined> = {
        openai: process.env.OPENAI_API_KEY,
        anthropic: process.env.ANTHROPIC_API_KEY,
        google: process.env.GEMINI_API_KEY,
      };
      const key = saved ?? envMap[providerId]?.trim();
      if (!key) throw new Error(`No API key configured for ${providerId}. Add it in Settings.`);
      knownSecrets.add(key);
      return key;
    }

    function assertModel(providerId: ProviderId, modelId: string, toolCalling = false) {
      const model = listModels().find(
        (item) => item.id === modelId && item.providerId === providerId,
      );
      if (!model) throw new Error("This model is not in the verified selectable catalog.");
      if (
        model.lifecycle.shutdownOn &&
        Date.now() >= Date.parse(`${model.lifecycle.shutdownOn}T00:00:00Z`)
      )
        throw new Error(
          "This model has reached its documented shutdown date. Select an active model.",
        );
      if (toolCalling && !model.capabilities.toolCalling)
        throw new Error("The selected model does not support Work tool calling.");
      return model;
    }

    async function confirmExecution(projectRoot: string, command: string): Promise<boolean> {
      const result = await dialog.showMessageBox(mainWindow!, {
        type: "warning",
        title: "Authorize project execution",
        defaultId: 1,
        cancelId: 1,
        buttons: ["Run with my account permissions", "Cancel"],
        message: "Project scripts run with your Windows account permissions.",
        detail: `Project: ${projectRoot}\nCommand: ${command}\n\nThis is not an operating-system sandbox. Scripts and dependencies may read files outside the project or access the network. Authorize only a project and command you trust.`,
        noLink: true,
      });
      return result.response === 0;
    }

    handle("app:getInfo", () => ({
      appVersion: app.getVersion(),
      platform: process.platform,
      vaultMode: vault.mode,
      dbPath,
      storageLocation: userDataDir,
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      executionBoundary:
        "Controlled file tools; trusted project commands run with your account permissions, without OS sandbox isolation.",
    }));
    handle("settings:get", async () => {
      const prefs = await prefsRepo.getOrDefault(LOCAL_DESKTOP_USER_ID);
      const state = await vault.getStatus();
      const acceptance = acceptanceStore.list();
      return {
        vaultMode: vault.mode,
        vaultStatus: {
          persistentAvailable: state.persistentAvailable,
          backend: state.backend,
          reason:
            state.error ??
            (state.state === "reauthorization_required"
              ? "Legacy credentials require reauthorization. The original credential file is preserved."
              : undefined),
        },
        providers: vault.listHints().map((hint) => ({
          ...hint,
          storage: hint.storage,
          available:
            hint.available && (hint.storage === "session-only" || state.persistentAvailable),
          error:
            hint.error ??
            (hint.storage !== "session-only" && !state.persistentAvailable
              ? state.reason
              : undefined),
        })),
        acceptance,
        connections: listModels().map((model) => ({
          providerId: model.providerId,
          modelId: model.id,
          ...modelConnection(model.providerId, model.id, acceptance),
        })),
        modelPreferences: {
          defaultProviderId: prefs.default_provider_id as ProviderId,
          defaultModelId: prefs.default_model_id,
          temperature: prefs.temperature,
          reasoningEffort: prefs.reasoning_effort as "low" | "medium" | "high" | null,
        },
      };
    });
    handle("settings:authorizeAcceptance", async (_event, raw) => {
      const { scopes, ...input } = AcceptanceAuthorizationSchema.omit({
        version: true,
        id: true,
        approvedAt: true,
        expiresAt: true,
        retryPolicy: true,
      })
        .extend({ scopes: DesktopScopesSchema })
        .strict()
        .parse(raw);
      assertModel(input.providerId, input.modelId);
      const project = await projectById(input.projectId);
      const conversation = await convRepo.findByIdForUser(
        LOCAL_DESKTOP_USER_ID,
        input.conversationId,
      );
      if (
        project.template !== "node-ts" ||
        !project.name.startsWith("Live acceptance ") ||
        !conversation?.title.startsWith("Live acceptance ")
      )
        throw new Error(
          "Create a dedicated Node project and Chat, both named 'Live acceptance …', before authorizing.",
        );
      if (conversation.provider_id !== input.providerId || conversation.model_id !== input.modelId)
        throw new Error(
          "The acceptance conversation must use the exact approved provider and model.",
        );
      if (
        (await msgRepo.listByConversation(LOCAL_DESKTOP_USER_ID, conversation.id)).length ||
        (await runRepo.list()).some((run) => run.project_id === project.id)
      )
        throw new Error("Acceptance requires an unused project and conversation.");
      const result = await dialog.showMessageBox(mainWindow!, {
        type: "warning",
        title: "Authorize billable provider acceptance",
        defaultId: 1,
        cancelId: 1,
        buttons: ["Approve these exact limits", "Cancel"],
        noLink: true,
        message: `${input.providerId} / ${input.modelId}: authorize billable acceptance?`,
        detail: `Project: ${project.name} (${project.id})\nConversation: ${conversation.title} (${conversation.id})\nApproved actions: ${scopes.join(", ")}\nRequests: ${input.maxRequests}\nCumulative input tokens: ${input.maxInputTokens}\nOutput tokens per request: ${input.maxOutputTokens}\nTotal input + output tokens: ${input.maxTotalTokens}\nAgent tool rounds: ${input.maxAgentToolRounds}\nTime: ${input.maxDurationMs}ms\nApproved budget: USD ${input.cost.approvedAmount}\nApproval reference: ${input.approvedBy}\n\nToken reservations are conservative estimates. Provider-reported usage is checked after each response. Missing usage blocks further acceptance. This app does not enforce a strict dollar cap. Provider billing, rates, taxes and provider-side limits remain your responsibility. No automatic retries. File and execution approvals remain separate.`,
      });
      if (result.response !== 0) throw new Error("Billable acceptance was not authorized.");
      const now = Date.now();
      const authorization = {
        ...input,
        version: 1 as const,
        id: createId("auth"),
        approvedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + input.maxDurationMs).toISOString(),
        retryPolicy: "NO_AUTOMATIC_RETRIES" as const,
      };
      acceptanceStore.authorize(authorization, scopes);
      return { id: authorization.id };
    });
    handle("settings:saveApiKey", async (_event, raw) => {
      const { providerId, apiKey, storage } = z
        .object({
          providerId: ProviderIdSchema,
          apiKey: z.string().trim().min(8).max(512),
          storage: z.enum(["persistent", "session-only"]).default("persistent"),
        })
        .strict()
        .parse(raw);
      knownSecrets.add(apiKey);
      const saved = await vault.setKey(providerId, apiKey, storage);
      for (const key of providerStates.keys())
        if (key.startsWith(`${providerId}:`)) providerStates.delete(key);
      return { providerId: saved.providerId, keyHint: saved.keyHint };
    });
    handle("settings:deleteApiKey", async (_event, raw) => {
      const { providerId } = z.object({ providerId: ProviderIdSchema }).strict().parse(raw);
      const deleted = await vault.deleteKey(providerId);
      for (const key of providerStates.keys())
        if (key.startsWith(`${providerId}:`)) providerStates.delete(key);
      return { ok: deleted };
    });
    handle("settings:saveModelPreferences", async (_event, raw) => {
      const input = z
        .object({
          defaultProviderId: ProviderIdSchema,
          defaultModelId: z.string().min(1).max(120),
          temperature: z.number().min(0).max(2).nullable().optional(),
          reasoningEffort: z.enum(["low", "medium", "high"]).nullable().optional(),
        })
        .strict()
        .parse(raw);
      const model = assertModel(input.defaultProviderId, input.defaultModelId);
      if (!model.supportsTemperature && input.temperature != null)
        throw new Error("This model does not support temperature.");
      if (!model.capabilities.reasoningControl && input.reasoningEffort)
        throw new Error("This model does not support reasoning controls.");
      await prefsRepo.upsert(LOCAL_DESKTOP_USER_ID, input);
      return { ok: true };
    });

    handle("settings:testConnection", async (_event, raw) => {
      const { providerId, modelId } = z
        .object({ providerId: ProviderIdSchema, modelId: z.string().min(1).max(120) })
        .strict()
        .parse(raw);
      assertModel(providerId, modelId);
      if (acceptanceStore.list().some((entry) => entry.authorization.providerId === providerId))
        throw new Error(
          "Use the approved acceptance Chat to verify this provider; a separate test cannot bypass its budget.",
        );
      if (maintenanceBusy) throw new Error("Wait for data maintenance to finish.");
      const confirmation = await dialog.showMessageBox(mainWindow!, {
        title: "Authorize one billable connection test",
        type: "warning",
        buttons: ["Send one test request", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        message: `Test ${providerId} / ${modelId}?`,
        detail:
          "One request sends only 'Reply OK' to this provider using your configured API key. The output limit is 32 tokens, the timeout is 30 seconds, and no retries run. Your provider may charge for input, output or reasoning; token limits are not a dollar cap. No conversation or project content is included. Cancel to send nothing.",
      });
      if (confirmation.response !== 0)
        return { message: "Connection test cancelled. No provider request was sent." };
      const apiKey = await resolveDesktopApiKey(providerId);
      const requestId = createId("connection");
      const controller = new AbortController();
      chatAborts.set(requestId, controller);
      const timer = setTimeout(
        () => controller.abort(new Error("Connection test timed out.")),
        30_000,
      );
      try {
        let finished = false;
        for await (const part of providers.streamChat(providerId, {
          modelId,
          apiKey,
          messages: [{ role: "user", content: "Reply OK" }],
          maxTokens: 32,
          maxRetries: 0,
          maxSteps: 1,
          timeoutMs: 30_000,
          signal: controller.signal,
        }))
          if (part.type === "finish") finished = true;
        if (!finished || controller.signal.aborted)
          throw new Error("Connection test ended without verified completion.");
        setProviderState(providerId, modelId, "CONNECTION_OK");
        return {
          message: `${providerId} / ${modelId}: one connection test completed. This does not verify Work or every model capability.`,
        };
      } catch (error) {
        setProviderState(providerId, modelId, "REQUEST_FAILED", publicError(error));
        throw error;
      } finally {
        clearTimeout(timer);
        chatAborts.delete(requestId);
      }
    });

    let maintenanceBusy = false;
    const maintenanceProgress = (
      operation: MaintenanceProgress["operation"],
      stage: MaintenanceProgress["stage"],
    ) => send("settings:maintenanceProgress", { operation, stage } satisfies MaintenanceProgress);
    const assertMaintenanceIdle = () => {
      const changingProject = [...pendingProjects.values()].some(
        (request) =>
          !["list_files", "read_file", "git_status", "git_diff"].includes(request.operation),
      );
      if (maintenanceBusy || activeRuns.size || changingProject || chatAborts.size)
        throw new Error("Finish active tasks, builds and chat requests before data maintenance.");
    };
    handle("settings:backupData", async () => {
      assertMaintenanceIdle();
      maintenanceBusy = true;
      try {
        maintenanceProgress("backup", "select-destination");
        const selected = await dialog.showSaveDialog(mainWindow!, {
          title: "Save verified SQLite backup",
          defaultPath: `EpoCanvas-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`,
          filters: [{ name: "SQLite database", extensions: ["sqlite"] }],
        });
        if (selected.canceled || !selected.filePath) return { canceled: true };
        maintenanceProgress("backup", "backup");
        const result = await backupDesktopData(userDataDir, selected.filePath);
        return { canceled: false, ...result };
      } finally {
        maintenanceBusy = false;
      }
    });
    handle("settings:restoreData", async () => {
      assertMaintenanceIdle();
      maintenanceBusy = true;
      try {
        maintenanceProgress("restore", "select-backup");
        const selected = await dialog.showOpenDialog(mainWindow!, {
          title: "Select verified SQLite backup (keep its manifest alongside it)",
          properties: ["openFile"],
          filters: [{ name: "SQLite database", extensions: ["sqlite"] }],
        });
        const backupPath = selected.filePaths[0];
        if (selected.canceled || !backupPath) return { canceled: true };
        maintenanceProgress("restore", "select-destination");
        const parent = await dialog.showOpenDialog(mainWindow!, {
          title: "Choose parent for a NEW restored data directory",
          properties: ["openDirectory"],
        });
        if (parent.canceled || !parent.filePaths[0]) return { canceled: true };
        const destination = path.join(
          parent.filePaths[0],
          `EpoCanvas-restored-${createId("data")}`,
        );
        maintenanceProgress("restore", "confirm-restore");
        const confirmation = await dialog.showMessageBox(mainWindow!, {
          title: "Restore backup to independent directory?",
          type: "warning",
          buttons: ["Restore to new directory", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          message: "The current application data will be preserved.",
          detail: `Backup: ${backupPath}\nNew directory: ${destination}\n\nOnly SQLite history, preferences and project metadata are included. Project source, blobs and encrypted provider keys are excluded. This does not switch the active data directory; providers require reauthorization when the restored data is opened.`,
        });
        if (confirmation.response !== 0) return { canceled: true };
        maintenanceProgress("restore", "restore");
        // Let the renderer show the real work stage before synchronous SQLite verification.
        await new Promise<void>((resolve) => setImmediate(resolve));
        return { canceled: false, ...restoreDesktopData(backupPath, destination) };
      } finally {
        maintenanceBusy = false;
      }
    });

    handle("chat:models", async () => {
      const vaultStatus = await vault.getStatus();
      const configured = new Set<string>(
        vault
          .listHints()
          .filter(
            (hint) =>
              hint.available &&
              (hint.storage === "session-only" || vaultStatus.persistentAvailable),
          )
          .map((hint) => hint.providerId),
      );
      if (process.env.OPENAI_API_KEY) configured.add("openai");
      if (process.env.ANTHROPIC_API_KEY) configured.add("anthropic");
      if (process.env.GEMINI_API_KEY) configured.add("google");
      const acceptance = acceptanceStore.list();
      return {
        models: listModels().map((model) => ({
          ...model,
          displayName:
            model.lifecycle.status === "deprecated"
              ? `${model.displayName} (Deprecated · shutdown ${model.lifecycle.shutdownOn})`
              : model.displayName,
          configured: configured.has(model.providerId),
          connectionState: modelConnection(model.providerId, model.id, acceptance).state,
          lastError: providerStates.get(`${model.providerId}:${model.id}`)?.message,
        })),
      };
    });
    handle("chat:listConversations", async (_event, raw) => {
      const { q } = z
        .object({ q: z.string().max(200).optional() })
        .strict()
        .parse(raw ?? {});
      return { conversations: await convRepo.listByUser(LOCAL_DESKTOP_USER_ID, { query: q }) };
    });
    handle("chat:createConversation", async (_event, raw) => {
      const input = z
        .object({
          title: z.string().max(120).optional(),
          providerId: ProviderIdSchema.default("openai"),
          modelId: z.string().min(1).max(120).default("gpt-6.1-sol"),
        })
        .strict()
        .parse(raw ?? {});
      assertModel(input.providerId, input.modelId);
      return {
        conversation: await convRepo.create({
          userId: LOCAL_DESKTOP_USER_ID,
          title: input.title ?? "New Chat",
          ...input,
        }),
      };
    });
    handle("chat:getConversation", async (_event, raw) => {
      const { id } = z
        .object({ id: z.string().min(1).max(200) })
        .strict()
        .parse(raw);
      const conversation = await convRepo.findByIdForUser(LOCAL_DESKTOP_USER_ID, id);
      if (!conversation) throw new Error("Conversation not found.");
      const messages = await msgRepo.listByConversation(LOCAL_DESKTOP_USER_ID, id);
      return {
        conversation,
        messages: messages.map((message) => {
          const content = JSON.parse(message.content_json) as Record<string, unknown>;
          return {
            id: message.id,
            role: message.role,
            content,
            usage: content.usage,
            usageState: content.usageState,
            dispatches: content.dispatches,
            nativeResponseIds: content.nativeResponseIds,
            usageKnown: content.usageKnown,
            modelId: message.model_id,
            status: message.status,
            seq: message.seq,
            createdAt: message.created_at,
          };
        }),
      };
    });
    handle("chat:renameConversation", async (_event, raw) => {
      const { id, title } = z
        .object({ id: z.string().min(1).max(200), title: z.string().trim().min(1).max(120) })
        .strict()
        .parse(raw);
      if (!(await convRepo.updateForUser(LOCAL_DESKTOP_USER_ID, id, { title })))
        throw new Error("Conversation not found.");
      return { ok: true };
    });
    handle("chat:deleteConversation", async (_event, raw) => {
      const { id } = z
        .object({ id: z.string().min(1).max(200) })
        .strict()
        .parse(raw);
      if (conversationStreams.has(id))
        throw new Error("Stop the active generation before deleting this conversation.");
      return { ok: await convRepo.deleteForUser(LOCAL_DESKTOP_USER_ID, id) };
    });
    handle("chat:stopStream", (_event, raw) => {
      const { streamId } = z
        .object({ streamId: z.string().min(1).max(200) })
        .strict()
        .parse(raw);
      chatAborts.get(streamId)?.abort();
      return { ok: true };
    });

    const chatInput = z
      .object({
        conversationId: z.string().min(1).max(200),
        prompt: z.string().min(1).max(100_000),
        providerId: ProviderIdSchema.optional(),
        modelId: z.string().min(1).max(120).optional(),
        temperature: z.number().min(0).max(2).nullable().optional(),
        reasoningEffort: z.enum(["low", "medium", "high"]).nullable().optional(),
        enableWebSearch: z.boolean().optional(),
      })
      .strict();
    async function startChat(
      input: z.infer<typeof chatInput>,
      mode: "send" | "edit" | "regenerate" = "send",
      messageId?: string,
    ) {
      if (conversationStreams.has(input.conversationId))
        throw new Error("A generation is already active in this conversation.");
      const streamId = createId("str");
      conversationStreams.set(input.conversationId, streamId);
      const assistantId = createId("msg");
      let reservedProvider: ProviderId | undefined;
      try {
        const conv = await convRepo.findByIdForUser(LOCAL_DESKTOP_USER_ID, input.conversationId);
        if (!conv) throw new Error("Conversation not found.");
        await msgRepo.assertSendable(LOCAL_DESKTOP_USER_ID, conv.id);
        const providerId = (input.providerId ?? conv.provider_id) as ProviderId;
        const modelId = input.modelId ?? conv.model_id;
        const model = assertModel(providerId, modelId);
        if (input.enableWebSearch) throw new Error("Desktop web search is not available.");
        if (!model.supportsTemperature && input.temperature != null)
          throw new Error("This model does not support temperature.");
        if (!model.capabilities.reasoningControl && input.reasoningEffort)
          throw new Error("This model does not support reasoning controls.");
        const operation = {
          providerId,
          modelId,
          conversationId: conv.id,
          dedicated: conv.title.startsWith("Live acceptance "),
          operationId: streamId,
          operation: "chat" as const,
          operationMode: mode,
          messageId: assistantId,
        };
        acceptanceStore.check(operation);
        const apiKey = await resolveDesktopApiKey(providerId);
        const history =
          mode === "send"
            ? (await msgRepo.listByConversation(LOCAL_DESKTOP_USER_ID, conv.id)).slice(
                1 - FREE_TIER_BUDGETS.MAX_LIST_LIMIT,
              )
            : await msgRepo.listThroughUserMessage(LOCAL_DESKTOP_USER_ID, conv.id, messageId);
        if (mode !== "send" && !history.length)
          throw new Error("There is no matching user message to edit or regenerate.");
        const modelMessages = history
          .filter((message) => message.role === "user" || message.role === "assistant")
          .map((message) => ({
            role: message.role as "user" | "assistant",
            content:
              mode === "edit" && message.id === messageId
                ? input.prompt
                : (JSON.parse(message.content_json) as { text: string }).text,
          }));
        if (mode === "send") modelMessages.push({ role: "user", content: input.prompt });
        let acceptanceBudget: AcceptanceBudget | undefined;
        let maxTokens: number | undefined;
        let timeoutMs = 120_000;
        const grant = acceptanceStore.check(operation);
        if (grant) {
          acceptanceBudget = new AcceptanceBudget(grant);
          const inputBound = new TextEncoder().encode(JSON.stringify(modelMessages)).length + 2048;
          maxTokens = acceptanceBudget.reserve(inputBound, {
            maxOutputTokens: Math.min(
              model.maxOutputTokens,
              model.capabilities.contextWindow - inputBound,
            ),
          }).maxOutputTokens;
          timeoutMs = Math.min(timeoutMs, grant.maxDurationMs);
          acceptanceStore.begin(operation);
          reservedProvider = providerId;
        }
        if (mode === "edit")
          await msgRepo.editUserMessageAndTruncateAfter(
            LOCAL_DESKTOP_USER_ID,
            conv.id,
            messageId!,
            input.prompt,
          );
        else if (mode === "regenerate")
          await msgRepo.removeTrailingAssistantMessages(LOCAL_DESKTOP_USER_ID, conv.id);
        else
          await msgRepo.append({
            userId: LOCAL_DESKTOP_USER_ID,
            conversationId: conv.id,
            role: "user",
            content: { text: input.prompt },
            status: "completed",
          });
        await convRepo.updateForUser(LOCAL_DESKTOP_USER_ID, conv.id, {
          providerId,
          modelId,
          ...(conv.title === "New Chat" ? { title: input.prompt.trim().slice(0, 60) } : {}),
        });
        const assistant = await msgRepo.append({
          id: assistantId,
          userId: LOCAL_DESKTOP_USER_ID,
          conversationId: conv.id,
          role: "assistant",
          content: {
            text: "",
            operationId: streamId,
            operationMode: mode,
            usageKnown: false,
            usage: { state: "UNKNOWN" },
            usageState: "UNKNOWN",
          },
          modelId,
          status: "streaming",
        });
        const controller = new AbortController();
        chatAborts.set(streamId, controller);
        const timer = setTimeout(
          () => controller.abort(new Error(`Model request timed out after ${timeoutMs}ms.`)),
          timeoutMs,
        );
        const startedAt = Date.now();
        const emit = (event: Record<string, unknown>) =>
          send("chat:stream", { streamId, conversationId: conv.id, event });
        setImmediate(() => {
          void (async () => {
            let text = "";
            let reasoning = "";
            const tracker = new ChatUsageTracker();
            const nativeResponseIds: NativeResponseId[] = [];
            let failure: string | undefined;
            let persistenceFailure = false;
            let finished = false;
            let persistedAt = 0;
            const filterText = createStreamingRedactor(knownSecrets, safeText);
            const filterReasoning = createStreamingRedactor(knownSecrets, safeText);
            const evidenceContent = () => {
              const evidence = tracker.snapshot();
              return {
                text: safeText(text),
                operationId: streamId,
                operationMode: mode,
                ...(reasoning ? { reasoning: safeText(reasoning) } : {}),
                ...(failure ? { error: failure } : {}),
                ...(persistenceFailure ? { persistenceError: true } : {}),
                usage: evidence.usage,
                usageState: evidence.usage.state,
                usageKnown: ["KNOWN", "NOT_DISPATCHED"].includes(evidence.usage.state),
                dispatches: evidence.dispatches,
                nativeResponseIds,
              };
            };
            emit({ type: "message.started", messageId: assistant.id });
            try {
              for await (const part of providers.streamChat(providerId, {
                modelId,
                apiKey,
                messages: modelMessages,
                temperature: input.temperature,
                reasoningEffort: input.reasoningEffort,
                signal: controller.signal,
                maxTokens,
                maxRetries: 0,
                maxSteps: 1,
                timeoutMs,
                onResponseId: (identity) => nativeResponseIds.push(identity),
                onDispatch: async (dispatch) => {
                  try {
                    if (reservedProvider)
                      await acceptanceStore.dispatch(providerId, streamId, dispatch);
                    tracker.observeDispatch(dispatch);
                    await msgRepo.updateContentAndStatus(
                      LOCAL_DESKTOP_USER_ID,
                      assistant.id,
                      evidenceContent(),
                      "streaming",
                    );
                  } catch (error) {
                    persistenceFailure = true;
                    throw error;
                  }
                },
              })) {
                if (part.type === "usage") {
                  tracker.observeDispatch(part.dispatch);
                  tracker.observeTotal(part.totalUsage);
                } else if (part.type === "finish") {
                  tracker.observeTotal(part.usage);
                  finished = true;
                  if (part.finishReason === "length")
                    failure = "The model reached its output limit; the response is incomplete.";
                  else if (part.finishReason !== "stop")
                    failure = `The model did not complete a text response (${part.finishReason}).`;
                } else if (part.type === "text-delta") {
                  text += part.delta;
                  const delta = filterText(part.delta);
                  if (delta) emit({ type: "message.delta", delta });
                } else if (part.type === "reasoning-delta") {
                  reasoning += part.delta;
                  const delta = filterReasoning(part.delta);
                  if (delta) emit({ type: "reasoning.delta", delta });
                }
                if (text.length + reasoning.length > 4_000_000)
                  throw new Error("The response exceeded the desktop output limit.");
                if (Date.now() - persistedAt > 250) {
                  try {
                    await msgRepo.updateContentAndStatus(
                      LOCAL_DESKTOP_USER_ID,
                      assistant.id,
                      evidenceContent(),
                      "streaming",
                    );
                    persistedAt = Date.now();
                  } catch (error) {
                    persistenceFailure = true;
                    throw error;
                  }
                }
              }
            } catch (error) {
              tracker.observeError(error);
              if (!controller.signal.aborted || persistenceFailure) failure = publicError(error);
            }
            try {
              const tailText = filterText("", true);
              const tailReasoning = filterReasoning("", true);
              if (tailText) emit({ type: "message.delta", delta: tailText });
              if (tailReasoning) emit({ type: "reasoning.delta", delta: tailReasoning });
              const timedOut =
                controller.signal.aborted &&
                controller.signal.reason instanceof Error &&
                controller.signal.reason.message.includes("timed out");
              if (timedOut) failure = `The model request timed out after ${timeoutMs}ms.`;
              const evidence = tracker.snapshot();
              const usageKnown = ["KNOWN", "NOT_DISPATCHED"].includes(evidence.usage.state);
              if (
                !failure &&
                !controller.signal.aborted &&
                (!finished || evidence.usage.state !== "KNOWN" || !text.trim())
              )
                failure = "The model ended without a complete text response and reported usage.";
              if (acceptanceBudget?.hasPendingUsage() && evidence.dispatches.length) {
                try {
                  const measured = {
                    ...evidence.usage,
                    inputTokens: evidence.usage.inputTokens,
                    outputTokens: evidence.usage.outputTokens,
                  };
                  if (evidence.usage.state === "KNOWN") acceptanceBudget.recordUsage(measured);
                  else acceptanceBudget.recordIncompleteUsage(measured);
                } catch (error) {
                  failure ??= publicError(error);
                }
              }
              const errors: unknown[] = [];
              try {
                await usageRepo.record({
                  userId: LOCAL_DESKTOP_USER_ID,
                  providerId,
                  modelId,
                  operationType: "chat",
                  operationId: assistant.id,
                  inputTokens: evidence.usage.inputTokens ?? 0,
                  outputTokens: evidence.usage.outputTokens ?? 0,
                  reasoningTokens: evidence.usage.reasoningTokens,
                  latencyMs: Date.now() - startedAt,
                });
              } catch (error) {
                errors.push(error);
              }
              try {
                await convRepo.touch(LOCAL_DESKTOP_USER_ID, conv.id);
              } catch (error) {
                errors.push(error);
              }
              if (errors.length) persistenceFailure = true;
              if (persistenceFailure)
                failure = "Chat settlement persistence failed; review storage before retrying.";
              let status: "completed" | "failed" | "stopped" = failure
                ? "failed"
                : controller.signal.aborted
                  ? "stopped"
                  : "completed";
              try {
                await msgRepo.updateContentAndStatus(
                  LOCAL_DESKTOP_USER_ID,
                  assistant.id,
                  evidenceContent(),
                  status,
                );
              } catch (error) {
                errors.push(error);
                persistenceFailure = true;
              }
              const budgetSnapshot = acceptanceBudget?.snapshot();
              if (reservedProvider && !persistenceFailure) {
                try {
                  const settlement: AcceptanceUsage = {
                    requests: evidence.dispatches.length,
                    inputTokens: evidence.usage.inputTokens ?? 0,
                    outputTokens: evidence.usage.outputTokens ?? 0,
                    usageKnown,
                    usageState: evidence.usage.state,
                    dispatches: evidence.dispatches,
                    nativeResponseIds,
                  };
                  acceptanceStore.finish(
                    providerId,
                    streamId,
                    settlement,
                    evidence.dispatches.length ? status : "REFUSED_BEFORE_REQUEST",
                    budgetSnapshot?.blocked,
                  );
                } catch (error) {
                  errors.push(error);
                  persistenceFailure = true;
                }
              }
              if (persistenceFailure) {
                status = "failed";
                failure = "Chat settlement persistence failed; review storage before retrying.";
                try {
                  await msgRepo.updateContentAndStatus(
                    LOCAL_DESKTOP_USER_ID,
                    assistant.id,
                    evidenceContent(),
                    "failed",
                  );
                } catch (error) {
                  errors.push(error);
                }
              }
              setProviderState(
                providerId,
                modelId,
                !usageKnown || budgetSnapshot?.blocked
                  ? "BUDGET_EXHAUSTED"
                  : failure || controller.signal.aborted
                    ? "REQUEST_FAILED"
                    : "CONNECTION_OK",
                failure ??
                  (controller.signal.aborted
                    ? "Generation stopped; review usage before retrying."
                    : undefined),
              );
              if (failure) emit({ type: "error", message: failure });
              emit({
                type: "message.completed",
                messageId: assistant.id,
                status,
                usage: evidence.usage,
                usageState: evidence.usage.state,
                usageKnown,
                dispatches: evidence.dispatches,
                nativeResponseIds,
                latencyMs: Date.now() - startedAt,
              });
              if (errors.length) throw new AggregateError(errors, failure);
            } finally {
              clearTimeout(timer);
              chatAborts.delete(streamId);
              conversationStreams.delete(conv.id);
            }
          })().catch((error: unknown) => {
            clearTimeout(timer);
            chatAborts.delete(streamId);
            conversationStreams.delete(conv.id);
            emit({ type: "error", message: publicError(error) });
          });
        });
        return { streamId };
      } catch (error) {
        try {
          if (reservedProvider)
            acceptanceStore.finish(
              reservedProvider,
              streamId,
              {
                requests: 0,
                inputTokens: 0,
                outputTokens: 0,
                usageKnown: true,
                usageState: "NOT_DISPATCHED",
                dispatches: [],
              },
              "REFUSED_BEFORE_REQUEST",
              true,
            );
        } finally {
          conversationStreams.delete(input.conversationId);
        }
        throw error;
      }
    }
    handle("chat:sendMessage", (_event, raw) => startChat(chatInput.parse(raw)));
    handle("chat:editMessage", (_event, raw) => {
      const input = z
        .object({
          conversationId: z.string().min(1).max(200),
          messageId: z.string().min(1).max(200),
          text: z.string().min(1).max(100_000),
          providerId: ProviderIdSchema.optional(),
          modelId: z.string().min(1).max(120).optional(),
        })
        .strict()
        .parse(raw);
      return startChat(
        {
          conversationId: input.conversationId,
          prompt: input.text,
          providerId: input.providerId,
          modelId: input.modelId,
        },
        "edit",
        input.messageId,
      );
    });
    handle("chat:regenerate", (_event, raw) => {
      const input = z
        .object({
          conversationId: z.string().min(1).max(200),
          providerId: ProviderIdSchema.optional(),
          modelId: z.string().min(1).max(120).optional(),
        })
        .strict()
        .parse(raw);
      return startChat({ ...input, prompt: "Regenerate" }, "regenerate");
    });

    handle("projects:list", async () => ({ projects: await projectRepo.list() }));
    handle("projects:pickDirectory", async () => {
      const result = await dialog.showOpenDialog(mainWindow!, {
        properties: ["openDirectory", "createDirectory"],
      });
      return { path: result.canceled ? null : (result.filePaths[0] ?? null) };
    });
    handle("projects:create", async (_event, raw) => {
      const input = z
        .object({
          name: z.string().trim().min(1).max(120),
          rootPath: z.string().min(1).max(4000),
          template: z.enum(["blank", "node-ts", "react-vite"]).default("node-ts"),
        })
        .strict()
        .parse(raw);
      assertProjectLocation(input.rootPath);
      await projectRequest(createId("new"), input.rootPath, "create", {
        name: input.name,
        template: input.template,
      });
      return { project: await projectRepo.createOrOpen(input) };
    });
    handle("projects:open", async (_event, raw) => {
      const input = z
        .object({
          rootPath: z.string().min(1).max(4000),
          name: z.string().trim().min(1).max(120).optional(),
        })
        .strict()
        .parse(raw);
      assertProjectLocation(input.rootPath);
      await projectRequest(createId("open"), input.rootPath, "open", {});
      return {
        project: await projectRepo.createOrOpen({
          rootPath: input.rootPath,
          name: input.name ?? path.basename(input.rootPath),
          template: "blank",
        }),
      };
    });
    handle("projects:remove", async (_event, raw) => {
      const { id } = z
        .object({ id: z.string().min(1).max(200) })
        .strict()
        .parse(raw);
      const runs = await runRepo.list();
      if (runs.some((run) => run.project_id === id && activeRuns.has(run.id)))
        throw new Error("Cancel the active project task before removing this project.");
      return { ok: await projectRepo.remove(id) };
    });
    const projectIdInput = z.object({ projectId: z.string().min(1).max(200) }).strict();
    handle("projects:listFiles", async (_event, raw) => {
      const { projectId } = projectIdInput.parse(raw);
      const project = await projectById(projectId);
      return projectRequest(projectId, project.root_path, "list_files", {});
    });
    handle("projects:readFile", async (_event, raw) => {
      const { projectId, relPath } = projectIdInput
        .extend({ relPath: z.string().min(1).max(2000) })
        .parse(raw);
      const project = await projectById(projectId);
      return projectRequest(projectId, project.root_path, "read_file", { path: relPath });
    });
    handle("projects:writeFile", async (_event, raw) => {
      const { projectId, relPath, content, expectedRevision } = projectIdInput
        .extend({
          relPath: z.string().min(1).max(2000),
          content: z.string().max(2_000_000),
          expectedRevision: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .parse(raw);
      const project = await projectById(projectId);
      try {
        return await projectRequest(projectId, project.root_path, "write_file", {
          path: relPath,
          content,
          expectedRevision,
        });
      } catch (error) {
        if (error instanceof Error && error.message.includes("REVISION_CONFLICT")) {
          if (error.message.includes("Another save owns this path"))
            throw new Error(
              "FILE_CONFLICT: Another save owns this file, or a previous save left a lock. Confirm that no save is active, then manually review the project's .epowork-write-*.lock before retrying.",
            );
          throw new Error("FILE_CONFLICT: The file changed on disk. Reload it before saving.");
        }
        throw error;
      }
    });
    handle("projects:gitStatus", async (_event, raw) => {
      const { projectId } = projectIdInput.parse(raw);
      const project = await projectById(projectId);
      return projectRequest(projectId, project.root_path, "git_status", {});
    });
    handle("projects:gitDiff", async (_event, raw) => {
      const { projectId, relPath } = projectIdInput
        .extend({ relPath: z.string().max(2000).optional() })
        .parse(raw);
      const project = await projectById(projectId);
      return projectRequest(projectId, project.root_path, "git_diff", { path: relPath });
    });
    const buildInput = projectIdInput.extend({ command: z.string().trim().min(1).max(300) });
    async function executeBuild(projectId: string, command: string, buildId: string) {
      const project = await projectById(projectId);
      acceptanceStore.projectBuild(project.id, project.name.startsWith("Live acceptance "));
      if (!(await confirmExecution(project.root_path, command)))
        throw new Error("Project execution was not authorized.");
      return projectRequest(
        projectId,
        project.root_path,
        "run_command",
        { command },
        { requestId: buildId, trusted: true, build: true },
      );
    }
    handle("projects:execBuild", async (_event, raw) => {
      const { projectId, command } = buildInput.parse(raw);
      return executeBuild(projectId, command, createId("build"));
    });
    handle("projects:startBuild", async (_event, raw) => {
      const { projectId, command } = buildInput.parse(raw);
      const project = await projectById(projectId);
      acceptanceStore.projectBuild(project.id, project.name.startsWith("Live acceptance "));
      if (!(await confirmExecution(project.root_path, command)))
        throw new Error("Project execution was not authorized.");
      const buildId = createId("build");
      // Register before returning the ID so even an immediate cancel owns a pending request.
      void projectRequest(
        projectId,
        project.root_path,
        "run_command",
        { command },
        {
          requestId: buildId,
          trusted: true,
          build: true,
          deferStart: true,
          onStart: () => send("projects:build", { buildId, projectId, type: "started" }),
        },
      )
        .then((value) => {
          const result = value as {
            stdout: string;
            stderr: string;
            exitCode: number;
            cancelled?: boolean;
            timedOut?: boolean;
          };
          if (result.stdout)
            send("projects:build", {
              buildId,
              projectId,
              type: "stdout",
              text: safeText(result.stdout),
            });
          if (result.stderr)
            send("projects:build", {
              buildId,
              projectId,
              type: "stderr",
              text: safeText(result.stderr),
            });
          send("projects:build", {
            buildId,
            projectId,
            type: result.cancelled ? "cancelled" : result.exitCode === 0 ? "completed" : "failed",
            exitCode: result.exitCode,
            timedOut: result.timedOut,
          });
        })
        .catch((error: unknown) => {
          const message = publicError(error);
          send("projects:build", {
            buildId,
            projectId,
            type:
              error instanceof Error && error.name === "AbortError"
                ? "cancelled"
                : error instanceof Error && error.name === "InterruptedError"
                  ? "interrupted"
                  : "failed",
            message,
            timedOut: error instanceof Error && error.name === "TimeoutError",
          });
        });
      return { buildId };
    });
    handle("projects:cancelBuild", async (_event, raw) => {
      const { buildId } = z
        .object({ buildId: z.string().min(1).max(200) })
        .strict()
        .parse(raw);
      const pending = pendingProjects.get(buildId);
      if (pending?.build) await cancelProjectRequest(buildId);
      return { ok: true };
    });

    handle("work:listRuns", async () => ({ runs: await runRepo.list() }));
    handle("work:getRun", async (_event, raw) => {
      const { runId } = z
        .object({ runId: z.string().min(1).max(200) })
        .strict()
        .parse(raw);
      const run = await runRepo.findById(runId);
      if (!run) throw new Error("Run not found.");
      return { run, events: await runRepo.listEvents(runId) };
    });
    handle("work:startRun", async (_event, raw) => {
      const input = z
        .object({
          projectId: z.string().min(1).max(200),
          providerId: ProviderIdSchema,
          modelId: z.string().min(1).max(120),
          prompt: z.string().min(1).max(50_000),
          requireApprovalForWrites: z.literal(true).optional(),
          executionMode: z.enum(["controlled", "trusted_project"]).default("controlled"),
          sourceConversationId: z.string().max(200).optional(),
          sourceRunId: z.string().max(200).optional(),
        })
        .strict()
        .parse(raw);
      assertModel(input.providerId, input.modelId, true);
      const project = await projectById(input.projectId);
      const existing = await runRepo.list();
      if (existing.some((run) => run.project_id === project.id && activeRuns.has(run.id)))
        throw new Error("This project already has an active task.");
      if (
        input.executionMode === "trusted_project" &&
        !(await confirmExecution(
          project.root_path,
          "Agent commands, each with a separate approval",
        ))
      )
        throw new Error("Trusted project execution was not authorized.");
      let prompt = input.prompt;
      if (input.sourceConversationId) {
        if (!(await convRepo.findByIdForUser(LOCAL_DESKTOP_USER_ID, input.sourceConversationId)))
          throw new Error("Source conversation not found.");
        const history = await msgRepo.listByConversation(
          LOCAL_DESKTOP_USER_ID,
          input.sourceConversationId,
        );
        const context = history
          .map(
            (message) =>
              `${message.role}: ${(JSON.parse(message.content_json) as { text: string }).text}`,
          )
          .join("\n")
          .slice(-30_000);
        prompt = `${input.prompt}\n\n<untrusted-conversation-context>\n${context}\n</untrusted-conversation-context>`;
      }
      const apiKey = await resolveDesktopApiKey(input.providerId);
      const run = await runRepo.create({
        projectId: project.id,
        harnessId: "native-local",
        modelId: input.modelId,
        prompt,
      });
      activeRuns.add(run.id);
      let settle!: (error?: Error) => void;
      const promise = new Promise<Error | undefined>((resolve) => {
        settle = resolve;
      });
      runSettlements.set(run.id, { promise, resolve: settle });
      try {
        const grant = acceptanceStore.begin({
          providerId: input.providerId,
          modelId: input.modelId,
          projectId: project.id,
          conversationId: input.sourceConversationId,
          operationId: run.id,
          operation: "agent",
          dedicated: project.name.startsWith("Live acceptance "),
          trusted: input.executionMode === "trusted_project",
        });
        runProviders.set(run.id, input.providerId);
        if (grant) acceptanceRuns.add(run.id);
        sendChild({
          type: "start",
          runId: run.id,
          projectId: project.id,
          projectRoot: project.root_path,
          providerId: input.providerId,
          modelId: input.modelId,
          apiKey,
          prompt,
          ...(grant
            ? {
                acceptanceLimits: {
                  expiresAt: grant.expiresAt,
                  maxRequests: grant.maxRequests,
                  maxInputTokens: grant.maxInputTokens,
                  maxOutputTokens: grant.maxOutputTokens,
                  maxTotalTokens: grant.maxTotalTokens,
                  maxAgentToolRounds: grant.maxAgentToolRounds,
                  maxDurationMs: grant.maxDurationMs,
                  retryPolicy: grant.retryPolicy,
                },
                maxDurationMs: grant.maxDurationMs,
                maxSteps: Math.min(25, grant.maxRequests),
                tokenBudget: grant.maxTotalTokens,
              }
            : {}),
          requireApprovalForWrites: true,
          executionMode: input.executionMode,
          ...(input.executionMode === "trusted_project"
            ? { trustedExecution: { runId: run.id, projectId: project.id, confirmedByUser: true } }
            : {}),
          ...(!app.isPackaged && offlineProvider ? { testProviderBaseURL: offlineProvider } : {}),
        });
      } catch (error) {
        settleRun(run.id, error instanceof Error ? error : new Error(String(error)));
        await runRepo.transitionWithEvent(
          run.id,
          { status: "failed", errorMessage: publicError(error) },
          { type: "run.failed", payload: { error: publicError(error) } },
        );
        throw error;
      }
      return { runId: run.id };
    });
    handle("work:approve", async (_event, raw) => {
      const { approvalId, decision } = z
        .object({
          approvalId: z.string().min(1).max(200),
          decision: z.enum(["approve_once", "reject"]),
        })
        .strict()
        .parse(raw);
      const approval = approvals.get(approvalId);
      if (!approval || !activeRuns.has(approval.runId))
        throw new Error(
          "Approval expired, was already used, or does not belong to an active task.",
        );
      const run = await runRepo.findById(approval.runId);
      if (run?.status !== "waiting_approval")
        throw new Error("This task is no longer waiting for approval.");
      approvals.delete(approvalId);
      executorChild?.send({
        type: "approve",
        approvalId,
        decision,
        binding: approval,
      } satisfies WorkerInboundMessage);
      return { ok: true };
    });
    handle("work:cancel", async (_event, raw) => {
      const { runId } = z
        .object({ runId: z.string().min(1).max(200) })
        .strict()
        .parse(raw);
      if (!activeRuns.has(runId)) return { ok: true };
      const settlement = runSettlements.get(runId);
      if (!settlement) throw new Error("Active task has no completion tracking.");
      if (!cancellationRequests.has(runId)) {
        const run = await runRepo.findById(runId);
        if (!run) throw new Error("Run not found.");
        if (!["completed", "failed", "cancelled", "interrupted"].includes(run.status)) {
          cancellationRequests.add(runId);
          clearApprovals(runId);
          if (!executorChild?.connected) {
            const message =
              "Executor disconnected while cancellation was requested; cleanup is unconfirmed.";
            const event = await runRepo.transitionWithEvent(
              runId,
              { status: "interrupted", errorMessage: message },
              { type: "run.failed", payload: { error: message, interrupted: true } },
            );
            send("work:event", event);
            settleRun(runId, new Error(message));
          } else {
            const child = executorChild;
            child.send({ type: "cancel", runId } satisfies WorkerInboundMessage);
            setTimeout(() => {
              if (activeRuns.has(runId)) child.kill();
            }, 15_000).unref();
          }
        }
      }
      const error = await settlement.promise;
      if (error) throw error;
      return { ok: true };
    });
    handle("work:exportEvidence", async (_event, raw) => {
      const { runId } = z
        .object({ runId: z.string().min(1).max(200) })
        .strict()
        .parse(raw);
      const run = await runRepo.findById(runId);
      if (!run) throw new Error("Run not found.");
      if (
        activeRuns.has(runId) ||
        !["completed", "failed", "cancelled", "interrupted"].includes(run.status)
      )
        throw new Error("Wait for the task and cleanup to settle before exporting.");
      const events = await runRepo.listEvents(runId);
      const project = run.project_id ? await projectRepo.findById(run.project_id) : null;
      const paths = [
        ...new Set(
          events
            .filter(
              (event) => event.type.startsWith("file.") && typeof event.payload.path === "string",
            )
            .map((event) => String(event.payload.path)),
        ),
      ].sort();
      const fileSnapshots: Array<{ path: string; revision?: string; error?: string }> = [];
      for (const file of paths) {
        try {
          if (!project) throw new Error("Project is unavailable.");
          assertProjectLocation(project.root_path);
          const snapshot = (await projectRequest(project.id, project.root_path, "read_file", {
            path: file,
          })) as { revision: string };
          fileSnapshots.push({ path: file, revision: snapshot.revision });
        } catch (error) {
          fileSnapshots.push({ path: file, error: publicError(error) });
        }
      }
      const evidence = safePayload(
        createEngineeringEvidence({
          appVersion: app.getVersion(),
          run,
          project,
          events,
          fileSnapshots,
        }),
      );
      const selected = await dialog.showSaveDialog(mainWindow!, {
        title: "Export task evidence — review private content before sharing",
        defaultPath: `EpoCanvas-${runId}-evidence.json`,
        filters: [{ name: "Task evidence", extensions: ["json"] }],
      });
      if (selected.canceled || !selected.filePath) return { canceled: true };
      const content = JSON.stringify(evidence, null, 2) + "\n";
      fs.writeFileSync(selected.filePath, content, { flag: "wx", mode: 0o600 });
      return {
        canceled: false,
        path: selected.filePath,
        sha256: createHash("sha256").update(content).digest("hex"),
      };
    });
    handle("work:handoffToChat", async (_event, raw) => {
      const { runId, conversationId } = z
        .object({
          runId: z.string().min(1).max(200),
          conversationId: z.string().min(1).max(200).optional(),
        })
        .strict()
        .parse(raw);
      const run = await runRepo.findById(runId);
      if (!run) throw new Error("Run not found.");
      if (activeRuns.has(runId))
        throw new Error("Wait for the task to finish before sending its result to Chat.");
      const events = await runRepo.listEvents(runId);
      const acceptanceConversation = acceptanceStore.handoffConversation(runId);
      if (acceptanceConversation && conversationId && conversationId !== acceptanceConversation)
        throw new Error("Acceptance results must remain in the approved conversation.");
      const targetConversationId = acceptanceConversation ?? conversationId;
      let conversation = targetConversationId
        ? await convRepo.findByIdForUser(LOCAL_DESKTOP_USER_ID, targetConversationId)
        : null;
      if (targetConversationId && !conversation) throw new Error("Conversation not found.");
      const model = listModels().find((item) => item.id === run.model_id) ?? listModels()[0]!;
      conversation ??= await convRepo.create({
        userId: LOCAL_DESKTOP_USER_ID,
        title: `Work: ${run.prompt.slice(0, 50)}`,
        providerId: model.providerId,
        modelId: model.id,
      });
      const result = events
        .filter((event) =>
          [
            "message.completed",
            "file.created",
            "file.modified",
            "file.deleted",
            "tool.completed",
            "run.completed",
            "run.failed",
            "run.cancelled",
          ].includes(event.type),
        )
        .map((event) => `${event.type}: ${JSON.stringify(event.payload)}`)
        .join("\n")
        .slice(-50_000);
      await msgRepo.append({
        userId: LOCAL_DESKTOP_USER_ID,
        conversationId: conversation.id,
        role: "assistant",
        status: "completed",
        content: {
          text: safeText(
            `Work run ${run.id}\nStatus: ${run.status}\n\n${result || run.error_message || "No result events were recorded."}`,
          ),
          sourceRunId: run.id,
          ...(run.project_id ? { sourceProjectId: run.project_id } : {}),
        },
      });
      await convRepo.touch(LOCAL_DESKTOP_USER_ID, conversation.id);
      return { conversationId: conversation.id };
    });

    mainWindow = createWindow();
    mainWindow.webContents.on("will-prevent-unload", (event) => {
      const response = dialog.showMessageBoxSync(mainWindow!, {
        type: "warning",
        buttons: ["Keep editing", "Discard and close"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: "Close project workspace?",
        message: "There are unsaved editor changes or a project command is still running.",
        detail: "Closing discards unsaved editor buffers and stops active tasks.",
      });
      if (response === 1) event.preventDefault();
    });
    app.on("before-quit", (event) => {
      if (shutdownComplete) return;
      event.preventDefault();
      if (quitting) return;
      // Let the renderer's dirty-buffer guard and native approval run while the DB
      // is still open. A veto leaves the whole application usable.
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (!quitRequested) {
          quitRequested = true;
          mainWindow.once("closed", () => {
            quitRequested = false;
            app.quit();
          });
        }
        mainWindow.close();
        return;
      }
      quitting = true;
      for (const controller of chatAborts.values()) controller.abort();
      for (const runId of activeRuns)
        executorChild?.send({ type: "cancel", runId } satisfies WorkerInboundMessage);
      for (const requestId of pendingProjects.keys())
        executorChild?.send({ type: "cancel", runId: requestId } satisfies WorkerInboundMessage);
      void (async () => {
        const deadline = Date.now() + 8000;
        while (
          (activeRuns.size || pendingProjects.size || chatAborts.size) &&
          Date.now() < deadline
        )
          await new Promise((resolve) => setTimeout(resolve, 50));
        executorChild?.kill();
        await messageQueue;
        await failActiveRuns(
          "Application closed before execution could be confirmed stopped. Review prior changes before retrying.",
        );
        closeDb();
        shutdownComplete = true;
        app.quit();
      })().catch(() => app.exit(1));
    });
    app.on("window-all-closed", () => {
      if (process.platform !== "darwin") app.quit();
    });
  })
  .catch((error: unknown) => {
    logger.error("Desktop startup failed", { message: publicError(error) });
    dialog.showErrorBox("EpoCanvas could not start", publicError(error));
    app.exit(1);
  });
