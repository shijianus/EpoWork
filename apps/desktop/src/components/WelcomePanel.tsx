import { Button } from "@ai-workspace/ui";

export function WelcomePanel({
  onSettings,
  onProjects,
  onWork,
  onDismiss,
}: {
  onSettings: () => void;
  onProjects: () => void;
  onWork: () => void;
  onDismiss: () => void;
}) {
  return (
    <section
      aria-label="Welcome guide"
      className="max-h-[42vh] shrink-0 space-y-2 overflow-y-auto border-b border-[var(--border)] bg-[var(--surface)] p-4 text-xs"
    >
      <h1 className="text-base font-semibold">Welcome to EpoCanvas AI Workspace</h1>
      <p>
        EpoWork is the source repository. This desktop app brings text Chat, coding tasks and local
        projects together. Stage 1 alpha is for approved internal evaluation.
      </p>
      <p>
        Conversations, settings and task history stay on this device. Sending Chat shares its recent
        conversation text with the selected provider. Work sends your task, attached Chat context
        and tool results, including project content it reads. Provider requests may incur charges.
        Saving a key or opening this guide sends no model request.
      </p>
      <p>
        Start with a local project without an API key, or choose a provider and model in Settings.
        Text and tool support varies by model; image input, attachments and web search are
        unavailable in this release. Connection tests require a separate explicit authorization.
      </p>
      <p>
        Controlled Work permits bounded file tools with one-time write approval. Trusted project
        mode additionally permits separately approved commands with your Windows account
        permissions. The executor is not an OS sandbox. Review the exact target and parameters
        before approval.
      </p>
      <p>
        If something fails, reload local settings or task history, review INTERRUPTED tasks and
        unsaved files before retrying, or restore a verified SQLite backup to a new directory in
        Settings. No task is automatically replayed after restart.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={onProjects}>
          Start with local Projects
        </Button>
        <Button size="sm" variant="secondary" onClick={onSettings}>
          Configure provider & data
        </Button>
        <Button size="sm" variant="ghost" onClick={onWork}>
          Review Work history
        </Button>
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          Dismiss welcome
        </Button>
      </div>
    </section>
  );
}
