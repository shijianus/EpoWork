export async function readEditorFile(projectId: string, path: string) {
  const file = await window.epocanvas.projects.readFile(projectId, path);
  const bytes = new TextEncoder().encode(file.content);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const revision = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  if (file.content.includes("\0") || revision !== file.revision)
    throw new Error(
      `Cannot edit ${path}: this file is binary or is not valid UTF-8 text. Open it in an appropriate external editor. The file has not been changed.`,
    );
  const lineEndings = new Set(file.content.match(/\r\n|\r|\n/g));
  if (lineEndings.size > 1 || lineEndings.has("\r"))
    throw new Error(
      `Cannot edit ${path}: mixed or legacy line endings require an external editor to preserve the original bytes. The file has not been changed.`,
    );
  return file;
}
