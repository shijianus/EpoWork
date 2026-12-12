import { errorText } from "../errors.js";
import type { AgentEvent } from "@ai-workspace/contracts";
import { Badge, Button, Card } from "@ai-workspace/ui";
import { ArrowRight, Check, Play, RefreshCw, ShieldAlert, Square, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ErrorNotice,
  Modal,
  type ChatMessage,
  type DesktopModel,
  type Project,
  type Run,
  type WorkHandoff,
} from "../components/DesktopUI.js";
import { MarkdownView } from "../components/MarkdownView.js";

type RunSummary = Awaited<ReturnType<Window["epocanvas"]["work"]["listRuns"]>>["runs"][number];
const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);
const LIVE = new Set(["queued", "starting", "running", "waiting_approval", "paused", "cancelling"]);
function mergeEvents(first: AgentEvent[], second: AgentEvent[]) {
  return Array.from(new Map([...first, ...second].map((event) => [event.id, event])).values()).sort(
    (a, b) => a.seq - b.seq,
  );
}
function statusFromEvent(event: AgentEvent) {
  if (event.type === "run.started" || event.type === "approval.resolved") return "running";
  if (event.type === "approval.required") return "waiting_approval";
  if (event.type === "run.cancelling") return "cancelling";
  if (event.type === "run.completed") return "completed";
  if (event.type === "run.failed")
    return event.payload.interrupted === true ? "interrupted" : "failed";
  if (event.type === "run.cancelled") return "cancelled";
  return null;
}
function tone(status: string): "success" | "danger" | "warning" | "neutral" | "accent" {
  return status === "completed"
    ? "success"
    : status === "failed"
      ? "danger"
      : ["waiting_approval", "cancelling", "interrupted"].includes(status)
        ? "warning"
        : status === "cancelled"
          ? "neutral"
          : "accent";
}

