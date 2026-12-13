import type { AcceptanceAuthorization } from "@ai-workspace/providers";
import type { DesktopAcceptanceStore, DesktopScope } from "./acceptance-store.js";
import type { AgentEvent, ProviderId } from "@ai-workspace/contracts";
import { contextBridge, ipcRenderer } from "electron";

export type MaintenanceProgress = {
  operation: "backup" | "restore";
  stage: "select-backup" | "select-destination" | "confirm-restore" | "backup" | "restore";
};

export interface DesktopBridge {
  getInfo(): Promise<{
    appVersion: string;
    platform: string;
    vaultMode: string;
    dbPath: string;
    storageLocation: string;
    electronVersion: string;
    chromeVersion: string;
    nodeVersion: string;
    executionBoundary: string;
  }>;
  settings: {
    get(): Promise<{
      vaultMode: string;
      vaultStatus: { persistentAvailable: boolean; backend: string; reason?: string };
      providers: Array<{
        providerId: ProviderId;
        keyHint: string;
        mode: string;
        updatedAt: string;
        storage?: "persistent" | "session-only";
        available?: boolean;
        error?: string;
      }>;
      acceptance: ReturnType<DesktopAcceptanceStore["list"]>;
      connections: Array<{
        providerId: ProviderId;
        modelId: string;
        state: string;
        message?: string;
        checkedAt?: string;
      }>;
      modelPreferences: {
        defaultProviderId: ProviderId;
        defaultModelId: string;
        temperature: number | null;
        reasoningEffort: "low" | "medium" | "high" | null;
      };
    }>;
    authorizeAcceptance(
      input: Omit<
        AcceptanceAuthorization,
        "version" | "id" | "approvedAt" | "expiresAt" | "retryPolicy"
      > & { scopes: DesktopScope[] },
    ): Promise<{ id: string }>;
    saveApiKey(
      providerId: ProviderId,
      apiKey: string,
      storage?: "persistent" | "session-only",
    ): Promise<{ providerId: ProviderId; keyHint: string }>;
    deleteApiKey(providerId: ProviderId): Promise<{ ok: boolean }>;
    saveModelPreferences(input: {
      defaultProviderId: ProviderId;
      defaultModelId: string;
      temperature?: number | null;
      reasoningEffort?: "low" | "medium" | "high" | null;
    }): Promise<{ ok: boolean }>;
    testConnection(providerId: ProviderId, modelId: string): Promise<{ message: string }>;
    onMaintenanceProgress(listener: (event: MaintenanceProgress) => void): () => void;
    backupData(): Promise<{
      canceled: boolean;
      path?: string;
      manifestPath?: string;
      sha256?: string;
      bytes?: number;
      scope?: string;
    }>;
    restoreData(): Promise<{
      canceled: boolean;
      dataDirectory?: string;
      database?: string;
      sha256?: string;
      scope?: string;
      requiresProviderReauthorization?: boolean;
    }>;
  };
  chat: {
    models(): Promise<{
      models: Array<{
        id: string;
        providerId: ProviderId;
        displayName: string;
        description?: string;
        supportsTemperature: boolean;
        capabilities: {
          streaming: boolean;
          toolCalling: boolean;
          imageInput: boolean;
          reasoningControl: boolean;
          contextWindow: number;
        };
        configured: boolean;
        connectionState: string;
        lastError?: string;
      }>;
    }>;
    listConversations(q?: string): Promise<{
      conversations: Array<{
        id: string;
        title: string;
        provider_id: string;
        model_id: string;
        updated_at: string;
      }>;
    }>;
    createConversation(input: {
      title?: string;
      providerId: ProviderId;
      modelId: string;
    }): Promise<{
      conversation: { id: string; title: string; provider_id: string; model_id: string };
    }>;
    getConversation(id: string): Promise<{
      conversation: { id: string; title: string; provider_id: string; model_id: string };
      messages: Array<{
        id: string;
        role: "user" | "assistant" | "system";
        content: { text: string; reasoning?: string; error?: string };
        modelId: string | null;
        status: string;
        seq: number;
        createdAt: string;
        usageKnown?: boolean;
        usage?: { inputTokens: number; outputTokens: number; reasoningTokens?: number };
      }>;
    }>;
    editMessage(input: {
      conversationId: string;
      messageId: string;
      text: string;
      providerId?: ProviderId;
      modelId?: string;
    }): Promise<{ streamId: string }>;
    regenerate(input: {
      conversationId: string;
      providerId?: ProviderId;
      modelId?: string;
    }): Promise<{ streamId: string }>;
    renameConversation(id: string, title: string): Promise<{ ok: boolean }>;
    deleteConversation(id: string): Promise<{ ok: boolean }>;
    sendMessage(input: {
      conversationId: string;
      prompt: string;
      providerId?: ProviderId;
      modelId?: string;
      temperature?: number | null;
      reasoningEffort?: "low" | "medium" | "high" | null;
      enableWebSearch?: boolean;
    }): Promise<{ streamId: string }>;
    stopStream(streamId: string): Promise<{ ok: boolean }>;
    onStreamEvent(
      listener: (payload: {
        streamId: string;
        conversationId: string;
        event: {
          type: string;
          messageId?: string;
          delta?: string;
          toolCallId?: string;
          toolName?: string;
          input?: unknown;
          output?: unknown;
          message?: string;
          status?: string;
          usageKnown?: boolean;
          usage?: { inputTokens: number; outputTokens: number; reasoningTokens?: number };
          latencyMs?: number;
        };
      }) => void,
    ): () => void;
  };
  projects: {
    list(): Promise<{
      projects: Array<{
        id: string;
        name: string;
        root_path: string;
        template: string;
        updated_at: string;
      }>;
    }>;
    pickDirectory(): Promise<{ path: string | null }>;
    create(input: {
      name: string;
      rootPath: string;
      template: "blank" | "node-ts" | "react-vite";
    }): Promise<{
      project: { id: string; name: string; root_path: string; template: string };
    }>;
    open(input: {
      rootPath: string;
      name?: string;
    }): Promise<{ project: { id: string; name: string; root_path: string; template: string } }>;
    remove(id: string): Promise<{ ok: boolean }>;
    listFiles(projectId: string): Promise<{ files: string[] }>;
    readFile(projectId: string, relPath: string): Promise<{ content: string; revision: string }>;
    writeFile(
      projectId: string,
      relPath: string,
      content: string,
      expectedRevision?: string,
    ): Promise<{ created: boolean; bytes: number; revision: string }>;
    startBuild(projectId: string, command: string): Promise<{ buildId: string }>;
    cancelBuild(buildId: string): Promise<{ ok: boolean }>;
    onBuildEvent(
      listener: (event: {
        buildId: string;
        projectId: string;
        type:
          | "started"
          | "stdout"
          | "stderr"
          | "completed"
          | "cancelled"
          | "failed"
          | "interrupted"
          | "error";
        text?: string;
        exitCode?: number;
        message?: string;
        timedOut?: boolean;
      }) => void,
    ): () => void;
    gitStatus(projectId: string): Promise<{ stdout: string; clean: boolean }>;
    gitDiff(projectId: string, relPath?: string): Promise<{ diff: string }>;
    execBuild(
      projectId: string,
      command: string,
    ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  };
  work: {
    listRuns(): Promise<{
      runs: Array<{
        id: string;
        project_id: string | null;
        model_id: string;
        status: string;
        prompt: string;
        error_message: string | null;
        created_at: string;
      }>;
    }>;
    getRun(runId: string): Promise<{
      run: {
        id: string;
        project_id: string | null;
        model_id: string;
        status: string;
        prompt: string;
        error_message: string | null;
      };
      events: AgentEvent[];
    }>;
    startRun(input: {
      projectId: string;
      providerId: ProviderId;
      modelId: string;
      prompt: string;
      requireApprovalForWrites?: boolean;
      executionMode?: "controlled" | "trusted_project";
      sourceConversationId?: string;
      sourceRunId?: string;
    }): Promise<{ runId: string }>;
    exportEvidence(runId: string): Promise<{ canceled: boolean; path?: string; sha256?: string }>;
    handoffToChat(runId: string, conversationId?: string): Promise<{ conversationId: string }>;
    approve(approvalId: string, decision: "approve_once" | "reject"): Promise<{ ok: boolean }>;
    cancel(runId: string): Promise<{ ok: boolean }>;
    onWorkEvent(listener: (event: AgentEvent) => void): () => void;
  };
}

const bridge: DesktopBridge = {
  getInfo: () => ipcRenderer.invoke("app:getInfo"),
  settings: {
    get: () => ipcRenderer.invoke("settings:get"),
    authorizeAcceptance: (input) => ipcRenderer.invoke("settings:authorizeAcceptance", input),
    saveApiKey: (providerId, apiKey, storage) =>
      ipcRenderer.invoke("settings:saveApiKey", { providerId, apiKey, storage }),
    deleteApiKey: (providerId) => ipcRenderer.invoke("settings:deleteApiKey", { providerId }),
    saveModelPreferences: (input) => ipcRenderer.invoke("settings:saveModelPreferences", input),
    testConnection: (providerId, modelId) =>
      ipcRenderer.invoke("settings:testConnection", { providerId, modelId }),
    onMaintenanceProgress: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: MaintenanceProgress) =>
        listener(payload);
      ipcRenderer.on("settings:maintenanceProgress", wrapped);
      return () => ipcRenderer.removeListener("settings:maintenanceProgress", wrapped);
    },
    backupData: () => ipcRenderer.invoke("settings:backupData"),
    restoreData: () => ipcRenderer.invoke("settings:restoreData"),
  },
  chat: {
    models: () => ipcRenderer.invoke("chat:models"),
    listConversations: (q) => ipcRenderer.invoke("chat:listConversations", { q }),
    createConversation: (input) => ipcRenderer.invoke("chat:createConversation", input),
    getConversation: (id) => ipcRenderer.invoke("chat:getConversation", { id }),
    renameConversation: (id, title) => ipcRenderer.invoke("chat:renameConversation", { id, title }),
    deleteConversation: (id) => ipcRenderer.invoke("chat:deleteConversation", { id }),
    sendMessage: (input) => ipcRenderer.invoke("chat:sendMessage", input),
    editMessage: (input) => ipcRenderer.invoke("chat:editMessage", input),
    regenerate: (input) => ipcRenderer.invoke("chat:regenerate", input),
    stopStream: (streamId) => ipcRenderer.invoke("chat:stopStream", { streamId }),
    onStreamEvent: (listener) => {
      const wrapped = (
        _ev: Electron.IpcRendererEvent,
        payload: Parameters<DesktopBridge["chat"]["onStreamEvent"]>[0] extends (p: infer P) => void
          ? P
          : never,
      ) => listener(payload);
      ipcRenderer.on("chat:stream", wrapped);
      return () => ipcRenderer.removeListener("chat:stream", wrapped);
    },
  },
  projects: {
    list: () => ipcRenderer.invoke("projects:list"),
    pickDirectory: () => ipcRenderer.invoke("projects:pickDirectory"),
    create: (input) => ipcRenderer.invoke("projects:create", input),
    open: (input) => ipcRenderer.invoke("projects:open", input),
    startBuild: (projectId, command) =>
      ipcRenderer.invoke("projects:startBuild", { projectId, command }),
    cancelBuild: (buildId) => ipcRenderer.invoke("projects:cancelBuild", { buildId }),
    onBuildEvent: (listener) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        payload: Parameters<Parameters<DesktopBridge["projects"]["onBuildEvent"]>[0]>[0],
      ) => listener(payload);
      ipcRenderer.on("projects:build", wrapped);
      return () => ipcRenderer.removeListener("projects:build", wrapped);
    },
    remove: (id) => ipcRenderer.invoke("projects:remove", { id }),
    listFiles: (projectId) => ipcRenderer.invoke("projects:listFiles", { projectId }),
    readFile: (projectId, relPath) =>
      ipcRenderer.invoke("projects:readFile", { projectId, relPath }),
    writeFile: (projectId, relPath, content, expectedRevision) =>
      ipcRenderer.invoke("projects:writeFile", { projectId, relPath, content, expectedRevision }),
    gitStatus: (projectId) => ipcRenderer.invoke("projects:gitStatus", { projectId }),
    gitDiff: (projectId, relPath) => ipcRenderer.invoke("projects:gitDiff", { projectId, relPath }),
    execBuild: (projectId, command) =>
      ipcRenderer.invoke("projects:execBuild", { projectId, command }),
  },
  work: {
    listRuns: () => ipcRenderer.invoke("work:listRuns"),
    getRun: (runId) => ipcRenderer.invoke("work:getRun", { runId }),
    startRun: (input) => ipcRenderer.invoke("work:startRun", input),
    exportEvidence: (runId) => ipcRenderer.invoke("work:exportEvidence", { runId }),
    handoffToChat: (runId, conversationId) =>
      ipcRenderer.invoke("work:handoffToChat", { runId, conversationId }),
    approve: (approvalId, decision) => ipcRenderer.invoke("work:approve", { approvalId, decision }),
    cancel: (runId) => ipcRenderer.invoke("work:cancel", { runId }),
    onWorkEvent: (listener) => {
      const wrapped = (_ev: Electron.IpcRendererEvent, event: AgentEvent) => listener(event);
      ipcRenderer.on("work:event", wrapped);
      return () => ipcRenderer.removeListener("work:event", wrapped);
    },
  },
};

contextBridge.exposeInMainWorld("epocanvas", bridge);
