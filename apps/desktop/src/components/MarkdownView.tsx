import "katex/dist/katex.min.css";
import { Check, Copy } from "lucide-react";
import { Children, isValidElement, useEffect, useRef, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { errorText } from "../errors.js";

function plainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return plainText(node.props.children);
  return "";
}
function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const code = Children.toArray(children).find((child) =>
    isValidElement<{ className?: string }>(child),
  );
  const className = isValidElement<{ className?: string }>(code) ? code.props.className : "";
  const language = className?.match(/language-([^\s]+)/)?.[1] ?? "text";
  const text = plainText(children).replace(/\n$/, "");
  return (
    <div className="code-block">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-1 text-[11px] text-[var(--fg-muted)]">
        <span className="font-mono uppercase">{language}</span>
        <button
          type="button"
          className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5"
          aria-label={`Copy ${language} code`}
          onClick={() => {
            setError(null);
            if (!navigator.clipboard?.writeText) {
              setError("Clipboard unavailable. Select the code and copy it manually.");
              return;
            }
            void navigator.clipboard
              .writeText(text)
              .then(() => {
                setCopied(true);
                if (timer.current) clearTimeout(timer.current);
                timer.current = setTimeout(() => setCopied(false), 1500);
              })
              .catch((reason: unknown) => setError(`Copy failed: ${errorText(reason)}`));
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span role="status">{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      {error && (
        <p role="alert" className="px-3 py-1 text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
      <pre className="overflow-x-auto p-3 text-xs">{children}</pre>
    </div>
  );
}
export function MarkdownView({ content }: { content: string }) {
  return (
    <div className="desktop-markdown prose prose-sm max-w-none break-words text-[var(--fg)] dark:prose-invert prose-p:my-1.5">
      <Markdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex, rehypeHighlight]}
        components={{
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          a: ({ children, href }) => (
            <a href={href} title="External navigation may be blocked by the desktop app">
              {children}
            </a>
          ),
        }}
      >
        {content}
      </Markdown>
    </div>
  );
}