export function WorkView({
  handoff,
  onOpenChat,
  onOpenProject,
  active,
  refreshTick,
}: {
  handoff: WorkHandoff | null;
  onOpenChat: (conversationId: string) => void;
  onOpenProject: (projectId: string) => void;
  active: boolean;
  refreshTick: number;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [models, setModels] = useState<DesktopModel[]>([]);
  const [modelId, setModelId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [executionMode, setExecutionMode] = useState<"controlled" | "trusted_project">(
    "controlled",
  );
  const [trustedConfirm, setTrustedConfirm] = useState(false);
  const [sourceConversationId, setSourceConversationId] = useState<string>();
  const [sourceRunId, setSourceRunId] = useState<string>();
  const [context, setContext] = useState<ChatMessage[]>([]);
  const [appliedHandoff, setAppliedHandoff] = useState<WorkHandoff | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeRef = useRef(activeId);
  useEffect(() => {
    activeRef.current = activeId;
  }, [activeId]);
  const [runDetail, setRunDetail] = useState<Run | null>(null);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const cache = useRef(new Map<string, AgentEvent[]>());
  const [busy, setBusy] = useState<string | null>(null);
  const starting = useRef(false);
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(new Set());
  const [submittedApprovals, setSubmittedApprovals] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [diff, setDiff] = useState<{ projectId: string; value: string } | null>(null);
  const [tab, setTab] = useState<"timeline" | "results" | "diff">("timeline");
  const selectedModel = models.find((model) => model.id === modelId);
  const activeRun = activeId
    ? runDetail?.id === activeId
      ? runDetail
      : runs.find((run) => run.id === activeId)
    : null;
  const hasLiveRun = runs.some((run) => LIVE.has(run.status));

  const refreshRuns = useCallback(async () => {
    const result = await window.epocanvas.work.listRuns();
    setRuns(result.runs);
  }, []);
  const loadRun = useCallback(
    (id: string) =>
      window.epocanvas.work.getRun(id).then((result) => {
        const merged = mergeEvents(result.events, cache.current.get(id) ?? []);
        cache.current.set(id, merged);
        if (activeRef.current === id) {
          setRunDetail(result.run);
          setEvents(merged);
        }
        setRuns((previous) =>
          previous.map((run) => (run.id === id ? { ...run, ...result.run } : run)),
        );
        if (TERMINAL.has(result.run.status))
          setCancellingIds((previous) => {
            const next = new Set(previous);
            next.delete(id);
            return next;
          });
      }),
    [],
  );
  const initialize = useCallback(
    () =>
      Promise.all([
        window.epocanvas.projects.list(),
        window.epocanvas.chat.models(),
        window.epocanvas.work.listRuns(),
        window.epocanvas.settings.get(),
      ])
        .then(([projectResult, modelResult, runResult, settings]) => {
          setProjects(projectResult.projects);
          setModels(modelResult.models);
          setRuns(runResult.runs);
          setProjectId((previous) => previous || projectResult.projects[0]?.id || "");
          setModelId((previous) => previous || settings.modelPreferences.defaultModelId);
          setActiveId((previous) => previous ?? runResult.runs[0]?.id ?? null);
        })
        .catch((reason: unknown) => setError(errorText(reason)))
        .finally(() => setLoading(false)),
    [],
  );
  useEffect(() => {
    if (active) void initialize();
  }, [active, initialize, refreshTick]);
  if (handoff !== appliedHandoff) {
    setAppliedHandoff(handoff);
    if (handoff) {
      if (handoff.projectId) setProjectId(handoff.projectId);
      setSourceConversationId(handoff.conversationId);
      setSourceRunId(handoff.sourceRunId);
      setContext([]);
      setPrompt(handoff.prompt ?? "");
      setExecutionMode("controlled");
    }
  }
  useEffect(() => {
    if (!sourceConversationId) return;
    let cancelled = false;
    window.epocanvas.chat
      .getConversation(sourceConversationId)
      .then((result) => {
        if (!cancelled) setContext(result.messages);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError("Cannot load source conversation: " + errorText(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [sourceConversationId]);
  useEffect(() => {
    if (!activeId) return;
    void loadRun(activeId)
      .catch((reason: unknown) => setError(errorText(reason)))
      .finally(() => setLoading(false));
  }, [activeId, loadRun]);
  useEffect(
    () =>
      window.epocanvas.work.onWorkEvent((event) => {
        const merged = mergeEvents(cache.current.get(event.runId) ?? [], [event]);
        cache.current.set(event.runId, merged);
        if (event.runId === activeRef.current) setEvents(merged);
        const status = statusFromEvent(event);
        if (status) {
          setRuns((previous) =>
            previous.map((run) => (run.id === event.runId ? { ...run, status } : run)),
          );
          setRunDetail((previous) =>
            previous?.id === event.runId ? { ...previous, status } : previous,
          );
        }
        if (
          [
            "run.started",
            "run.completed",
            "run.failed",
            "run.cancelled",
            "approval.required",
            "approval.resolved",
          ].includes(event.type)
        ) {
          void refreshRuns().catch((reason: unknown) => setError(errorText(reason)));
        }
        if (TERMINAL.has(status ?? "")) {
          void window.epocanvas.chat
            .models()
            .then((result) => setModels(result.models))
            .catch((reason: unknown) => setError(errorText(reason)));
          setCancellingIds((previous) => {
            const next = new Set(previous);
            next.delete(event.runId);
            return next;
          });
          if (event.runId === activeRef.current)
            void loadRun(event.runId).catch((reason: unknown) => setError(errorText(reason)));
        }
      }),
    [loadRun, refreshRuns],
  );
  useEffect(() => {
    if (!active || !activeId || !activeRun || !LIVE.has(activeRun.status)) return;
    const timer = window.setInterval(() => {
      void loadRun(activeId).catch((reason: unknown) =>
        setError(`Run refresh failed: ${errorText(reason)}`),
      );
    }, 4000);
    return () => window.clearInterval(timer);
  }, [active, activeId, activeRun, loadRun]);

  const startRun = async () => {
    if (
      !projectId ||
      !prompt.trim() ||
      !selectedModel?.configured ||
      !selectedModel.capabilities.toolCalling ||
      starting.current ||
      hasLiveRun
    )
      return;
    starting.current = true;
    setBusy("start");
    setError(null);
    try {
      const result = await window.epocanvas.work.startRun({
        projectId,
        providerId: selectedModel.providerId,
        modelId,
        prompt: prompt.trim(),
        requireApprovalForWrites: true,
        executionMode,
        ...(sourceConversationId ? { sourceConversationId } : {}),
        ...(sourceRunId ? { sourceRunId } : {}),
      });
      setPrompt("");
      setActiveId(result.runId);
      activeRef.current = result.runId;
      setEvents(cache.current.get(result.runId) ?? []);
      await refreshRuns();
      await loadRun(result.runId);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      starting.current = false;
      setBusy(null);
    }
  };
  const cancelRun = async () => {
    if (!activeRun || cancellingIds.has(activeRun.id)) return;
    const id = activeRun.id;
    setCancellingIds((previous) => new Set(previous).add(id));
    setError(null);
    try {
      await window.epocanvas.work.cancel(id);
      await loadRun(id);
      await refreshRuns();
    } catch (reason) {
      setError(errorText(reason));
      setCancellingIds((previous) => {
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    }
  };
  const approve = async (id: string, decision: "approve_once" | "reject") => {
    setSubmittedApprovals((previous) => new Set(previous).add(id));
    setError(null);
    try {
      await window.epocanvas.work.approve(id, decision);
      if (activeId) await loadRun(activeId);
      await refreshRuns();
    } catch (reason) {
      setError(errorText(reason));
      setSubmittedApprovals((previous) => {
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    }
  };
  const handoffToChat = async () => {
    if (!activeRun) return;
    setBusy("handoff");
    setError(null);
    try {
      const result = await window.epocanvas.work.handoffToChat(activeRun.id);
      onOpenChat(result.conversationId);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(null);
    }
  };
  const resolved = new Set(
    events
      .filter((event) => event.type === "approval.resolved")
      .map((event) => String(event.payload.approvalId)),
  );
  const pending = events.filter(
    (event) =>
      event.type === "approval.required" && !resolved.has(String(event.payload.approvalId)),
  );
  const latestMessage = events.filter((event) => event.type === "message.completed").at(-1);
  const assistantOutput =
    typeof latestMessage?.payload.text === "string"
      ? latestMessage.payload.text
      : events
          .filter((event) => event.type === "message.delta")
          .map((event) => String(event.payload.delta ?? ""))
          .join("");
  const plans = events.filter((event) => event.type === "plan.updated");
  const fileEvents = events.filter((event) => event.type.startsWith("file."));
  const artifacts = events.filter((event) => event.type === "artifact.created");
  const nonTextEvents = events.filter((event) => event.type !== "message.delta");
  const cancelRequested =
    !!activeRun && (cancellingIds.has(activeRun.id) || activeRun.status === "cancelling");

  return (
    <div className="flex h-full min-h-0">
      <aside className="view-sidebar w-60">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold">Work history ({runs.length})</h2>
          <Button
            size="sm"
            variant="ghost"
            aria-label="Reload Work history"
            onClick={() => {
              setError(null);
              void refreshRuns().catch((reason: unknown) => setError(errorText(reason)));
            }}
          >
            <RefreshCw size={14} />
          </Button>
        </div>
        <input
          aria-label="Search Work history"
          placeholder="Search tasks or status…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto">
          {runs
            .filter((run) =>
              `${run.prompt} ${run.status} ${run.model_id}`
                .toLowerCase()
                .includes(query.toLowerCase()),
            )
            .map((run) => (
              <button
                key={run.id}
                type="button"
                onClick={() => {
                  setActiveId(run.id);
                  setRunDetail(null);
                  setEvents(cache.current.get(run.id) ?? []);
                  setDiff(null);
                  setLoading(true);
                }}
                className={`history-item block w-full text-left ${run.id === activeId ? "is-active" : ""}`}
                aria-current={run.id === activeId ? "true" : undefined}
              >
                <div className="mb-1 flex items-center justify-between">
                  <Badge tone={tone(run.status)}>{run.status}</Badge>
                  <time className="text-[10px] text-[var(--fg-subtle)]">
                    {new Date(run.created_at).toLocaleDateString()}
                  </time>
                </div>
                <p className="truncate text-xs font-medium">{run.prompt}</p>
                <p className="mt-1 truncate text-[10px] text-[var(--fg-subtle)]">{run.model_id}</p>
              </button>
            ))}
          {!runs.length && (
            <p className="empty-note">
              {loading
                ? "Loading history…"
                : "No tasks yet. Start a controlled run in a local project."}
            </p>
          )}
        </div>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col" aria-label="Work tasks">
        <header className="space-y-3 border-b border-[var(--border)] bg-[var(--surface)] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Target project"
              value={projectId}
              disabled={busy === "start"}
              onChange={(event) => {
                setProjectId(event.target.value);
                setExecutionMode("controlled");
              }}
            >
              <option value="">Select project…</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name} ({project.root_path})
                </option>
              ))}
            </select>
            <select
              aria-label="Agent model"
              value={modelId}
              disabled={busy === "start"}
              onChange={(event) => setModelId(event.target.value)}
            >
              <option value="" disabled>
                Select model…
              </option>
              {models.map((model) => (
                <option key={model.id} value={model.id} disabled={!model.capabilities.toolCalling}>
                  {model.displayName}
                  {model.configured ? "" : " (No Key)"}
                  {model.capabilities.toolCalling ? "" : " (No tool calling)"}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            {selectedModel?.configured && (
              <Badge
                tone={selectedModel.connectionState === "CONNECTION_OK" ? "success" : "warning"}
              >
                {selectedModel.connectionState}
              </Badge>
            )}
            <label className="flex items-center gap-2">
              Execution mode
              <select
                aria-label="Execution mode"
                value={executionMode}
                disabled={busy === "start"}
                onChange={(event) => {
                  if (event.target.value === "trusted_project") setTrustedConfirm(true);
                  else setExecutionMode("controlled");
                }}
              >
                <option value="controlled">Controlled — no project scripts</option>
                <option value="trusted_project">Trusted project execution</option>
              </select>
            </label>
            <span className="flex items-center gap-1.5 text-[var(--fg-muted)]">
              <ShieldAlert size={14} />
              All file writes require approval.{" "}
              {executionMode === "trusted_project"
                ? "Every command also requires approval."
                : "Shell and project scripts are blocked."}
            </span>
          </div>
          <div className="flex items-end gap-2">
            <textarea
              aria-label="Agent task prompt"
              value={prompt}
              rows={2}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="Describe the coding task…"
              className="composer-input"
            />
            <Button
              size="sm"
              loading={busy === "start"}
              disabled={
                !!busy ||
                hasLiveRun ||
                !projectId ||
                !prompt.trim() ||
                !selectedModel?.configured ||
                !selectedModel.capabilities.toolCalling
              }
              onClick={() => void startRun()}
            >
              <Play size={14} />
              Start Agent Run
            </Button>
          </div>
          {hasLiveRun && (
            <p className="text-xs text-[var(--fg-muted)]">
              A task is active. View its history entry to review approvals or cancel it before
              starting another.
            </p>
          )}
          {!selectedModel?.configured && (
            <p className="text-xs text-[var(--fg-muted)]">
              Configure an API key in Settings before starting. Model requests may incur provider
              charges.
            </p>
          )}
          {sourceConversationId && (
            <details className="rounded border border-[var(--border)] p-2 text-xs">
              <summary>Chat context attached · {context.length} saved messages</summary>
              <p className="my-2 text-[var(--fg-muted)]">
                The main process loads this conversation as context for the task. Review before
                starting.
              </p>
              <div className="max-h-40 space-y-2 overflow-y-auto">
                {context.map((message) => (
                  <p key={message.id} className="whitespace-pre-wrap">
                    <strong>{message.role}: </strong>
                    {message.content.text}
                  </p>
                ))}
              </div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSourceConversationId(undefined);
                  setContext([]);
                }}
              >
                Remove Chat context
              </Button>
            </details>
          )}
          {sourceRunId && (
            <p className="text-xs text-[var(--fg-muted)]">
              Continuation from run {sourceRunId}. Prior results remain in history.
            </p>
          )}
        </header>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          <ErrorNotice message={error} />
          {activeRun && (
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={tone(activeRun.status)}>{activeRun.status.toUpperCase()}</Badge>
              <span className="text-[11px] text-[var(--fg-muted)]">
                Task {activeRun.id} ·{" "}
                {projects.find((project) => project.id === activeRun.project_id)?.name ??
                  activeRun.project_id ??
                  "Project unavailable"}
              </span>
              <span className="min-w-0 flex-1 truncate text-xs" title={activeRun.prompt}>
                {activeRun.prompt}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={loading}
                onClick={() => {
                  if (activeId) {
                    setError(null);
                    void loadRun(activeId).catch((reason: unknown) => setError(errorText(reason)));
                  }
                }}
              >
                <RefreshCw size={14} />
                Reload task
              </Button>
              {TERMINAL.has(activeRun.status) && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!!busy}
                  onClick={() => {
                    setBusy("export");
                    setError(null);
                    void window.epocanvas.work
                      .exportEvidence(activeRun.id)
                      .catch((reason: unknown) => setError(errorText(reason)))
                      .finally(() => setBusy(null));
                  }}
                >
                  Export task evidence
                </Button>
              )}
              {LIVE.has(activeRun.status) && (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={cancelRequested}
                  onClick={() => void cancelRun()}
                >
                  <Square size={14} />
                  {cancelRequested ? "Cancelling…" : "Cancel task"}
                </Button>
              )}
              {TERMINAL.has(activeRun.status) && activeRun.project_id && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!!busy}
                  onClick={() => {
                    if (activeRun.project_id) onOpenProject(activeRun.project_id);
                  }}
                >
                  <ArrowRight size={14} />
                  Open project in Projects
                </Button>
              )}
              {TERMINAL.has(activeRun.status) && (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={busy === "handoff"}
                  onClick={() => void handoffToChat()}
                >
                  <ArrowRight size={14} />
                  Send results to Chat
                </Button>
              )}
            </div>
          )}
          {cancelRequested && (
            <p role="status" className="text-xs text-[var(--fg-muted)]">
              Cancellation requested. Waiting for the executor to stop and persist the final task
              state.
            </p>
          )}
          {activeRun?.error_message && <ErrorNotice message={activeRun.error_message} />}
          {activeRun?.status === "interrupted" && (
            <p role="status" className="text-xs text-[var(--fg-muted)]">
              This task was interrupted. Review its saved events and changes before starting a new
              task; automatic resume is not available.
            </p>
          )}
          {loading && (
            <p role="status" className="empty-note">
              Loading persisted task events…
            </p>
          )}
          {pending.map((event) => {
            const id = String(event.payload.approvalId);
            const disabled =
              submittedApprovals.has(id) ||
              !activeRun ||
              TERMINAL.has(activeRun.status) ||
              cancelRequested;
            return (
              <Card key={event.id} className="approval-card">
                <h2 className="flex items-center gap-2 text-sm font-semibold">
                  <ShieldAlert size={16} />
                  Approval Required: {String(event.payload.toolName)} ·{" "}
                  {String(event.payload.riskLevel)}
                </h2>
                <p className="mt-2 text-xs">
                  {String(event.payload.summary ?? "Review this operation before allowing it.")}
                </p>
                <p className="mt-1 text-xs text-[var(--fg-muted)]">
                  Target:{" "}
                  {projects.find((project) => project.id === activeRun?.project_id)?.root_path ??
                    activeRun?.project_id ??
                    "Unknown project"}
                </p>
                <pre className="data-output max-h-72">
                  {JSON.stringify(event.payload.payload ?? event.payload, null, 2)}
                </pre>
                <p className="text-xs text-[var(--fg-muted)]">
                  Approving allows this operation once. Rejecting denies it and stops the current
                  task without running remaining tools or requesting another model response. After
                  cleanup, the task is marked failed for rejected approval; uncertain cleanup is
                  marked interrupted. Cancel task is a separate action that requests cancellation.
                </p>
                <div className="mt-3 flex gap-2">
                  <Button
                    size="sm"
                    disabled={disabled}
                    onClick={() => void approve(id, "approve_once")}
                  >
                    <Check size={14} />
                    Approve once
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={disabled}
                    onClick={() => void approve(id, "reject")}
                  >
                    <X size={14} />
                    Reject
                  </Button>
                  {submittedApprovals.has(id) && (
                    <span role="status" className="text-xs">
                      Waiting for executor resolution…
                    </span>
                  )}
                </div>
              </Card>
            );
          })}
          <div className="flex flex-wrap gap-2" role="tablist" aria-label="Task details">
            {(["timeline", "results", "diff"] as const).map((id) => (
              <Button
                key={id}
                size="sm"
                variant={tab === id ? "primary" : "ghost"}
                role="tab"
                aria-selected={tab === id}
                onClick={() => {
                  setTab(id);
                  if (id === "diff" && activeRun?.project_id) {
                    setBusy("diff");
                    const target = activeRun.project_id;
                    void window.epocanvas.projects
                      .gitDiff(target)
                      .then((result) => setDiff({ projectId: target, value: result.diff }))
                      .catch((reason: unknown) => setError(errorText(reason)))
                      .finally(() => setBusy(null));
                  }
                }}
              >
                {id === "timeline"
                  ? `Events (${events.length})`
                  : id === "results"
                    ? "Results & files"
                    : "Current project diff"}
              </Button>
            ))}
          </div>
          {tab === "timeline" && (
            <>
              {plans.length > 0 && (
                <Card className="p-4">
                  <h2 className="mb-2 text-xs font-semibold">Latest reported plan</h2>
                  <pre className="data-output">
                    {JSON.stringify(plans.at(-1)?.payload, null, 2)}
                  </pre>
                </Card>
              )}
              <Card className="p-4">
                <h2 className="mb-2 text-xs font-semibold">Execution timeline</h2>
                {!nonTextEvents.length ? (
                  <p className="empty-note">
                    {activeRun
                      ? "No persisted execution events yet. No progress is inferred."
                      : "Select a saved task or start a new one to see real executor events."}
                  </p>
                ) : (
                  <ol className="space-y-2">
                    {nonTextEvents.map((event) => (
                      <li key={event.id}>
                        <details className="event-detail">
                          <summary>
                            <span className="text-[var(--fg-subtle)]">#{event.seq}</span>{" "}
                            <span className="font-semibold text-[var(--accent)]">{event.type}</span>
                            {event.payload.toolName ? ` · ${String(event.payload.toolName)}` : ""}
                            <time className="ml-2 text-[10px] text-[var(--fg-subtle)]">
                              {new Date(event.timestamp).toLocaleTimeString()}
                            </time>
                          </summary>
                          <pre className="data-output">
                            {JSON.stringify(event.payload, null, 2)}
                          </pre>
                        </details>
                      </li>
                    ))}
                  </ol>
                )}
              </Card>
            </>
          )}
          {tab === "results" && (
            <>
              <Card className="p-4">
                <h2 className="mb-2 text-xs font-semibold">
                  {activeRun && TERMINAL.has(activeRun.status)
                    ? "Recorded task output"
                    : "Output received so far"}
                </h2>
                {assistantOutput ? (
                  <MarkdownView content={assistantOutput} />
                ) : (
                  <p className="empty-note">
                    No assistant output was recorded. Tool outputs are in the execution timeline.
                  </p>
                )}
              </Card>
              <Card className="p-4">
                <h2 className="mb-2 text-xs font-semibold">Reported file changes & artifacts</h2>
                {!fileEvents.length && !artifacts.length && (
                  <p className="empty-note">
                    No file or artifact events reported. Review tool results and current Git diff
                    for additional changes.
                  </p>
                )}
                {[...fileEvents, ...artifacts].map((event) => (
                  <details key={event.id} className="event-detail">
                    <summary>
                      {event.type} ·{" "}
                      {String(event.payload.path ?? event.payload.name ?? `#${event.seq}`)}
                    </summary>
                    <pre className="data-output">{JSON.stringify(event.payload, null, 2)}</pre>
                  </details>
                ))}
              </Card>
            </>
          )}
          {tab === "diff" && (
            <Card className="p-4">
              <h2 className="text-xs font-semibold">Current Git working-tree diff</h2>
              <p className="empty-note">
                This is the project's current tracked diff, including changes made outside this
                task; it is not a task-specific snapshot. Untracked files are not shown.
              </p>
              {busy === "diff" ? (
                <p role="status" className="empty-note">
                  Loading Git diff…
                </p>
              ) : (
                <pre className="data-output">
                  {diff?.projectId === activeRun?.project_id
                    ? diff?.value || "No tracked changes."
                    : "Select a task with an available local project to load its diff."}
                </pre>
              )}
            </Card>
          )}
        </div>
      </section>
      <Modal
        open={trustedConfirm}
        title="Enable trusted project execution?"
        description="Project commands can run arbitrary code with your OS permissions, read accessible data, modify files and access the network. The executor is not an OS sandbox. Only enable this for a project whose scripts and dependencies you trust. The main process will also ask for native confirmation; every command and write still needs approval."
        onClose={() => setTrustedConfirm(false)}
      >
        <p className="break-all text-xs">
          {projects.find((project) => project.id === projectId)?.root_path ??
            "Choose a project before starting."}
        </p>
        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => setTrustedConfirm(false)}>
            Keep controlled mode
          </Button>
          <Button
            onClick={() => {
              setExecutionMode("trusted_project");
              setTrustedConfirm(false);
            }}
          >
            I trust this project
          </Button>
        </div>
      </Modal>
    </div>
  );
}
