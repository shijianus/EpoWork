import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") {
  console.log("SKIP Windows Job native smoke: Windows is required.");
  process.exit(0);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const directory = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, "apps/desktop/dist/native");
const helper = path.join(directory, "epowork-job.exe");
const testHelper = path.join(directory, "epowork-job-test.exe");
const probe = path.join(directory, "epowork-job-probe.exe");
for (const file of [helper, testHelper, probe])
  assert.ok(fs.existsSync(file), `Build with --test first: ${file}`);
const results = path.join(root, "test-results/windows-job-smoke");
fs.mkdirSync(results, { recursive: true });
const temporary = fs.mkdtempSync(path.join(results, "native-"));
const active = new Set();
let passed = 0;

function launch({
  executable = helper,
  target = process.execPath,
  args = [],
  flags = [],
  verbatim = "0",
  env,
} = {}) {
  const token = randomBytes(16).toString("hex");
  const prefix = `\x1eEPOJOB:${token}:`;
  const child = spawn(
    executable,
    [
      "--owner",
      String(process.pid),
      "--ancestor",
      String(process.ppid),
      "--token",
      token,
      "--verbatim",
      verbatim,
      ...flags,
      "--",
      target,
      ...args,
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: env ?? process.env },
  );
  const state = { child, events: [], stdout: "", stderr: "", closed: false, code: undefined };
  active.add(child);
  const timer = setTimeout(() => child.kill(), 15000);
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    state.stdout += chunk;
  });
  let pending = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    state.stderr += chunk;
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline).replace(/\r$/, "");
      pending = pending.slice(newline + 1);
      if (line.startsWith(prefix)) state.events.push(JSON.parse(line.slice(prefix.length)));
    }
  });
  state.done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      active.delete(child);
      state.closed = true;
      state.code = code;
      resolve(state);
    });
  });
  state.wait = async (predicate) => {
    const deadline = Date.now() + 10000;
    while (!predicate(state)) {
      assert.ok(!state.closed && Date.now() < deadline, `Expected event missing: ${state.stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return state;
  };
  return state;
}
function completed(state, reason, code) {
  assert.equal(state.code >>> 0, code >>> 0, state.stderr);
  const completion = state.events.find((event) => event.event === "complete");
  assert.deepEqual(completion, {
    event: "complete",
    reason,
    exitCode: code >>> 0,
    activeProcesses: 0,
    pids: [],
  });
  assert.equal(state.events.filter((event) => event.event === "error").length, 0, state.stderr);
  const ready = state.events.find((event) => event.event === "ready");
  assert.equal(ready.jobAssigned, true);
  assert.equal(ready.limitFlags, 8192);
}
async function gone(pid) {
  const deadline = Date.now() + 10000;
  do {
    const result = spawnSync(probe, ["--process", String(pid)], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const info = JSON.parse(result.stdout);
    if (!info.exists || !info.alive) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.fail(`Job member still alive: ${pid}`);
}
const spawnTree = String.raw`
  const {spawn}=require('node:child_process');
  const descendant=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
  descendant.unref();
  process.stdout.write(String(descendant.pid)+'\n');
  setInterval(()=>{},1000);
`;
async function tree() {
  const state = launch({ args: ["-e", spawnTree] });
  await state.wait((value) => value.stdout.includes("\n"));
  const descendant = Number(state.stdout.trim());
  assert.ok(descendant > 0, state.stdout);
  state.child.stdin.write("inspect\n");
  await state.wait((value) => value.events.some((event) => event.event === "inspect"));
  const ready = state.events.find((event) => event.event === "ready");
  const inspection = state.events.find((event) => event.event === "inspect");
  assert.ok(inspection.pids.includes(ready.pid), state.stderr);
  assert.ok(inspection.pids.includes(descendant), state.stderr);
  return { state, descendant, pid: ready.pid };
}
async function test(name, action) {
  try {
    await action();
    passed++;
    console.log(`PASS ${name}`);
  } finally {
    const remaining = [...active];
    for (const child of remaining) child.kill();
  }
}

try {
  await test("argv quoting, inherited cwd/env, NUL stdin, stderr framing, exit17", async () => {
    const args = ["", "two words", 'embedded\"quote', "trailing\\", "\\\\", "中文 路径"];
    const code =
      "process.stdout.write(JSON.stringify({args:process.argv.slice(1),cwd:process.cwd(),env:process.env.EPO_JOB_SMOKE,stdin:require('node:fs').readFileSync(0).length}));process.stderr.write('unterminated-tail');process.exit(17)";
    const state = await launch({
      args: ["-e", code, "--", ...args],
      env: { ...process.env, EPO_JOB_SMOKE: "inherited" },
    }).done;
    completed(state, "exited", 17);
    assert.deepEqual(JSON.parse(state.stdout), {
      args,
      cwd: process.cwd(),
      env: "inherited",
      stdin: 0,
    });
    assert.ok(state.stderr.includes("unterminated-tail\n\x1eEPOJOB:"), state.stderr);
  });
  await test("uint32 target exit code", async () => {
    const state = await launch({ args: ["-e", "process.exit(-123)"] }).done;
    completed(state, "exited", 0xffffff85);
  });
  await test("verbatim cmd /d /s /c", async () => {
    const state = await launch({
      target: path.join(process.env.SystemRoot || "C:\\Windows", "System32/cmd.exe"),
      verbatim: "1",
      args: ["/d", "/s", "/c", '"echo verbatim-ok & exit /b 7"'],
    }).done;
    completed(state, "exited", 7);
    assert.equal(state.stdout.trim(), "verbatim-ok");
  });
  for (const [command, exitCode] of [
    ["cancel", 130],
    ["timeout", 124],
    ["cleanup", 130],
  ]) {
    await test(`${command} drains detached descendants after inspect`, async () => {
      const { state, descendant, pid } = await tree();
      state.child.stdin.write(`${command}\r\n`);
      completed(await state.done, command, exitCode);
      await gone(descendant);
      await gone(pid);
    });
  }
  await test("stdin EOF means disconnect and drains job", async () => {
    const { state, descendant, pid } = await tree();
    state.child.stdin.end();
    completed(await state.done, "disconnect", 130);
    await gone(descendant);
    await gone(pid);
  });
  await test("root normal exit still terminates detached descendant", async () => {
    const state = await launch({
      args: ["-e", spawnTree.replace("  setInterval(()=>{},1000);", "  process.exit(23);")],
    }).done;
    completed(state, "exited", 23);
    await gone(Number(state.stdout.trim()));
  });
  await test("helper crash closes the sole job handle", async () => {
    const { state, descendant, pid } = await tree();
    state.child.kill();
    await state.done;
    assert.equal(
      state.events.some((event) => event.event === "complete"),
      false,
    );
    await gone(descendant);
    await gone(pid);
  });
  const sentinel = path.join(temporary, "must-not-execute");
  const sentinelCode = `require('node:fs').writeFileSync(${JSON.stringify(sentinel)},'executed')`;
  await test("real AssignProcessToJobObject failure never resumes target", async () => {
    const state = await launch({
      executable: testHelper,
      flags: ["--fail-assignment"],
      args: ["-e", sentinelCode],
    }).done;
    assert.equal(state.code, 125, state.stderr);
    assert.ok(
      state.events.some(
        (event) =>
          event.event === "error" &&
          event.operation === "AssignProcessToJobObject" &&
          event.win32Error === 5,
      ),
      state.stderr,
    );
    assert.equal(
      state.events.some((event) => event.event === "ready" || event.event === "complete"),
      false,
    );
    assert.equal(fs.existsSync(sentinel), false);
  });
  await test("production refuses assignment-failure switch", async () => {
    const state = await launch({ flags: ["--fail-assignment"], args: ["-e", sentinelCode] }).done;
    assert.equal(state.code, 125, state.stderr);
    assert.ok(
      state.events.some(
        (event) =>
          event.event === "error" && event.operation === "Arguments" && event.win32Error === 87,
      ),
      state.stderr,
    );
    assert.equal(fs.existsSync(sentinel), false);
  });
  await test("real CREATE_BREAKAWAY_FROM_JOB denied before target execution", async () => {
    const state = await launch({
      target: probe,
      args: ["--breakaway", "--", process.execPath, "-e", sentinelCode],
    }).done;
    completed(state, "exited", 0);
    assert.deepEqual(JSON.parse(state.stdout), {
      event: "breakaway",
      inJob: true,
      denied: true,
      win32Error: 5,
      targetResumed: false,
    });
    assert.equal(fs.existsSync(sentinel), false);
  });
  await test("nested helper under an external job", async () => {
    const innerToken = randomBytes(16).toString("hex");
    const code = `
      const {spawn}=require('node:child_process');
      const child=spawn(${JSON.stringify(helper)},['--owner',String(process.pid),'--ancestor',String(process.ppid),'--token',${JSON.stringify(innerToken)},'--verbatim','0','--',process.execPath,'-e','process.stdout.write("nested-ok")'],{stdio:['pipe','inherit','inherit']});
      child.on('error',()=>process.exit(99));
      child.on('exit',code=>process.exit(code===null?98:code));
    `;
    const state = await launch({ args: ["-e", code] }).done;
    completed(state, "exited", 0);
    assert.equal(state.stdout, "nested-ok");
    const prefix = `\x1eEPOJOB:${innerToken}:`;
    const events = state.stderr
      .split(/\r?\n/)
      .filter((line) => line.startsWith(prefix))
      .map((line) => JSON.parse(line.slice(prefix.length)));
    assert.equal(events.find((event) => event.event === "ready").ownerInJob, true);
    assert.equal(events.find((event) => event.event === "ready").ancestorInJob, true);
    assert.equal(events.find((event) => event.event === "complete").activeProcesses, 0);
  });
  console.log(`Windows Job native smoke: ${passed} passed.`);
} finally {
  for (const child of active) child.kill();
  fs.rmSync(temporary, { recursive: true, force: true });
}
