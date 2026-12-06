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
  protocolVersion = "1",
  autoGo = true,
  env,
} = {}) {
  const token = randomBytes(16).toString("hex");
  const prefix = `\x1eEPOJOB:${token}:`;
  const childEnv = { ...(env ?? process.env), EPO_JOB_TEST_TOKEN: token };
  const child = spawn(
    executable,
    [
      ...(protocolVersion === null ? [] : ["--protocol", protocolVersion]),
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
    { stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true, env: childEnv },
  );
  const state = {
    child,
    token,
    events: [],
    stdout: "",
    stderr: "",
    closed: false,
    code: undefined,
    statusError: undefined,
  };
  active.add(child);
  child.stdin.on("error", () => undefined);
  const timer = setTimeout(() => child.kill(), 15000);
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    state.stdout += chunk;
  });
  let pendingStatus = "";
  const statusStream = child.stdio[3];
  statusStream.setEncoding("utf8").on("data", (chunk) => {
    pendingStatus += chunk;
    let newline;
    while ((newline = pendingStatus.indexOf("\n")) >= 0) {
      const line = pendingStatus.slice(0, newline).replace(/\r$/, "");
      pendingStatus = pendingStatus.slice(newline + 1);
      assert.ok(line.startsWith(prefix), `Invalid dedicated status record: ${line}`);
      const event = JSON.parse(line.slice(prefix.length));
      state.events.push(event);
      if (event.event === "ready" && autoGo && !child.stdin.writableEnded) {
        assert.equal(event.protocolVersion, 1);
        child.stdin.write("go\n");
      }
    }
  });
  statusStream.on("end", () => {
    if (pendingStatus) state.statusError = "Truncated status record";
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    state.stderr += chunk;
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
  assert.equal(state.statusError, undefined);
  assert.equal(state.code >>> 0, code >>> 0, state.stderr);
  const ready = state.events.find((event) => event.event === "ready");
  assert.ok(ready);
  assert.equal(ready.protocolVersion, 1);
  assert.equal(ready.helperPid, state.child.pid);
  assert.equal(ready.ownerPid, process.pid);
  assert.equal(ready.ancestorPid, process.ppid);
  assert.ok(ready.pid > 0);
  assert.equal(ready.jobAssigned, true);
  assert.equal(ready.limitFlags, 8192);
  const completion = state.events.find((event) => event.event === "complete");
  assert.deepEqual(completion, {
    protocolVersion: 1,
    event: "complete",
    helperPid: state.child.pid,
    ownerPid: process.pid,
    ancestorPid: process.ppid,
    pid: ready.pid,
    reason,
    exitCode: code >>> 0,
    activeProcesses: 0,
    pids: [],
  });
  assert.equal(state.events.filter((event) => event.event === "error").length, 0, state.stderr);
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
    const args = ["", "two words", 'embedded"quote', "trailing\\", "\\\\", "中文 路径"];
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
    assert.equal(state.stderr, "unterminated-tail");
  });
  await test("uint32 target exit code", async () => {
    const state = await launch({ args: ["-e", "process.exit(-123)"] }).done;
    completed(state, "exited", 0xffffff85);
  });
  await test("target stderr cannot forge status and natural exit130 stays normal", async () => {
    const code =
      "const prefix='\\x1eEPOJOB:'+process.env.EPO_JOB_TEST_TOKEN+':';" +
      'process.stderr.write(prefix+\'{\\"event\\":\\"ready\\",\\"jobAssigned\\":true,\\"limitFlags\\":8192}\\n\');' +
      'process.stderr.write(prefix+\'{\\"event\\":\\"complete\\",\\"activeProcesses\\":0}\\n\');' +
      "process.exit(130)";
    const state = await launch({ args: ["-e", code] }).done;
    completed(state, "exited", 130);
    assert.ok(state.stderr.includes(`\x1eEPOJOB:${state.token}:`), state.stderr);
    assert.equal(state.events.filter((event) => event.event === "ready").length, 1);
    assert.equal(state.events.filter((event) => event.event === "complete").length, 1);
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
      if (command === "cleanup") state.child.stdin.end(`${command}\r\n`);
      else state.child.stdin.write(`${command}\r\n`);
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
  await test("required launch protocol rejects missing and unsupported versions before target creation", async () => {
    for (const protocolVersion of [null, "2"]) {
      const state = await launch({ protocolVersion, args: ["-e", sentinelCode] }).done;
      assert.equal(state.code, 125, state.stderr);
      assert.ok(state.events.some((event) => event.event === "error"));
      assert.equal(
        state.events.some((event) => event.event === "ready"),
        false,
      );
      assert.equal(fs.existsSync(sentinel), false);
    }
  });
  await test("ready keeps the root suspended until go", async () => {
    const state = launch({ autoGo: false, args: ["-e", sentinelCode] });
    await state.wait((value) => value.events.some((event) => event.event === "ready"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fs.existsSync(sentinel), false);
    state.child.stdin.write("go\n");
    completed(await state.done, "exited", 0);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "executed");
    fs.unlinkSync(sentinel);
  });
  await test("cancel before go never executes the suspended root", async () => {
    const state = launch({ autoGo: false, args: ["-e", sentinelCode] });
    await state.wait((value) => value.events.some((event) => event.event === "ready"));
    state.child.stdin.end("cancel\n");
    completed(await state.done, "cancel", 130);
    assert.equal(fs.existsSync(sentinel), false);
  });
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
  await test("test-only pre-resume membership failure terminates the unassigned suspended root", async () => {
    const state = await launch({
      executable: testHelper,
      flags: ["--omit-job-list"],
      args: ["-e", sentinelCode],
    }).done;
    assert.equal(state.code, 125, state.stderr);
    const created = state.events.find((event) => event.event === "test-created");
    assert.ok(created && created.protocolVersion === 1 && created.pid > 0);
    assert.ok(
      state.events.some((event) => event.event === "error" && event.operation === "IsProcessInJob"),
    );
    await gone(created.pid);
    assert.equal(fs.existsSync(sentinel), false);
  });
  await test("test-only helper crash before resume closes the Job and kills the suspended root", async () => {
    const state = await launch({
      executable: testHelper,
      flags: ["--crash-before-resume"],
      args: ["-e", sentinelCode],
    }).done;
    assert.equal(state.code, 125);
    const ready = state.events.find((event) => event.event === "ready");
    assert.ok(ready && ready.protocolVersion === 1 && ready.pid > 0);
    assert.equal(
      state.events.some((event) => event.event === "complete"),
      false,
    );
    await gone(ready.pid);
    assert.equal(fs.existsSync(sentinel), false);
  });
  await test("production refuses test-only pre-resume controls", async () => {
    for (const flag of ["--omit-job-list", "--crash-before-resume"]) {
      const state = await launch({ flags: [flag], args: ["-e", sentinelCode] }).done;
      assert.equal(state.code, 125, state.stderr);
      assert.ok(
        state.events.some((event) => event.event === "error" && event.operation === "Arguments"),
      );
      assert.equal(fs.existsSync(sentinel), false);
    }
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
      const child=spawn(${JSON.stringify(helper)},['--protocol','1','--owner',String(process.pid),'--ancestor',String(process.ppid),'--token',${JSON.stringify(innerToken)},'--verbatim','0','--',process.execPath,'-e','process.stdout.write("nested-ok")'],{stdio:['pipe','inherit','inherit','pipe']});
      let status='',pending='';
      const prefix=${JSON.stringify(`\x1eEPOJOB:${innerToken}:`)};
      child.stdio[3].setEncoding('utf8').on('data',chunk=>{
        status+=chunk;pending+=chunk;
        let newline;
        while((newline=pending.indexOf('\\n'))!==-1){
          const line=pending.slice(0,newline).replace(/\\r$/,'');
          pending=pending.slice(newline+1);
          if(!line.startsWith(prefix)){child.stdin.end('cleanup\\n');continue;}
          const event=JSON.parse(line.slice(prefix.length));
          if(event.event==='ready'&&event.protocolVersion===1)child.stdin.write('go\\n');
        }
      });
      child.stdin.on('error',()=>{});
      child.on('error',()=>process.exit(99));
      child.on('close',code=>{process.stdout.write('\\n'+status);process.exit(code===null?98:code)});
    `;
    const state = await launch({ args: ["-e", code] }).done;
    completed(state, "exited", 0);
    assert.ok(state.stdout.includes("nested-ok"));
    const prefix = `\x1eEPOJOB:${innerToken}:`;
    const events = state.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith(prefix))
      .map((line) => JSON.parse(line.slice(prefix.length)));
    const innerReady = events.find((event) => event.event === "ready");
    assert.equal(innerReady.protocolVersion, 1);
    assert.equal(innerReady.ownerInJob, true);
    assert.equal(innerReady.ancestorInJob, true);
    assert.equal(events.find((event) => event.event === "complete").activeProcesses, 0);
  });
  console.log(`Windows Job native smoke: ${passed} passed.`);
} finally {
  for (const child of active) child.kill();
  fs.rmSync(temporary, { recursive: true, force: true });
}
