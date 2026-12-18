import { ProjectEditor } from "../components/ProjectEditor.js";
import { ProjectFileTree } from "../components/ProjectFileTree.js";
import { readEditorFile } from "../components/project-files.js";
import { errorText } from "../errors.js";
import { Badge, Button, Card, Input } from "@ai-workspace/ui";
import {
  Briefcase,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Play,
  RefreshCw,
  Save,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ErrorNotice, Modal, type Project } from "../components/DesktopUI.js";

interface EditorFile {
  path: string;
  content: string;
  saved: string;
  revision: string;
  diskChanged?: boolean;
}
interface BuildState {
  id: string;
  projectId: string;
  command: string;
  phase: string;
  stdout: string;
  stderr: string;
  exitCode?: number;
  timedOut?: boolean;
  terminal: boolean;
}
type BuildEvent = Parameters<Parameters<Window["epocanvas"]["projects"]["onBuildEvent"]>[0]>[0];

export function ProjectsView({
  onOpenInWork,
  active,
  requestedProjectId,
  onProjectRequestHandled,
}: {
  onOpenInWork: (projectId: string) => void;
  active: boolean;
  requestedProjectId: string | null;
  onProjectRequestHandled: () => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeRef = useRef(activeId);
  useEffect(() => {
    activeRef.current = activeId;
  }, [activeId]);
  const [files, setFiles] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [tabs, setTabs] = useState<EditorFile[]>([]);
  const tabsRef = useRef(tabs);
  useLayoutEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);
  const checkingDisk = useRef(false);
  const queuedDiskCheck = useRef<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [gitStatus, setGitStatus] = useState("");
  const [gitDiff, setGitDiff] = useState("");
  const [gitError, setGitError] = useState<string | null>(null);
  const gitExpanded = useRef(false);
  const gitRefreshing = useRef(new Set<string>());
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [savePending, setSavePending] = useState(false);
  const saving = useRef(false);
  const [dialog, setDialog] = useState<"create" | "open" | null>(null);
  const [name, setName] = useState("");
  const [rootPath, setRootPath] = useState("");
  const [template, setTemplate] = useState<"blank" | "node-ts" | "react-vite">("node-ts");
  const [discard, setDiscard] = useState<{
    kind: "project" | "file" | "reload";
    target: string;
  } | null>(null);
  const [conflict, setConflict] = useState<{
    path: string;
    disk: string;
    revision: string;
  } | null>(null);
  const [buildCommand, setBuildCommand] = useState("npm run build");
  const [buildConfirm, setBuildConfirm] = useState(false);
  const [build, setBuild] = useState<BuildState | null>(null);
  const buildRef = useRef<BuildState | null>(null);
  const buildEvents = useRef<BuildEvent[]>([]);
  const buildStarting = useRef(false);
  const [cancelling, setCancelling] = useState(false);
  const [line, setLine] = useState(1);
  const editor = tabs.find((tab) => tab.path === selected);
  const dirty = tabs.some((tab) => tab.content !== tab.saved);
  const project = projects.find((item) => item.id === activeId);
  const working = !!build && !build.terminal;

  const loadProjects = useCallback(
    () =>
      window.epocanvas.projects.list().then((result) => {
        setProjects(result.projects);
        setActiveId((previous) => previous ?? result.projects[0]?.id ?? null);
      }),
    [],
  );
  const loadFiles = useCallback(
    (id: string) =>
      window.epocanvas.projects.listFiles(id).then((result) => {
        if (activeRef.current === id) setFiles(result.files);
      }),
    [],
  );
  const loadGit = useCallback((id: string): Promise<void> => {
    if (!gitExpanded.current || gitRefreshing.current.has(id)) return Promise.resolve();
    gitRefreshing.current.add(id);
    return Promise.all([
      window.epocanvas.projects.gitStatus(id),
      window.epocanvas.projects.gitDiff(id),
    ])
      .then(([result, diff]) => {
        if (activeRef.current === id) {
          setGitStatus(result.stdout || (result.clean ? "Working tree clean" : "No status output"));
          setGitDiff(diff.diff);
          setGitError(null);
        }
      })
      .catch((reason: unknown) => {
        if (activeRef.current === id) {
          setGitError(errorText(reason));
          setGitStatus("");
          setGitDiff("");
        }
      })
      .finally(() => {
        gitRefreshing.current.delete(id);
      });
  }, []);
  const refreshOpenFiles = useCallback(async function refresh(id: string): Promise<void> {
    if (saving.current || activeRef.current !== id) return;
    if (checkingDisk.current) {
      queuedDiskCheck.current = id;
      return;
    }
    checkingDisk.current = true;
    const snapshots = tabsRef.current;
    try {
      const results = await Promise.allSettled(
        snapshots.map(async (tab) => ({
          tab,
          disk: await readEditorFile(id, tab.path),
        })),
      );
      if (activeRef.current !== id) return;
      setTabs((previous) =>
        previous.map((tab) => {
          const result = results.find(
            (entry) => entry.status === "fulfilled" && entry.value.tab === tab,
          );
          if (!result || result.status !== "fulfilled") return tab;
          const { disk } = result.value;
          if (disk.revision === tab.revision)
            return tab.diskChanged ? { ...tab, diskChanged: false } : tab;
          if (tab.content !== tab.saved) return { ...tab, diskChanged: true };
          return {
            path: tab.path,
            content: disk.content,
            saved: disk.content,
            revision: disk.revision,
          };
        }),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") setError(errorText(failed.reason));
    } finally {
      checkingDisk.current = false;
      const queued = queuedDiskCheck.current;
      queuedDiskCheck.current = null;
      if (queued) await refresh(queued);
    }
  }, []);
  useEffect(() => {
    void loadProjects().catch((reason: unknown) => setError(errorText(reason)));
  }, [loadProjects]);
  useEffect(() => {
    if (!activeId) return;
    void Promise.all([loadFiles(activeId), loadGit(activeId)])
      .catch((reason: unknown) => setError(errorText(reason)))
      .finally(() => setLoading(false));
  }, [activeId, loadFiles, loadGit]);
  const refreshProject = useCallback(
    (id: string) =>
      Promise.all([loadFiles(id), loadGit(id), refreshOpenFiles(id)]).catch((reason: unknown) => {
        if (activeRef.current === id) setError(errorText(reason));
      }),
    [loadFiles, loadGit, refreshOpenFiles],
  );
  useEffect(() => {
    if (!active || !activeId) return;
    const refresh = () => void refreshProject(activeId);
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [active, activeId, refreshProject]);
  // Install the guard in the same commit as the edited buffer, including when
  // Projects is hidden behind Work. A pending save can still change the baseline.
  useLayoutEffect(() => {
    if (!dirty && !working && !savePending) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, working, savePending]);
  const applyBuildEvent = useCallback(
    (event: BuildEvent) => {
      const current = buildRef.current;
      if (!current || current.id !== event.buildId || current.terminal) return;
      const next = { ...current };
      if (event.type === "stdout") next.stdout += event.text ?? "";
      if (event.type === "stderr") next.stderr += event.text ?? "";
      if (event.type === "started") next.phase = "Running";
      if (["completed", "cancelled", "failed", "interrupted", "error"].includes(event.type)) {
        next.terminal = true;
        next.phase = event.type;
        next.exitCode = event.exitCode;
        next.timedOut = event.timedOut;
        setCancelling(false);
        if (event.message) next.stderr += `${event.message}\n`;
        void loadGit(current.projectId);
        void loadFiles(current.projectId).catch((reason: unknown) => setError(errorText(reason)));
      }
      buildRef.current = next;
      setBuild(next);
    },
    [loadFiles, loadGit],
  );
  useEffect(
    () =>
      window.epocanvas.projects.onBuildEvent((event) => {
        if (buildStarting.current && !buildRef.current) buildEvents.current.push(event);
        else applyBuildEvent(event);
      }),
    [applyBuildEvent],
  );

  const switchProject = useCallback((id: string) => {
    setLoading(true);
    setFiles([]);
    setGitDiff("");
    setGitStatus("");
    setGitError(null);
    activeRef.current = id;
    setActiveId(id);
    tabsRef.current = [];
    setTabs([]);
    setSelected(null);
    setQuery("");
    setError(null);
    setStatus("");
    setConflict(null);
  }, []);
  const selectProject = useCallback(
    (id: string) => {
      if (id === activeId) return;
      if (dirty) setDiscard({ kind: "project", target: id });
      else switchProject(id);
    },
    [activeId, dirty, switchProject],
  );
  useEffect(() => {
    if (!active || !requestedProjectId || busy) return;
    let current = true;
    void window.epocanvas.projects
      .list()
      .then(async ({ projects: available }) => {
        if (!current) return;
        setProjects(available);
        if (!available.some((item) => item.id === requestedProjectId)) {
          setError("The project for this Work run is no longer registered.");
        } else if (working) {
          setError("Finish the current project operation, then open the Work result again.");
        } else if (requestedProjectId === activeId) {
          setError(null);
          await refreshOpenFiles(requestedProjectId);
          if (!current) return;
        } else {
          setError(null);
          selectProject(requestedProjectId);
        }
        onProjectRequestHandled();
      })
      .catch((reason: unknown) => {
        if (current) {
          setError(errorText(reason));
          onProjectRequestHandled();
        }
      });
    return () => {
      current = false;
    };
  }, [
    active,
    requestedProjectId,
    activeId,
    busy,
    working,
    refreshOpenFiles,
    selectProject,
    onProjectRequestHandled,
  ]);
  const openFile = async (path: string) => {
    if (!activeId) return;
    if (tabs.some((tab) => tab.path === path)) {
      setSelected(path);
      return;
    }
    const id = activeId;
    setBusy(true);
    setError(null);
    try {
      const result = await readEditorFile(id, path);
      if (activeRef.current !== id) return;
      setTabs((previous) =>
        previous.some((tab) => tab.path === path)
          ? previous
          : [
              ...previous,
              { path, content: result.content, saved: result.content, revision: result.revision },
            ],
      );
      setSelected(path);
      setLine(1);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };
  const saveFile = useCallback(async () => {
    const current = tabs.find((tab) => tab.path === selected);
    if (!activeId || !current || current.content === current.saved || busy || saving.current)
      return;
    const id = activeId;
    // React state does not synchronously disable a second Ctrl/Cmd+S in the same turn.
    saving.current = true;
    setSavePending(true);
    setBusy(true);
    setError(null);
    setStatus("");
    try {
      if (!/^[a-f0-9]{64}$/.test(current.revision))
        throw new Error("The file has no valid read revision. Reload it before saving.");
      // Always use the editor's original baseline. Re-reading here must never silently
      // accept an external edit (including another tab/window's successful save).
      const saved = await window.epocanvas.projects.writeFile(
        id,
        current.path,
        current.content,
        current.revision,
      );
      if (activeRef.current !== id) return;
      if (!/^[a-f0-9]{64}$/.test(saved.revision))
        throw new Error("The save returned no valid revision. Reload to verify the disk version.");
      setTabs((previous) =>
        previous.map((tab) =>
          tab.path === current.path
            ? { ...tab, saved: current.content, revision: saved.revision, diskChanged: false }
            : tab,
        ),
      );
      setStatus(`Saved ${current.path}`);
      void loadGit(id);
    } catch (reason) {
      if (activeRef.current !== id) return;
      const message = errorText(reason);
      setError(message);
      if (/(?:FILE|REVISION)_CONFLICT/.test(message)) {
        try {
          const disk = await readEditorFile(id, current.path);
          if (activeRef.current === id)
            setConflict({ path: current.path, disk: disk.content, revision: disk.revision });
        } catch {
          /* The original save error remains visible; the editor buffer is retained. */
        }
      }
    } finally {
      saving.current = false;
      setSavePending(false);
      setBusy(false);
    }
  }, [activeId, busy, tabs, selected, loadGit]);
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveFile();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, saveFile]);
  const reloadFile = async (path: string) => {
    if (!activeId) return;
    const id = activeId;
    const snapshot = tabsRef.current.find((tab) => tab.path === path);
    if (!snapshot) return;
    setBusy(true);
    setError(null);
    try {
      const result = await readEditorFile(id, path);
      if (activeRef.current !== id) return;
      if (tabsRef.current.find((tab) => tab.path === path) !== snapshot) {
        setStatus("Reload skipped because you continued editing. Your buffer is retained.");
        return;
      }
      setTabs((previous) =>
        previous.map((tab) =>
          tab === snapshot
            ? { path, content: result.content, saved: result.content, revision: result.revision }
            : tab,
        ),
      );
      setStatus(`Reloaded ${path} from disk`);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };
  const register = async () => {
    if (!rootPath.trim() || (dialog === "create" && !name.trim())) return;
    setBusy(true);
    setError(null);
    try {
      const result =
        dialog === "open"
          ? await window.epocanvas.projects.open({
              rootPath: rootPath.trim(),
              ...(name.trim() ? { name: name.trim() } : {}),
            })
          : await window.epocanvas.projects.create({
              rootPath: rootPath.trim(),
              name: name.trim(),
              template,
            });
      await loadProjects();
      // Reopening the registered folder keeps the same id, so the project effect won't run.
      if (result.project.id === activeRef.current) {
        setQuery("");
        await refreshProject(result.project.id);
      } else {
        switchProject(result.project.id);
      }
      setDialog(null);
      setName("");
      setRootPath("");
      setStatus(
        dialog === "open"
          ? "Existing project opened. No template files written."
          : "Project created.",
      );
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };
  const startBuild = async () => {
    if (!activeId || buildStarting.current || (buildRef.current && !buildRef.current.terminal))
      return;
    setBusy(true);
    setError(null);
    buildStarting.current = true;
    buildRef.current = null;
    buildEvents.current = [];
    try {
      const result = await window.epocanvas.projects.startBuild(activeId, buildCommand.trim());
      const next: BuildState = {
        id: result.buildId,
        projectId: activeId,
        command: buildCommand.trim(),
        phase: "Requested",
        stdout: "",
        stderr: "",
        terminal: false,
      };
      buildRef.current = next;
      setBuild(next);
      setBuildConfirm(false);
      for (const event of buildEvents.current) applyBuildEvent(event);
      buildEvents.current = [];
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
      buildStarting.current = false;
    }
  };
  const cancelBuild = async () => {
    if (!build) return;
    setCancelling(true);
    try {
      await window.epocanvas.projects.cancelBuild(build.id);
    } catch (reason) {
      setError(errorText(reason));
      setCancelling(false);
    }
  };

  return (
    <div className="flex h-full min-h-0">
      <aside className="view-sidebar w-56">
        <Button
          size="sm"
          disabled={dirty || busy}
          onClick={() => {
            setError(null);
            setDialog("create");
          }}
        >
          <FolderPlus size={14} />
          New Project
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={dirty || busy}
          onClick={() => {
            setError(null);
            setDialog("open");
          }}
        >
          <FolderOpen size={14} />
          Open Existing Project
        </Button>
        {dirty && (
          <p className="empty-note">
            Save or close modified tabs before creating or opening another project.
          </p>
        )}
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
          {projects.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-current={item.id === activeId ? "true" : undefined}
              disabled={busy}
              className={`history-item block w-full text-left ${item.id === activeId ? "is-active" : ""}`}
              onClick={() => selectProject(item.id)}
            >
              <span className="block truncate text-xs font-semibold">{item.name}</span>
              <span
                className="block truncate text-[10px] text-[var(--fg-subtle)]"
                title={item.root_path}
              >
                {item.root_path}
              </span>
            </button>
          ))}
          {!projects.length && (
            <p className="empty-note">
              Create a new folder or open an existing project. These are separate operations.
            </p>
          )}
        </div>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col" aria-label="Local project workspace">
        <ErrorNotice message={error} />
        {!project ? (
          <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
            <FolderGit2 size={32} className="mb-3 text-[var(--fg-subtle)]" />
            <h1 className="text-sm font-semibold">No Local Project Selected</h1>
            <p className="empty-note">
              New Project creates files in a new directory. Open Existing Project registers an
              existing directory without scaffolding.
            </p>
          </div>
        ) : (
          <>
            <header className="view-toolbar">
              <div className="min-w-0 flex-1">
                <h1 className="text-sm font-semibold">{project.name}</h1>
                <p
                  className="truncate text-[10px] text-[var(--fg-subtle)]"
                  title={project.root_path}
                >
                  {project.root_path}
                </p>
              </div>
              <Badge tone="neutral">{project.template}</Badge>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void refreshProject(project.id)}
              >
                <RefreshCw size={14} />
                Refresh
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={dirty || working || busy || savePending}
                title={dirty ? "Save modified files before handing off" : undefined}
                onClick={() => onOpenInWork(project.id)}
              >
                <Briefcase size={14} />
                Run Agent in Project
              </Button>
            </header>
            <div className="flex min-h-0 flex-1">
              <aside className="flex w-52 shrink-0 flex-col gap-2 overflow-y-auto border-r border-[var(--border)] bg-[var(--surface)] p-2">
                <Input
                  aria-label="Search project files"
                  placeholder="Find file by path…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                <p className="text-[11px] text-[var(--fg-muted)]">
                  Files ({files.length}) {loading ? "· Loading…" : ""}
                </p>
                <ProjectFileTree
                  files={files.filter((path) => path.toLowerCase().includes(query.toLowerCase()))}
                  selected={selected}
                  dirty={
                    new Set(tabs.filter((tab) => tab.content !== tab.saved).map((tab) => tab.path))
                  }
                  disabled={busy}
                  onOpen={(path) => void openFile(path)}
                />
                {files.length >= 1500 && (
                  <p className="empty-note">
                    Listing limited to 1,500 files. Protected files, dependencies and build outputs
                    are excluded.
                  </p>
                )}
                {!loading &&
                  !files.some((path) => path.toLowerCase().includes(query.toLowerCase())) && (
                    <p className="empty-note">
                      {query ? "No matching file paths." : "This project has no readable files."}
                    </p>
                  )}
              </aside>
              <div className="flex min-w-0 flex-1 flex-col">
                <div
                  className="flex shrink-0 overflow-x-auto border-b border-[var(--border)]"
                  role="tablist"
                  aria-label="Open files"
                >
                  {tabs.map((tab) => (
                    <div
                      key={tab.path}
                      className={`flex items-center border-r border-[var(--border)] ${tab.path === selected ? "is-active" : ""}`}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={tab.path === selected}
                        className="max-w-60 truncate px-3 py-2 font-mono text-[11px]"
                        onClick={() => setSelected(tab.path)}
                      >
                        {tab.path}
                        {tab.content !== tab.saved ? " *" : ""}
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        disabled={busy}
                        aria-label={`Close ${tab.path}`}
                        onClick={() => {
                          if (tab.content !== tab.saved) {
                            setDiscard({ kind: "file", target: tab.path });
                            return;
                          }
                          setTabs((previous) => previous.filter((item) => item.path !== tab.path));
                          if (selected === tab.path)
                            setSelected(tabs.find((item) => item.path !== tab.path)?.path ?? null);
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  ))}
                </div>
                {editor ? (
                  <>
                    <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-3 py-1 text-[11px]">
                      <span role="status">
                        Ln {line} · {editor.content.split("\n").length} lines ·{" "}
                        {savePending
                          ? "Saving…"
                          : editor.diskChanged
                            ? "Changed on disk · Unsaved buffer retained"
                            : editor.content !== editor.saved
                              ? "Unsaved changes"
                              : "Saved"}
                      </span>
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            editor.content !== editor.saved
                              ? setDiscard({ kind: "reload", target: editor.path })
                              : void reloadFile(editor.path)
                          }
                        >
                          Reload file
                        </Button>
                        <Button
                          size="sm"
                          disabled={busy || editor.content === editor.saved}
                          onClick={() => void saveFile()}
                        >
                          <Save size={14} />
                          Save
                        </Button>
                      </div>
                    </div>
                  </>
                ) : (
                  <p className="empty-note flex flex-1 items-center justify-center">
                    Select a file to inspect or edit. Ctrl/Cmd+S saves the active tab.
                  </p>
                )}
                {tabs.map((tab) => (
                  <ProjectEditor
                    key={`${activeId}:${tab.path}`}
                    path={tab.path}
                    content={tab.content}
                    active={selected === tab.path}
                    onLine={(next) => {
                      if (selected === tab.path) setLine(next);
                    }}
                    onChange={(content) => {
                      setTabs((previous) =>
                        previous.map((item) =>
                          item.path === tab.path ? { ...item, content } : item,
                        ),
                      );
                      setStatus("");
                    }}
                  />
                ))}
                {status && (
                  <p role="status" className="px-3 py-1 text-xs text-[var(--fg-muted)]">
                    {status}
                  </p>
                )}
                <div className="max-h-[46%] shrink-0 space-y-2 overflow-y-auto border-t border-[var(--border)] bg-[var(--surface)] p-3">
                  <details
                    onToggle={(event) => {
                      gitExpanded.current = event.currentTarget.open;
                      if (event.currentTarget.open) void loadGit(project.id);
                    }}
                  >
                    <summary className="text-xs">Git status & diff</summary>
                    {gitError ? (
                      <p role="status" className="empty-note">
                        Git unavailable: {gitError}
                      </p>
                    ) : (
                      <>
                        <pre className="data-output">{gitStatus || "No Git status loaded."}</pre>
                        <pre className="data-output">
                          {gitDiff ||
                            "No tracked diff. Untracked file contents are not included by git diff."}
                        </pre>
                      </>
                    )}
                  </details>
                  <div className="flex items-center gap-2">
                    <input
                      aria-label="Build command"
                      value={buildCommand}
                      disabled={working || busy}
                      onChange={(event) => setBuildCommand(event.target.value)}
                      className="min-w-0 flex-1 font-mono"
                    />
                    {working ? (
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={cancelling}
                        onClick={() => void cancelBuild()}
                      >
                        <Square size={14} />
                        {cancelling ? "Cancelling…" : "Cancel build"}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        disabled={busy || dirty || !buildCommand.trim()}
                        onClick={() => setBuildConfirm(true)}
                      >
                        <Play size={14} />
                        Run Build
                      </Button>
                    )}
                  </div>
                  {dirty && (
                    <p className="text-xs text-[var(--fg-muted)]">
                      Save modified files before building; builds use files on disk.
                    </p>
                  )}
                  {build && (
                    <Card className="p-2.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <Badge
                          tone={
                            build.exitCode === 0
                              ? "success"
                              : ["failed", "interrupted", "error"].includes(build.phase)
                                ? "danger"
                                : build.terminal
                                  ? "warning"
                                  : "accent"
                          }
                        >
                          {build.timedOut
                            ? "Timed out"
                            : build.exitCode != null
                              ? `Exit ${build.exitCode}`
                              : build.phase}
                        </Badge>
                        <span className="font-mono">{build.command}</span>
                        <span>{projects.find((item) => item.id === build.projectId)?.name}</span>
                        {cancelling && (
                          <span role="status">
                            Cancellation requested; waiting for process exit.
                          </span>
                        )}
                      </div>
                      <pre aria-label="Build stdout" className="data-output">
                        {build.stdout ||
                          (build.terminal
                            ? "No stdout."
                            : "Output appears when the command exits.")}
                      </pre>
                      {build.stderr && (
                        <pre aria-label="Build stderr" className="data-output text-[var(--danger)]">
                          {build.stderr}
                        </pre>
                      )}
                    </Card>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </section>
      <Modal
        open={dialog !== null}
        title={dialog === "open" ? "Open Existing Project" : "Create Local Project"}
        description={
          dialog === "open"
            ? "Register an existing directory. No scaffold files will be written."
            : "Creates template files in a new directory. Use Open Existing Project for an existing directory."
        }
        onClose={() => {
          if (!busy) setDialog(null);
        }}
      >
        <div className="space-y-3">
          <ErrorNotice message={error} />
          <Input
            label={dialog === "open" ? "Project name (optional)" : "Project name"}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <Input
                label="Local directory path"
                value={rootPath}
                onChange={(event) => setRootPath(event.target.value)}
                placeholder="C:\Projects\my-local-app"
              />
            </div>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                void window.epocanvas.projects
                  .pickDirectory()
                  .then((result) => {
                    if (result.path) setRootPath(result.path);
                  })
                  .catch((reason: unknown) => setError(errorText(reason)));
              }}
            >
              Browse
            </Button>
          </div>
          {dialog === "create" && (
            <label className="field-label">
              Template
              <select
                value={template}
                onChange={(event) => setTemplate(event.target.value as typeof template)}
              >
                <option value="node-ts">Node.js Starter (with build script)</option>
                <option value="react-vite">React + Vite Starter</option>
                <option value="blank">Blank Project</option>
              </select>
            </label>
          )}
          <div className="dialog-actions">
            <Button variant="ghost" disabled={busy} onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button
              loading={busy}
              disabled={!rootPath.trim() || (dialog === "create" && !name.trim())}
              onClick={() => void register()}
            >
              {dialog === "open" ? "Open Project" : "Create Project"}
            </Button>
          </div>
        </div>
      </Modal>
      <Modal
        open={!!discard}
        title="Discard unsaved changes?"
        description={
          discard?.kind === "project"
            ? "Switching projects will discard all unsaved editor buffers in this project."
            : "The modified editor buffer will be discarded. This cannot be undone."
        }
        onClose={() => setDiscard(null)}
      >
        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => setDiscard(null)}>
            Keep editing
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              if (!discard) return;
              if (discard.kind === "project") switchProject(discard.target);
              else if (discard.kind === "reload") void reloadFile(discard.target);
              else {
                setTabs((previous) => previous.filter((tab) => tab.path !== discard.target));
                if (selected === discard.target)
                  setSelected(tabs.find((tab) => tab.path !== discard.target)?.path ?? null);
              }
              setDiscard(null);
            }}
          >
            Discard changes
          </Button>
        </div>
      </Modal>
      <Modal
        open={!!conflict}
        title="File changed on disk"
        description="Your edit has not overwritten the external change. Compare the disk version below. Keep your buffer and merge manually, or reload the disk version."
        onClose={() => setConflict(null)}
      >
        <pre className="data-output max-h-60">{conflict?.disk}</pre>
        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => setConflict(null)}>
            Keep my buffer
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              if (!conflict) return;
              setTabs((previous) =>
                previous.map((tab) =>
                  tab.path === conflict.path
                    ? {
                        ...tab,
                        saved: conflict.disk,
                        revision: conflict.revision,
                        diskChanged: false,
                      }
                    : tab,
                ),
              );
              setConflict(null);
              setStatus("Disk baseline accepted. Review and merge your buffer before saving.");
            }}
          >
            Use disk as merge baseline
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              if (!conflict) return;
              setDiscard({ kind: "reload", target: conflict.path });
              setConflict(null);
            }}
          >
            Reload disk version
          </Button>
        </div>
      </Modal>
      <Modal
        open={buildConfirm}
        title="Authorize local build execution"
        description="Project scripts can execute arbitrary code with your OS permissions, modify files, read accessible data and access the network. Path checks do not sandbox a script. Only run commands from projects you trust. The main process will also request native authorization."
        onClose={() => {
          if (!busy) setBuildConfirm(false);
        }}
      >
        <p className="break-all font-mono text-xs">
          {project?.root_path}
          <br />
          {buildCommand}
        </p>
        <ErrorNotice message={error} />
        <div className="dialog-actions">
          <Button variant="ghost" disabled={busy} onClick={() => setBuildConfirm(false)}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void startBuild()}>
            Authorize and run build
          </Button>
        </div>
      </Modal>
    </div>
  );
}
