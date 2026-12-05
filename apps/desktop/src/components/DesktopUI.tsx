import { Button } from "@ai-workspace/ui";
import { X } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";

export function ErrorNotice({
  message,
  onRetry,
}: {
  message: string | null;
  onRetry?: () => void;
}) {
  if (!message) return null;
  return (
    <div role="alert" className="error-notice">
      <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{message}</p>
      {onRetry && (
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function Modal({
  open,
  title,
  description,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      aria-describedby={description ? `${id}-description` : undefined}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="desktop-dialog"
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h2 id={id} className="text-base font-semibold">
            {title}
          </h2>
          {description && (
            <p id={`${id}-description`} className="mt-1 text-xs text-[var(--fg-muted)]">
              {description}
            </p>
          )}
        </div>
        <button
          type="button"
          aria-label={`Close ${title}`}
          className="icon-button"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
      {open && children}
    </dialog>
  );
}

export type Theme = "system" | "light" | "dark";
export interface WorkHandoff {
  nonce: number;
  projectId?: string;
  conversationId?: string;
  sourceRunId?: string;
  prompt?: string;
}
export type DesktopModel = Awaited<
  ReturnType<Window["epocanvas"]["chat"]["models"]>
>["models"][number];
export type Conversation = Awaited<
  ReturnType<Window["epocanvas"]["chat"]["listConversations"]>
>["conversations"][number];
export type ChatMessage = Awaited<
  ReturnType<Window["epocanvas"]["chat"]["getConversation"]>
>["messages"][number];
export type Project = Awaited<
  ReturnType<Window["epocanvas"]["projects"]["list"]>
>["projects"][number];
export type Run = Awaited<ReturnType<Window["epocanvas"]["work"]["getRun"]>>["run"];
