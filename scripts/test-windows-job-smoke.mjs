import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

if (process.platform !== "win32") {
  console.log(
    `Windows Job native smoke: NOT_RUN / SKIPPED on ${process.platform}; real WinAPI verification requires Windows.`,
  );
} else {
  for (const [script, args] of [
    ["scripts/build-windows-job.mjs", ["--test"]],
    ["packages/local-executor/native/smoke-windows-job.mjs", []],
  ]) {
    const result = spawnSync(process.execPath, [path.join(root, script), ...args], {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
    });
    if (result.error) console.error(result.error);
    console.log(`${script}: COMMAND_EXIT=${result.status ?? result.signal ?? "SPAWN_ERROR"}`);
    if (result.error || result.signal || result.status !== 0) {
      process.exitCode = result.status && result.status > 0 ? result.status : 1;
      break;
    }
  }
}
