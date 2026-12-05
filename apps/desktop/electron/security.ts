import { pathToFileURL } from "node:url";

export function rendererLocation(rendererPath: string, devUrl?: string): string {
  if (devUrl) {
    const url = new URL(devUrl);
    if (
      url.protocol !== "http:" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username ||
      url.password
    ) {
      throw new Error("The development renderer must use a local HTTP origin.");
    }
    return url.href;
  }
  return pathToFileURL(rendererPath).href;
}

export function isTrustedRendererUrl(candidate: string, expected: string): boolean {
  try {
    const actual = new URL(candidate);
    const trusted = new URL(expected);
    actual.hash = "";
    trusted.hash = "";
    return actual.href === trusted.href;
  } catch {
    return false;
  }
}

export function createStreamingRedactor(
  secrets: ReadonlySet<string>,
  redact: (value: string) => string,
) {
  let pending = "";
  return (chunk: string, final = false): string => {
    pending = redact(pending + chunk);
    let hold = 0;
    if (!final) {
      for (const secret of secrets) {
        for (let length = Math.min(secret.length - 1, pending.length); length > hold; length -= 1) {
          if (pending.endsWith(secret.slice(0, length))) {
            hold = length;
            break;
          }
        }
      }
    }
    const output = hold ? pending.slice(0, -hold) : pending;
    pending = hold ? pending.slice(-hold) : "";
    return output;
  };
}

export function assertTrustedIpcSender(
  event: {
    sender: unknown;
    senderFrame: unknown;
  },
  owner: {
    webContents: {
      mainFrame: unknown;
    };
  } | null,
  expectedUrl: string,
): void {
  if (!owner || event.sender !== owner.webContents) {
    throw new Error("Unauthorized desktop IPC sender.");
  }
  const frame = event.senderFrame as { url?: string } | null;
  if (
    !frame ||
    frame !== owner.webContents.mainFrame ||
    typeof frame.url !== "string" ||
    !isTrustedRendererUrl(frame.url, expectedUrl)
  ) {
    throw new Error("Unauthorized desktop IPC frame or origin.");
  }
}
