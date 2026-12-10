import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  drawSelection,
} from "@codemirror/view";
import { openSearchPanel, searchKeymap, gotoLine } from "@codemirror/search";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { useEffect, useRef } from "react";

export function ProjectEditor({
  path,
  content,
  onChange,
  onLine,
}: {
  path: string;
  content: string;
  onChange: (value: string) => void;
  onLine: (line: number) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const callbacks = useRef({ onChange, onLine });
  useEffect(() => {
    callbacks.current = { onChange, onLine };
  }, [onChange, onLine]);
  const initial = useRef(content);
  useEffect(() => {
    if (!container.current) return;
    const instance = new EditorView({
      parent: container.current,
      state: EditorState.create({
        doc: initial.current,
        extensions: [
          lineNumbers(),
          history(),
          drawSelection(),
          highlightActiveLine(),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          syntaxHighlighting(defaultHighlightStyle),
          /\.[cm]?[jt]sx?$/.test(path)
            ? javascript({ typescript: /\.tsx?$/.test(path), jsx: /\.[jt]sx$/.test(path) })
            : [],
          EditorView.contentAttributes.of({
            "aria-label": `Edit ${path}`,
            role: "textbox",
            "aria-multiline": "true",
            spellcheck: "false",
          }),
          EditorView.theme({
            "&": {
              height: "100%",
              backgroundColor: "var(--bg)",
              color: "var(--fg)",
              fontSize: "12px",
            },
            ".cm-scroller": { overflow: "auto", fontFamily: "ui-monospace, monospace" },
            ".cm-content": { minHeight: "8rem", caretColor: "var(--fg)" },
            ".cm-gutters": {
              backgroundColor: "var(--surface)",
              color: "var(--fg-muted)",
              borderColor: "var(--border)",
            },
            ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--surface-elevated)" },
            ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
              backgroundColor: "#64748b55",
            },
            ".cm-panels": { backgroundColor: "var(--surface)", color: "var(--fg)" },
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) callbacks.current.onChange(update.state.doc.toString());
            if (update.selectionSet || update.docChanged)
              callbacks.current.onLine(
                update.state.doc.lineAt(update.state.selection.main.head).number,
              );
          }),
        ],
      }),
    });
    view.current = instance;
    return () => {
      view.current = null;
      instance.destroy();
    };
  }, [path]);
  useEffect(() => {
    const instance = view.current;
    if (instance && instance.state.doc.toString() !== content)
      instance.dispatch({ changes: { from: 0, to: instance.state.doc.length, insert: content } });
  }, [content]);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex gap-3 border-b border-[var(--border)] px-3 py-1 text-[11px] text-[var(--fg-muted)]">
        <span>
          {/\.[cm]?[jt]sx?$/.test(path) ? "JavaScript / TypeScript highlighting" : "Plain text"}
        </span>
        <button
          type="button"
          onClick={() => {
            if (view.current) {
              openSearchPanel(view.current);
              view.current.focus();
            }
          }}
        >
          Find (Ctrl+F)
        </button>
        <button
          type="button"
          onClick={() => {
            if (view.current) gotoLine(view.current);
          }}
        >
          Go to line (Alt+G)
        </button>
      </div>
      <div ref={container} className="min-h-0 flex-1 overflow-hidden" />
    </div>
  );
}
