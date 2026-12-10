import { useEffect, useState } from "react";
import { Badge, Button, Card, Input } from "@ai-workspace/ui";
import type { ProviderId } from "@ai-workspace/contracts";
import type { DesktopModel, Project, Conversation } from "./DesktopUI.js";
import { errorText } from "../errors.js";

type Settings = Awaited<ReturnType<Window["epocanvas"]["settings"]["get"]>>;
type AcceptanceScope = Parameters<
  Window["epocanvas"]["settings"]["authorizeAcceptance"]
>[0]["scopes"][number];
const SCOPES: Array<{ id: AcceptanceScope; label: string }> = [
  { id: "CHAT", label: "Desktop Chat requests" },
  { id: "WORK", label: "Controlled Agent work" },
  { id: "PROJECTS_BUILD", label: "User-approved Projects builds" },
  { id: "WORK_RUN_COMMAND", label: "Separately approved Agent commands" },
];
const INITIAL_LIMITS = {
  maxRequests: 12,
  maxInputTokens: 60_000,
  maxOutputTokens: 1024,
  maxTotalTokens: 72_000,
  maxAgentToolRounds: 8,
  maxDurationMs: 900_000,
};
const LABELS: Record<keyof typeof INITIAL_LIMITS, string> = {
  maxRequests: "Maximum model request attempts",
  maxInputTokens: "Cumulative input token limit",
  maxOutputTokens: "Output token limit per request",
  maxTotalTokens: "Cumulative input + output token limit",
  maxAgentToolRounds: "Maximum Agent tool rounds",
  maxDurationMs: "Authorization duration in milliseconds",
};

