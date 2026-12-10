interface Tree {
  files: string[];
  directories: Map<string, Tree>;
}
export function ProjectFileTree({
  files,
  selected,
  dirty,
  disabled,
  onOpen,
}: {
  files: string[];
  selected: string | null;
  dirty: Set<string>;
  disabled: boolean;
  onOpen: (path: string) => void;
}) {
  const root: Tree = { files: [], directories: new Map() };
  for (const path of files) {
    const parts = path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.directories.has(part))
        node.directories.set(part, { files: [], directories: new Map() });
      node = node.directories.get(part)!;
    }
    node.files.push(path);
  }
  const render = (node: Tree, prefix: string) => (
    <>
      {[...node.directories]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, child]) => (
          <details key={`${prefix}${name}`} open className="pl-2">
            <summary className="cursor-pointer py-1 text-xs text-[var(--fg-muted)]">
              {name}/
            </summary>
            {render(child, `${prefix}${name}/`)}
          </details>
        ))}
      {node.files.map((path) => (
        <button
          key={path}
          type="button"
          disabled={disabled}
          aria-label={path}
          className={`file-item ${path === selected ? "is-active" : ""}`}
          title={path}
          onClick={() => onOpen(path)}
        >
          {path}
          {dirty.has(path) ? " *" : ""}
        </button>
      ))}
    </>
  );
  return <div aria-label="Project file tree">{render(root, "")}</div>;
}
