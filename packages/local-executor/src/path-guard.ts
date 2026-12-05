import fs from "node:fs";
import path from "node:path";
import { ProjectRelativePathSchema } from "@ai-workspace/agent-core";

function lstatIfPresent(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/** Reject links/junctions, including links pointing back inside the same root. */
export function assertNoLinkedAncestors(absolutePath: string, allowMissing = false): void {
  const absolute = path.resolve(absolutePath);
  const parsed = path.parse(absolute);
  if (process.platform === "win32" && /^\\\\/.test(absolute))
    throw new Error("UNC project roots are not supported");
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = lstatIfPresent(current);
    if (!stat) {
      if (allowMissing) return;
      throw new Error(`Directory does not exist: ${current}`);
    }
    if (stat.isSymbolicLink()) throw new Error("Symlink or junction paths are not permitted");
    if (
      path.resolve(fs.realpathSync(current)).toLowerCase() !== path.resolve(current).toLowerCase()
    )
      throw new Error("Reparse or aliased path is not permitted");
  }
}
export function validateProjectRoot(projectRoot: string): string {
  if (
    !path.isAbsolute(projectRoot) ||
    Array.from(projectRoot).some((character) => character.charCodeAt(0) < 32)
  )
    throw new Error("An absolute trusted project root is required");
  if (
    process.platform === "win32" &&
    (projectRoot.slice(2).includes(":") ||
      /[. ](?:[\\/]|$)/.test(projectRoot) ||
      projectRoot.startsWith("\\\\"))
  )
    throw new Error("Invalid Windows project root");
  assertNoLinkedAncestors(projectRoot);
  if (!fs.statSync(projectRoot).isDirectory()) throw new Error("Project root must be a directory");
  return fs.realpathSync(projectRoot);
}
/** Lexical validation and every existing ancestor are checked, even for not-yet-created files. */
export function resolveInsideProject(projectRoot: string, relativePath = "."): string {
  const parsed = ProjectRelativePathSchema.parse(relativePath);
  const canonicalRoot = validateProjectRoot(projectRoot);
  const candidate = path.resolve(canonicalRoot, parsed.replace(/\\/g, "/"));
  const rel = path.relative(canonicalRoot, candidate);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
    throw new Error("Path escapes project root");
  let current = canonicalRoot;
  const parts = rel.split(path.sep).filter(Boolean);
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]!);
    const stat = lstatIfPresent(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new Error("Symlink or junction paths are not permitted");
    if (index < parts.length - 1 && !stat.isDirectory()) throw new Error("File used as directory");
    if (stat.isFile() && stat.nlink > 1) throw new Error("Hard-linked files are not permitted");
    const actual = fs.realpathSync(current);
    const actualRelative = path.relative(canonicalRoot, actual);
    if (
      actualRelative === ".." ||
      actualRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(actualRelative)
    )
      throw new Error("Symlink escapes project root");
  }
  return candidate;
}
