import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { Annotation, Compartment, EditorState, Text, Transaction } from "@codemirror/state";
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

const diskUpdate = Annotation.define<boolean>();

export function ProjectEditor({
  path,
  content,
  active,
  onChange,
  onLine,
}: {
  path: string;
  content: string;
  active: boolean;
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
  const lineSeparator = useRef(new Compartment());
  useEffect(() => {
    if (!container.current) return;
    const instance = new EditorView({
      parent: container.current,
      state: EditorState.create({
        doc: initial.current,
        extensions: [
          lineSeparator.current.of(
            EditorState.lineSeparator.of(initial.current.includes("\r\n") ? "\r\n" : "\n"),
          ),
          EditorView.clipboardInputFilter.of((text, state) =>
            text.replace(/\r\n?|\n/g, state.lineBreak),
          ),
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
            if (
              update.docChanged &&
              !update.transactions.some((transaction) => transaction.annotation(diskUpdate))
            )
              callbacks.current.onChange(update.state.sliceDoc());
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
    if (instance && instance.state.sliceDoc() !== content)
      instance.dispatch({
        changes: {
          from: 0,
          to: instance.state.doc.length,
          insert: Text.of(content.split(/\r\n|\r|\n/)),
        },
        effects: lineSeparator.current.reconfigure(
          EditorState.lineSeparator.of(content.includes("\r\n") ? "\r\n" : "\n"),
        ),
        annotations: [diskUpdate.of(true), Transaction.addToHistory.of(false)],
      });
  }, [content]);
  useEffect(() => {
    const instance = view.current;
    if (!active || !instance) return;
    instance.requestMeasure();
    callbacks.current.onLine(instance.state.doc.lineAt(instance.state.selection.main.head).number);
  }, [active]);
  return (
    <div className={active ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}>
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
