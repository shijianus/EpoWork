import { errorText } from "../errors.js";
import { Badge, Button, Card, Input } from "@ai-workspace/ui";
import {
  ArrowRight,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Send,
  Square,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  ErrorNotice,
  Modal,
  type ChatMessage,
  type Conversation,
  type DesktopModel,
} from "../components/DesktopUI.js";
import { MarkdownView } from "../components/MarkdownView.js";

type StreamPayload = Parameters<Parameters<Window["epocanvas"]["chat"]["onStreamEvent"]>[0]>[0];
interface StreamState {
  conversationId: string;
  id: string | null;
  text: string;
  reasoning: string;
  phase: string;
  tools: StreamPayload["event"][];
  usage?: { inputTokens: number; outputTokens: number; reasoningTokens?: number };
}

export function ChatView({
  onOpenSettings,
  onOpenWork,
  active,
  refreshTick,
  initialConversation,
}: {
  onOpenSettings: () => void;
  onOpenWork: (conversationId: string) => void;
  active: boolean;
  refreshTick: number;
  initialConversation: { id: string } | null;
}) {
  const [models, setModels] = useState<DesktopModel[]>([]);
  const [modelId, setModelId] = useState("");
  const [modelChange, setModelChange] = useState<string | null>(null);
  const [modelNotice, setModelNotice] = useState("");
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(initialConversation?.id ?? null);
  const [previousInitial, setPreviousInitial] = useState(initialConversation);
  const activeRef = useRef(activeId);
  useEffect(() => {
    activeRef.current = activeId;
  }, [activeId]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [query, setQuery] = useState("");
  const [prompt, setPrompt] = useState("");
  const [stream, setStream] = useState<StreamState | null>(null);
  const streamRef = useRef<StreamState | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [stopping, setStopping] = useState(false);
  const [requestActive, setRequestActive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rename, setRename] = useState<Conversation | null>(null);
  const [title, setTitle] = useState("");
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [editing, setEditing] = useState<ChatMessage | null>(null);
  const [editText, setEditText] = useState("");
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  const [lastUsage, setLastUsage] = useState<StreamState["usage"]>();
  const [parameters, setParameters] = useState<{
    temperature: number | null;
    reasoningEffort: "low" | "medium" | "high" | null;
  }>({ temperature: null, reasoningEffort: null });
  const bottomRef = useRef<HTMLDivElement>(null);
  const selectedModel = models.find((model) => model.id === modelId);
  const locked = busy || loading || stream !== null;

  const refreshList = useCallback(async () => {
    const result = await window.epocanvas.chat.listConversations();
    setConversations(result.conversations);
  }, []);
  const loadMessages = useCallback(async (id: string) => {
    const result = await window.epocanvas.chat.getConversation(id);
    if (activeRef.current === id) setMessages(result.messages);
    return result;
  }, []);
  const initialize = useCallback(
    () =>
      Promise.all([
        window.epocanvas.chat.models(),
        window.epocanvas.chat.listConversations(),
        window.epocanvas.settings.get(),
      ])
        .then(([modelResult, listResult, settings]) => {
          setModels(modelResult.models);
          setConversations(listResult.conversations);
          setModelId((previous) =>
            modelResult.models.some((model) => model.id === previous)
              ? previous
              : settings.modelPreferences.defaultModelId,
          );
          setParameters({
            temperature: settings.modelPreferences.temperature,
            reasoningEffort: settings.modelPreferences.reasoningEffort,
          });
          setActiveId((previous) => previous ?? listResult.conversations[0]?.id ?? null);
        })
        .catch((reason: unknown) => setError(errorText(reason)))
        .finally(() => setLoading(false)),
    [],
  );
  useEffect(() => {
    void initialize();
  }, [initialize, refreshTick]);
  if (initialConversation !== previousInitial) {
    setPreviousInitial(initialConversation);
    if (initialConversation) setActiveId(initialConversation.id);
    setMessages([]);
    setError(null);
    setLoading(true);
    setLastUsage(undefined);
  }
  useEffect(() => {
    let cancelled = false;
    if (!activeId) return;
    window.epocanvas.chat
      .getConversation(activeId)
      .then((result) => {
        if (cancelled) return;
        setMessages(result.messages);
        setModelId(result.conversation.model_id);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(errorText(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId, initialConversation]);
  useEffect(() => {
    if (active) bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [active, messages.length, stream?.text]);
  useEffect(
    () =>
      window.epocanvas.chat.onStreamEvent((payload) => {
        const current = streamRef.current;
        if (
          !current ||
          current.conversationId !== payload.conversationId ||
          (current.id && current.id !== payload.streamId)
        )
          return;
        const event = payload.event;
        const next = { ...current, id: payload.streamId };
        if (event.type === "message.started") next.phase = "Receiving response";
        if (event.type === "message.delta") {
          next.text += event.delta ?? "";
          next.phase = "Streaming";
        }
        if (event.type === "reasoning.delta") {
          next.reasoning += event.delta ?? "";
          next.phase = "Receiving reasoning";
        }
        if (event.type.startsWith("tool.")) {
          next.tools = [...next.tools, event];
          next.phase = "Tool activity";
        }
        if (event.usage && event.usageKnown !== false) {
          next.usage = event.usage;
          setLastUsage(event.usage);
        }
        if (event.type === "message.completed" || event.type === "error") {
          streamRef.current = null;
          setRequestActive(false);
          setStopping(false);
          if (event.type === "error") {
            setError(event.message || "Model request failed. Reload history before retrying.");
            setStream({ ...next, phase: "Failed; partial response" });
          }
          void loadMessages(payload.conversationId)
            .then(() => setStream(null))
            .catch((reason: unknown) => {
              setError(`Response ended, but history could not be loaded: ${errorText(reason)}`);
              setStream({ ...next, phase: "History reload needed" });
            });
          void refreshList().catch((reason: unknown) => setError(errorText(reason)));
          void window.epocanvas.chat
            .models()
            .then((result) => setModels(result.models))
            .catch((reason: unknown) => setError(errorText(reason)));
          return;
        }
        streamRef.current = next;
        setStream(next);
      }),
    [loadMessages, refreshList],
  );

  const handleCreate = async () => {
    if (!selectedModel || locked || busyRef.current || streamRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await window.epocanvas.chat.createConversation({
        providerId: selectedModel.providerId,
        modelId,
      });
      setActiveId(result.conversation.id);
      setMessages([]);
      setPrompt("");
      await refreshList();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const start = async (mode: "send" | "edit" | "regenerate", event?: FormEvent) => {
    event?.preventDefault();
    if (
      !selectedModel?.configured ||
      locked ||
      busyRef.current ||
      streamRef.current ||
      (mode === "send" && !prompt.trim())
    )
      return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setLastUsage(undefined);
    const text = mode === "edit" ? editText.trim() : prompt.trim();
    let targetId = activeId;
    try {
      if (!targetId) {
        const created = await window.epocanvas.chat.createConversation({
          providerId: selectedModel.providerId,
          modelId,
        });
        targetId = created.conversation.id;
        setActiveId(targetId);
        activeRef.current = targetId;
      }
      const initial: StreamState = {
        conversationId: targetId,
        id: null,
        text: "",
        reasoning: "",
        phase: "Requesting response",
        tools: [],
      };
      streamRef.current = initial;
      setRequestActive(true);
      setStream(initial);
      const common = { conversationId: targetId, providerId: selectedModel.providerId, modelId };
      const result =
        mode === "edit" && editing
          ? await window.epocanvas.chat.editMessage({ ...common, messageId: editing.id, text })
          : mode === "regenerate"
            ? await window.epocanvas.chat.regenerate(common)
            : await window.epocanvas.chat.sendMessage({
                ...common,
                prompt: text,
                temperature: selectedModel.supportsTemperature ? parameters.temperature : null,
                reasoningEffort: selectedModel.capabilities.reasoningControl
                  ? parameters.reasoningEffort
                  : null,
                enableWebSearch: false,
              });
      if (streamRef.current) {
        streamRef.current = { ...streamRef.current, id: result.streamId };
        setStream(streamRef.current);
      }
      if (mode === "send") setPrompt("");
      setEditing(null);
      setRegenerateOpen(false);
      await loadMessages(targetId);
      await refreshList();
    } catch (reason) {
      if (!streamRef.current?.id) {
        streamRef.current = null;
        setRequestActive(false);
        setStream(null);
      }
      setError(errorText(reason));
      if (targetId) void loadMessages(targetId).catch(() => undefined);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const stop = async () => {
    const id = streamRef.current?.id;
    if (!id) return;
    setStopping(true);
    try {
      await window.epocanvas.chat.stopStream(id);
    } catch (reason) {
      setStopping(false);
      setError(errorText(reason));
    }
  };
  const displayed = conversations.filter((conversation) =>
    `${conversation.title} ${conversation.model_id}`.toLowerCase().includes(query.toLowerCase()),
  );
  const draftVisible = stream?.conversationId === activeId;
  const shownMessages = messages.filter(
    (message) => !(draftVisible && message.status === "streaming"),
  );

  return (
    <div className="flex h-full min-h-0">
      <aside className="view-sidebar w-60">
        <Button size="sm" disabled={locked || !selectedModel} onClick={() => void handleCreate()}>
          <MessageSquarePlus size={14} />
          New Chat
        </Button>
        <Input
          aria-label="Search conversations"
          placeholder="Search history…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
          {!displayed.length && (
            <p className="empty-note">
              {loading
                ? "Loading history…"
                : query
                  ? "No matching conversations."
                  : "Your saved conversations will appear here."}
            </p>
          )}
          {displayed.map((conversation) => (
            <div
              key={conversation.id}
              className={`history-item ${conversation.id === activeId ? "is-active" : ""}`}
            >
              <button
                type="button"
                disabled={locked}
                aria-current={conversation.id === activeId ? "true" : undefined}
                onClick={() => {
                  setActiveId(conversation.id);
                  setLoading(true);
                  setMessages([]);
                  setError(null);
                  setLastUsage(undefined);
                }}
                className="min-w-0 flex-1 text-left"
              >
                <span className="block truncate text-xs font-medium">{conversation.title}</span>
                <time className="text-[10px] text-[var(--fg-subtle)]">
                  {new Date(conversation.updated_at).toLocaleDateString()}
                </time>
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label={`Rename ${conversation.title}`}
                disabled={locked}
                onClick={() => {
                  setRename(conversation);
                  setTitle(conversation.title);
                }}
              >
                <Pencil size={12} />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label={`Delete ${conversation.title}`}
                disabled={locked}
                onClick={() => setDeleting(conversation)}
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col" aria-label="Conversation">
        <header className="view-toolbar">
          <select
            aria-label="Select model"
            value={modelId}
            disabled={locked}
            onChange={(event) => {
              const next = event.target.value;
              if (messages.length && next !== modelId) setModelChange(next);
              else {
                setModelId(next);
                setModelNotice("");
              }
            }}
          >
            <option value="" disabled>
              Select model
            </option>
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.displayName} ({model.providerId}){model.configured ? "" : " — No Key"}
              </option>
            ))}
          </select>
          {selectedModel && (
            <Badge tone={selectedModel.connectionState === "CONNECTION_OK" ? "success" : "warning"}>
              {selectedModel.configured ? selectedModel.connectionState : "Configure API Key"}
            </Badge>
          )}
          {!selectedModel?.configured && (
            <Button size="sm" variant="ghost" onClick={onOpenSettings}>
              Open Settings
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={!activeId || locked || !messages.length}
            onClick={() => activeId && onOpenWork(activeId)}
          >
            <ArrowRight size={14} />
            Continue in Work
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || requestActive}
            aria-label="Reload conversation history"
            onClick={() => {
              setError(null);
              void Promise.all([refreshList(), ...(activeId ? [loadMessages(activeId)] : [])])
                .then(() => setStream(null))
                .catch((reason: unknown) => setError(errorText(reason)));
            }}
          >
            <RefreshCw size={14} />
          </Button>
        </header>
        <div className="border-b border-[var(--border)] px-4 py-2 text-[11px] text-[var(--fg-muted)]">
          Text chat · Latest 100 saved messages displayed; requests use a bounded recent history
          window. · {selectedModel?.capabilities.contextWindow.toLocaleString() ?? "Unknown"} token
          model context · Attachments and web search unavailable in Desktop.
          {selectedModel && (
            <span>
              {" "}
              {selectedModel.capabilities.reasoningControl
                ? "Reasoning setting supported."
                : "No reasoning setting."}{" "}
              {selectedModel.supportsTemperature
                ? "Temperature setting supported."
                : "Temperature unavailable."}
            </span>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4" aria-busy={loading}>
          <div className="mx-auto max-w-3xl space-y-3">
            <ErrorNotice message={error} />
            {modelNotice && (
              <p role="status" className="text-xs text-[var(--fg-muted)]">
                {modelNotice}
              </p>
            )}
            {loading && (
              <p className="empty-note" role="status">
                Loading saved conversation…
              </p>
            )}
            {!loading && !messages.length && !draftVisible && (
              <div className="py-16 text-center">
                <h1 className="text-sm font-semibold">Local-First Native Chat</h1>
                <p className="empty-note">
                  History is stored locally. Sending a message shares its conversation context with
                  your selected provider and may incur API charges.
                </p>
              </div>
            )}
            {shownMessages.map((message) => (
              <Card
                key={message.id}
                className={`p-3.5 ${message.role === "user" ? "ml-auto max-w-[90%] border-[var(--accent)]/25 bg-[var(--accent)]/10" : ""}`}
              >
                <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-[var(--fg-muted)]">
                  <span className="font-semibold">
                    {message.role === "user"
                      ? "You"
                      : message.role === "system"
                        ? "Context"
                        : message.modelId || "Assistant"}
                  </span>
                  <div className="flex items-center gap-2">
                    <Badge
                      tone={
                        message.status === "failed"
                          ? "danger"
                          : message.status === "stopped"
                            ? "warning"
                            : "neutral"
                      }
                    >
                      {message.status}
                    </Badge>
                    {message.role === "user" && (
                      <button
                        type="button"
                        className="icon-button"
                        disabled={locked}
                        aria-label="Edit message and regenerate"
                        onClick={() => {
                          setEditing(message);
                          setEditText(message.content.text);
                        }}
                      >
                        <Pencil size={13} />
                      </button>
                    )}
                  </div>
                </div>
                <MarkdownView content={message.content.text} />
                {message.content.error && <ErrorNotice message={message.content.error} />}
                {message.content.reasoning && (
                  <details className="mt-2 text-xs">
                    <summary>Reasoning</summary>
                    <MarkdownView content={message.content.reasoning} />
                  </details>
                )}
                {message.usageKnown === false && (
                  <p className="mt-2 text-xs text-[var(--fg-muted)]">
                    Usage UNKNOWN — this response does not establish zero cost.
                  </p>
                )}
                {message.usage && (
                  <p className="mt-2 text-[11px] text-[var(--fg-subtle)]">
                    Tokens: {message.usage.inputTokens} input / {message.usage.outputTokens} output
                    {message.usage.reasoningTokens != null
                      ? ` / ${message.usage.reasoningTokens} reasoning`
                      : ""}
                  </p>
                )}
              </Card>
            ))}
            {draftVisible && stream && (
              <Card className="p-3.5">
                <p className="mb-2 text-xs text-[var(--accent)]" role="status">
                  {stream.phase}
                  {stopping ? " · Stop requested; waiting for saved final state" : ""}
                </p>
                <MarkdownView content={stream.text} />
                {stream.reasoning && (
                  <details className="mt-2 text-xs">
                    <summary>Reasoning</summary>
                    <MarkdownView content={stream.reasoning} />
                  </details>
                )}
                {stream.tools.map((tool, index) => (
                  <details key={index} className="mt-2 text-xs">
                    <summary>
                      {tool.toolName || "Tool"} · {tool.type}
                    </summary>
                    <pre className="data-output">
                      {JSON.stringify(tool.input ?? tool.output, null, 2)}
                    </pre>
                  </details>
                ))}
              </Card>
            )}
            {lastUsage && (
              <p role="status" className="text-xs text-[var(--fg-muted)]">
                Reported tokens: {lastUsage.inputTokens} input / {lastUsage.outputTokens} output
                {lastUsage.reasoningTokens != null
                  ? ` / ${lastUsage.reasoningTokens} reasoning`
                  : ""}
              </p>
            )}
            {!locked && messages.some((message) => message.role === "user") && (
              <Button
                size="sm"
                variant="secondary"
                disabled={!selectedModel?.configured}
                onClick={() => setRegenerateOpen(true)}
              >
                <RefreshCw size={14} />
                Regenerate latest response
              </Button>
            )}
            <div ref={bottomRef} />
          </div>
        </div>
        <form
          onSubmit={(event) => void start("send", event)}
          className="border-t border-[var(--border)] bg-[var(--surface)] p-3"
        >
          <div className="mx-auto flex max-w-3xl items-end gap-2">
            <textarea
              aria-label="Chat message"
              rows={2}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void start("send");
                }
              }}
              placeholder="Send a message… (Enter to send, Shift+Enter for newline)"
              className="composer-input"
            />
            {requestActive ? (
              <Button
                variant="danger"
                disabled={!stream?.id || stopping}
                onClick={() => void stop()}
              >
                <Square size={16} />
                {stopping ? "Stopping…" : "Stop"}
              </Button>
            ) : (
              <Button
                type="submit"
                loading={busy}
                disabled={locked || !prompt.trim() || !selectedModel?.configured}
              >
                <Send size={16} />
                Send
              </Button>
            )}
          </div>
        </form>
      </section>
      <Modal
        open={modelChange !== null}
        title="Switch conversation model?"
        description={`The next request will send recent saved conversation text to ${models.find((model) => model.id === modelChange)?.providerId ?? "the selected provider"} using ${modelChange ?? ""}. Review private content before continuing. Existing responses keep their recorded model. Changing this selection sends no request.`}
        onClose={() => setModelChange(null)}
      >
        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => setModelChange(null)}>
            Keep current model
          </Button>
          <Button
            onClick={() => {
              if (modelChange) {
                setModelId(modelChange);
                setModelNotice(
                  `Next request uses ${modelChange}; recent saved context will be sent to its provider.`,
                );
              }
              setModelChange(null);
            }}
          >
            Use selected model
          </Button>
        </div>
      </Modal>
      <Modal
        open={!!rename}
        title="Rename conversation"
        onClose={() => {
          if (!busy) setRename(null);
        }}
      >
        <ErrorNotice message={error} />
        <Input
          label="Conversation title"
          maxLength={120}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => setRename(null)} disabled={busy}>
            Cancel
          </Button>
          <Button
            loading={busy}
            disabled={!title.trim()}
            onClick={() => {
              if (!rename) return;
              setBusy(true);
              void window.epocanvas.chat
                .renameConversation(rename.id, title.trim())
                .then(refreshList)
                .then(() => setRename(null))
                .catch((reason: unknown) => setError(errorText(reason)))
                .finally(() => setBusy(false));
            }}
          >
            Save title
          </Button>
        </div>
      </Modal>
      <Modal
        open={!!deleting}
        title="Delete conversation?"
        description={`Delete “${deleting?.title ?? ""}” and its messages from local history? This cannot be undone.`}
        onClose={() => {
          if (!busy) setDeleting(null);
        }}
      >
        <ErrorNotice message={error} />
        <div className="dialog-actions">
          <Button variant="ghost" disabled={busy} onClick={() => setDeleting(null)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={busy}
            onClick={() => {
              if (!deleting) return;
              const id = deleting.id;
              setBusy(true);
              void window.epocanvas.chat
                .deleteConversation(id)
                .then(async () => {
                  if (activeId === id) {
                    setActiveId(null);
                    setMessages([]);
                  }
                  await refreshList();
                  setDeleting(null);
                })
                .catch((reason: unknown) => setError(errorText(reason)))
                .finally(() => setBusy(false));
            }}
          >
            Delete conversation
          </Button>
        </div>
      </Modal>
      <Modal
        open={!!editing}
        title="Edit message and regenerate"
        description="Saving removes all later messages and requests a new response from the selected provider. API charges may apply."
        onClose={() => {
          if (!busy) setEditing(null);
        }}
      >
        <ErrorNotice message={error} />
        <textarea
          aria-label="Edited message"
          rows={6}
          className="composer-input w-full"
          value={editText}
          onChange={(event) => setEditText(event.target.value)}
        />
        <div className="dialog-actions">
          <Button variant="ghost" disabled={busy} onClick={() => setEditing(null)}>
            Cancel
          </Button>
          <Button
            loading={busy}
            disabled={!editText.trim() || !selectedModel?.configured}
            onClick={() => void start("edit")}
          >
            Save and regenerate
          </Button>
        </div>
      </Modal>
      <Modal
        open={regenerateOpen}
        title="Regenerate latest response?"
        description="This replaces the latest assistant response using the selected model. Your provider may charge for the new request."
        onClose={() => {
          if (!busy) setRegenerateOpen(false);
        }}
      >
        <ErrorNotice message={error} />
        <div className="dialog-actions">
          <Button variant="ghost" disabled={busy} onClick={() => setRegenerateOpen(false)}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void start("regenerate")}>
            Regenerate
          </Button>
        </div>
      </Modal>
    </div>
  );
}