export function AcceptanceSettings({
  models,
  settings,
  onUpdated,
}: {
  models: DesktopModel[];
  settings: Settings | null;
  onUpdated: () => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [providerId, setProviderId] = useState<ProviderId>("openai");
  const [modelId, setModelId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [conversationId, setConversationId] = useState("");
  const [limits, setLimits] = useState(INITIAL_LIMITS);
  const [amount, setAmount] = useState("");
  const [approvedBy, setApprovedBy] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [scopes, setScopes] = useState<AcceptanceScope[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const loadScopes = () => {
    void Promise.all([window.epocanvas.projects.list(), window.epocanvas.chat.listConversations()])
      .then(([projectResult, conversationResult]) => {
        setProjects(projectResult.projects);
        setConversations(conversationResult.conversations);
      })
      .catch((error: unknown) => setMessage(errorText(error)));
  };
  useEffect(loadScopes, []);
  const authorize = async () => {
    setBusy(true);
    setMessage("");
    try {
      const result = await window.epocanvas.settings.authorizeAcceptance({
        providerId,
        modelId,
        projectId,
        conversationId,
        approvedBy: approvedBy.trim(),
        scopes,
        ...limits,
        cost: {
          currency: "USD",
          approvedAmount: Number(amount),
          limitation: "USER_MANAGED_PROVIDER_BILLING_NOT_A_HARD_CAP",
          acknowledged: true,
        },
      });
      setMessage(`Authorization ${result.id} saved. No provider request was made.`);
      setAcknowledged(false);
      onUpdated();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="space-y-3 p-5">
      <h2 className="text-base font-semibold">Bounded product acceptance</h2>
      <p className="text-xs text-[var(--fg-muted)]">
        Create an unused Node project and Chat named “Live acceptance …” first. Authorization is
        independent for each provider, model and scope. Saving a key does not authorize this
        workflow.
      </p>
      {settings?.acceptance.map((entry) => (
        <div
          key={entry.authorization.id}
          className="rounded-lg border border-[var(--border)] p-3 text-xs"
          data-testid="acceptance-ledger"
        >
          <Badge tone={entry.blocked || !entry.usageKnown ? "warning" : "neutral"}>
            {entry.blocked || !entry.usageKnown ? "BUDGET_EXHAUSTED" : "AUTHORIZED"}
          </Badge>
          <p>
            {entry.authorization.providerId} / {entry.authorization.modelId}
          </p>
          <p>
            Request attempts: {entry.requests} / {entry.authorization.maxRequests}; tokens:{" "}
            {entry.inputTokens} input / {entry.outputTokens} output.
          </p>
          <p>
            Usage:{" "}
            {entry.usageKnown ? "provider reported" : "UNKNOWN — review before further requests"}.
            Expires {entry.authorization.expiresAt}.
          </p>
          <p>Approved actions: {entry.scopes.join(", ") || "None; review required"}.</p>
          <p>
            Project: {entry.authorization.projectId}; Chat: {entry.authorization.conversationId};
            authorization: {entry.authorization.id}.
          </p>
        </div>
      ))}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="field-label">
          Acceptance provider
          <select
            aria-label="Acceptance provider"
            value={providerId}
            disabled={busy}
            onChange={(event) => {
              setProviderId(event.target.value as ProviderId);
              setModelId("");
              setConversationId("");
            }}
          >
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="google">Google Gemini</option>
          </select>
        </label>
        <label className="field-label">
          Acceptance model
          <select
            aria-label="Acceptance model"
            value={modelId}
            disabled={busy}
            onChange={(event) => {
              setModelId(event.target.value);
              setConversationId("");
            }}
          >
            <option value="">Select exact model…</option>
            {models
              .filter((model) => model.providerId === providerId)
              .map((model) => (
                <option key={model.id} value={model.id}>
                  {model.displayName}
                </option>
              ))}
          </select>
        </label>
        <label className="field-label">
          Acceptance project
          <select
            aria-label="Acceptance project"
            value={projectId}
            disabled={busy}
            onChange={(event) => setProjectId(event.target.value)}
          >
            <option value="">Select dedicated Node project…</option>
            {projects
              .filter(
                (project) =>
                  project.template === "node-ts" && project.name.startsWith("Live acceptance "),
              )
              .map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
          </select>
        </label>
        <label className="field-label">
          Acceptance conversation
          <select
            aria-label="Acceptance conversation"
            value={conversationId}
            disabled={busy}
            onChange={(event) => setConversationId(event.target.value)}
          >
            <option value="">Select unused acceptance Chat…</option>
            {conversations
              .filter(
                (conversation) =>
                  conversation.title.startsWith("Live acceptance ") &&
                  conversation.provider_id === providerId &&
                  conversation.model_id === modelId,
              )
              .map((conversation) => (
                <option key={conversation.id} value={conversation.id}>
                  {conversation.title}
                </option>
              ))}
          </select>
        </label>
        {(Object.keys(limits) as Array<keyof typeof limits>).map((name) => (
          <Input
            key={name}
            label={LABELS[name]}
            type="number"
            min={name === "maxAgentToolRounds" ? 0 : 1}
            step={1}
            value={limits[name]}
            disabled={busy}
            onChange={(event) =>
              setLimits((previous) => ({ ...previous, [name]: Number(event.target.value) }))
            }
          />
        ))}
        <Input
          label="Approved USD budget"
          type="number"
          min={0.01}
          step={0.01}
          value={amount}
          disabled={busy}
          onChange={(event) => setAmount(event.target.value)}
        />
        <Input
          label="Approval reference"
          value={approvedBy}
          disabled={busy}
          onChange={(event) => setApprovedBy(event.target.value)}
        />
      </div>
      <fieldset className="space-y-2 text-xs" disabled={busy}>
        <legend className="mb-2 font-medium">Approved acceptance actions</legend>
        {SCOPES.map(({ id, label }) => (
          <label key={id} className="flex items-center gap-2">
            <input
              type="checkbox"
              aria-label={label}
              checked={scopes.includes(id)}
              disabled={id === "WORK_RUN_COMMAND" && !scopes.includes("WORK")}
              onChange={(event) => {
                const checked = event.target.checked;
                setScopes((previous) =>
                  checked
                    ? [...previous, id]
                    : previous.filter(
                        (scope) => scope !== id && (id !== "WORK" || scope !== "WORK_RUN_COMMAND"),
                      ),
                );
              }}
            />
            {label}
          </label>
        ))}
      </fieldset>
      <p className="text-xs text-[var(--fg-muted)]">
        Input is reserved conservatively from UTF-8 request content before each call.
        Provider-reported usage is checked afterwards; the application cannot guarantee a
        provider-side token or dollar hard stop. Cancelled or interrupted requests may still be
        charged.
      </p>
      <label className="flex items-start gap-2 text-xs">
        <input
          type="checkbox"
          aria-label="Acknowledge provider billing limits"
          checked={acknowledged}
          disabled={busy}
          onChange={(event) => setAcknowledged(event.target.checked)}
        />
        I approve this budget and understand that token limits are not a strict dollar cap. Provider
        prices, taxes and account spending limits must be managed with the provider. Missing usage
        blocks further acceptance; requests are never automatically retried.
      </label>
      <div className="flex gap-2">
        <Button size="sm" variant="secondary" disabled={busy} onClick={loadScopes}>
          Reload acceptance scopes
        </Button>
        <Button
          size="sm"
          loading={busy}
          disabled={
            busy ||
            !modelId ||
            !projectId ||
            !conversationId ||
            !acknowledged ||
            scopes.length === 0 ||
            !approvedBy.trim() ||
            !(Number(amount) > 0)
          }
          onClick={() => void authorize()}
        >
          Review billable acceptance limits
        </Button>
      </div>
      {message && (
        <p role="status" className="whitespace-pre-wrap text-xs">
          {message}
        </p>
      )}
    </Card>
  );
}
