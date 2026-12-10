import { Button, ToastProvider } from "@ai-workspace/ui";
import { Briefcase, FolderGit2, Layers, MessageSquare, Moon, Settings, Sun } from "lucide-react";
import { Component, useCallback, useEffect, useState, type ErrorInfo, type ReactNode } from "react";
import { ErrorNotice, type Theme, type WorkHandoff } from "./components/DesktopUI.js";
import { WelcomePanel } from "./components/WelcomePanel.js";
import { ChatView } from "./views/ChatView.js";
import { ProjectsView } from "./views/ProjectsView.js";
import { SettingsView } from "./views/SettingsView.js";
import { WorkView } from "./views/WorkView.js";

type TabId = "chat" | "work" | "projects" | "settings";
const TABS: Array<{ id: TabId; label: string; Icon: typeof MessageSquare }> = [
  { id: "chat", label: "Chat", Icon: MessageSquare },
  { id: "work", label: "Work", Icon: Briefcase },
  { id: "projects", label: "Projects", Icon: FolderGit2 },
  { id: "settings", label: "Settings", Icon: Settings },
];
class DesktopErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    /* Do not log potentially sensitive model or credential state. */
  }
  override render() {
    if (this.state.failed)
      return (
        <div
          role="alert"
          className="flex h-screen flex-col items-center justify-center gap-4 bg-[var(--bg)] p-8 text-center text-[var(--fg)]"
        >
          <h1 className="text-lg font-semibold">The desktop interface could not continue</h1>
          <p className="max-w-md text-sm">
            Reloading may discard unsaved editor changes. Local history remains on disk. An active
            task may still be running; review Work history after reloading.
          </p>
          <Button onClick={() => window.location.reload()}>Reload app</Button>
        </div>
      );
    return this.props.children;
  }
}
function initialTheme(): Theme {
  try {
    const value = localStorage.getItem("epocanvas.desktop.theme");
    if (value === "dark" || value === "light" || value === "system") return value;
  } catch {
    /* Theme remains usable for the current app session. */
  }
  return "system";
}
function DesktopShell() {
  const [tab, setTab] = useState<TabId>("chat");
  const [welcome, setWelcome] = useState(() => {
    try {
      return localStorage.getItem("epocanvas.desktop.welcome.v1") !== "done";
    } catch {
      return true;
    }
  });
  const dismissWelcome = () => {
    setWelcome(false);
    try {
      localStorage.setItem("epocanvas.desktop.welcome.v1", "done");
    } catch {
      /* The guide remains available for the current session. */
    }
  };
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [dark, setDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  const [themeError, setThemeError] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<WorkHandoff | null>(null);
  const [chatConversation, setChatConversation] = useState<{ id: string } | null>(null);
  const [requestedProjectId, setRequestedProjectId] = useState<string | null>(null);
  const clearProjectRequest = useCallback(() => setRequestedProjectId(null), []);
  const [refreshTick, setRefreshTick] = useState(0);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const next = theme === "system" ? media.matches : theme === "dark";
      setDark(next);
      document.documentElement.classList.toggle("dark", next);
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  const changeTheme = (value: Theme) => {
    setTheme(value);
    try {
      localStorage.setItem("epocanvas.desktop.theme", value);
      setThemeError(null);
    } catch {
      setThemeError(
        "Theme changed for this session, but this device could not save the preference.",
      );
    }
  };
  if (!window.epocanvas)
    return (
      <div role="alert" className="p-8 text-sm">
        The secure desktop bridge is unavailable. Open the Electron desktop app; this UI cannot
        access local projects in a standalone browser.
      </div>
    );
  return (
    <div className="flex h-screen bg-[var(--bg)] text-[var(--fg)]">
      <aside className="flex w-44 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)] xl:w-52">
        <div className="flex h-13 items-center justify-between border-b border-[var(--border)] px-3">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent)] text-[var(--accent-fg)]">
              <Layers className="h-4 w-4" />
            </div>
            <span className="text-sm font-semibold">EpoCanvas</span>
          </div>
          <button
            type="button"
            aria-label={`Switch to ${dark ? "light" : "dark"} theme`}
            className="icon-button"
            onClick={() => changeTheme(dark ? "light" : "dark")}
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </div>
        <nav aria-label="Desktop navigation" className="flex-1 space-y-1 p-2">
          {TABS.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={tab === id ? "page" : undefined}
              onClick={() => setTab(id)}
              className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${tab === id ? "bg-[var(--accent)]/12 text-[var(--accent)]" : "text-[var(--fg-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"}`}
            >
              <Icon size={16} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="border-t border-[var(--border)] p-3 text-[11px] text-[var(--fg-subtle)]">
          <button
            type="button"
            className="mb-2 text-xs text-[var(--accent)]"
            onClick={() => setWelcome(true)}
          >
            Welcome & recovery guide
          </button>
          <div>Local-first Desktop Mode</div>
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <ErrorNotice message={themeError} />
        {welcome && (
          <WelcomePanel
            onDismiss={dismissWelcome}
            onProjects={() => {
              dismissWelcome();
              setTab("projects");
            }}
            onSettings={() => {
              dismissWelcome();
              setTab("settings");
            }}
            onWork={() => {
              dismissWelcome();
              setTab("work");
            }}
          />
        )}
        <div className="min-h-0 flex-1">
          <div className={tab === "chat" ? "h-full" : "hidden"}>
            <ChatView
              active={tab === "chat"}
              refreshTick={refreshTick}
              initialConversation={chatConversation}
              onOpenSettings={() => setTab("settings")}
              onOpenWork={(conversationId) => {
                setHandoff({ nonce: Date.now(), conversationId });
                setTab("work");
              }}
            />
          </div>
          <div className={tab === "work" ? "h-full" : "hidden"}>
            <WorkView
              active={tab === "work"}
              refreshTick={refreshTick}
              handoff={handoff}
              onOpenProject={(projectId) => {
                setRequestedProjectId(projectId);
                setTab("projects");
              }}
              onOpenChat={(conversationId) => {
                setChatConversation({ id: conversationId });
                setRefreshTick((previous) => previous + 1);
                setTab("chat");
              }}
            />
          </div>
          <div className={tab === "projects" ? "h-full" : "hidden"}>
            <ProjectsView
              active={tab === "projects"}
              requestedProjectId={requestedProjectId}
              onProjectRequestHandled={clearProjectRequest}
              onOpenInWork={(projectId) => {
                setHandoff({ nonce: Date.now(), projectId });
                setTab("work");
              }}
            />
          </div>
          <div className={tab === "settings" ? "h-full" : "hidden"}>
            <SettingsView
              active={tab === "settings"}
              theme={theme}
              onThemeChange={changeTheme}
              onUpdated={() => setRefreshTick((previous) => previous + 1)}
            />
          </div>
        </div>
      </main>
    </div>
  );
}
export function App() {
  return (
    <DesktopErrorBoundary>
      <ToastProvider>
        <DesktopShell />
      </ToastProvider>
    </DesktopErrorBoundary>
  );
}
