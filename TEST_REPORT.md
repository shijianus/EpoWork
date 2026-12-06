# Test & Verification Report

Last updated: 2026-12-06 (Asia/Taipei)

## CLOSE-R0 integration stabilization (2026-12-06; WIP)

- At entry after fetching origin, local HEAD and `origin/desktop/stage1-readiness` both equal `dc1ebe293b3171f3cc5de6850f319359f1d9dd7e`; parent `18a4e6c3cdc36d6a52574d2201fd8188ba0f0dc1`. Local and remote main both remain `02b3ea925e00d1afd24d10093dbbd0a8f94ec5e1`. `dc1ebe2` is an unverified WIP recovery checkpoint (35 files, 4,078 additions / 299 deletions).
- Entry working tree: 20 modified tracked files, one untracked protocol test, no staged changes. Initial `git diff --check` exited 0. No user content was reset or discarded.
- Previous recovery `../EpoWork-recovery-20261206-030923`: all 18 SHA256 entries verified, including 11 untracked files; recorded base is `18a4e6c`. New entry-state snapshot `../EpoWork-recovery-close-r0-20261206-081914`: all 30 entries verified, including metadata, binary patches and byte copies of all 21 dirty files. SHA256 of its `SHA256SUMS.txt`: `c76053fbcae8abd468368ae23c35aa276da499a48cb225888a5c4759b839cfa7`.
- Current checks and integration findings are recorded below after execution. Full native Job product acceptance, current Electron E2E, NSIS build/installation, and real Provider calls have not been completed by R0. No remote CI passing record corresponds to these changes; no push or workflow dispatch was performed.
- Historical **205 PASS / 18 E2E** below belong to the previous source checkpoint and are not inherited by this WIP source. DPR-04/05/07/08 remain `IN_PROGRESS`.

| R0 command / observation                                                                                                                                                                                                        | Exit   | Observed output                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `git fetch origin`                                                                                                                                                                                                              | 0      | Branch refs fetched; baseline SHAs match                                                                                        |
| `git status --short`; `git branch --show-current`; `git rev-parse HEAD`; `git rev-parse origin/desktop/stage1-readiness`; `git rev-parse origin/main`; `git log -6 --oneline --decorate`; `git diff --check`; `git diff --stat` | 0 each | Correct branch and exact SHAs; 20 tracked dirty files + 1 untracked; no staged diff; no whitespace errors                       |
| `git read-tree <recorded-head>` then `git apply --cached --check --binary --whitespace=nowarn <recovery>/tracked-vs-head.patch` with independent temporary `GIT_INDEX_FILE`                                                     | 0      | Both old/new recovery patches apply to their recorded bases (`18a4e6c` / `dc1ebe2`); actual repository index/worktree untouched |
| `pnpm install --frozen-lockfile`                                                                                                                                                                                                | 0      | 14 workspace projects; lockfile up to date; already up to date; pnpm 10.34.5                                                    |
| `pnpm typecheck` (attempt 1)                                                                                                                                                                                                    | 0      | All 13 package/app checks passed                                                                                                |
| `pnpm lint` (attempt 1)                                                                                                                                                                                                         | 1      | 57 errors: missing Node globals in native/fixture mjs, unnecessary quote escapes, unused supervisor binding                     |
| `pnpm format:check` (attempt 1)                                                                                                                                                                                                 | 1      | 14 files need formatting; original list retained                                                                                |
| `node --test scripts/desktop-acceptance.test.mjs`                                                                                                                                                                               | 0      | 4 passed; actual read-only Windows inventory excludes self; three legacy provenance rejection paths pass; no NSIS executed      |
| Windows PowerShell `Parser.ParseFile` on `scripts/desktop-acceptance.ps1`                                                                                                                                                       | 0      | `desktop-acceptance.ps1 syntax PASS; installer not executed`                                                                    |

Additional observed R0 checks:

- `node scripts/build-windows-job.mjs --test` exited 0: MSVC compiled production `epowork-job.exe`, test helper and native probe. This is native compilation, not NSIS packaging.
- `pnpm exec vitest run packages/agent-core/src/agent-core.test.ts packages/desktop-storage/src/run-recovery.test.ts` exited 0: 2 files, **39 passed** (Agent 28, Run/SQLite recovery 11). Node emitted its SQLite experimental warning; no test failed.
- `pnpm exec vitest run tests/integration/desktop-executor-ipc.test.ts` (attempt 1) exited 1: **18 passed / 1 failed**. The new real Projects timeout assertion expected `/timed out|timeout/i` but received `Aborted after Windows Job cleanup`. The original timeout assertion is preserved; the host's timeout-origin classification requires repair and rerun. Queue cancellation/skip, revision/exactly-once, real Work approvals/cancellation and crash handling passed in this attempt.

- `node packages/local-executor/native/smoke-windows-job.mjs` exited 0: **20 passed**, including mandatory protocol versions, suspended-before-go, pre-go cancellation, detached cleanup, helper death, assignment failure, breakaway rejection and nested Jobs. This is isolated helper evidence, not complete native product acceptance.
- `pnpm exec vitest run packages/local-executor/src/windows-job.protocol.test.ts packages/local-executor/src/local-executor.test.ts tests/integration/desktop-executor-ipc.test.ts` exited 0 after the timeout-origin repair: **42 passed** (protocol 10, local executor 13, actual product-entry IPC 19). Together with Agent/storage this is **81 passing targeted Vitest cases**, not a full `pnpm test` run.
- `pnpm typecheck` (attempt 2) exited 0 after production integration edits. `pnpm lint` (attempt 2) exited 1 on two `no-unsafe-finally` throws in lifecycle test cleanup; recorded cleanup errors outside finally and attempt 3 exited 0. `pnpm format:check` (attempt 2) exited 1 on containment test formatting; normalized that file and attempt 3 exited 0 (`All matched files use Prettier code style!`). All original failures are retained.
- `pnpm exec playwright test --list tests/e2e/projects.spec.ts tests/e2e/offline.spec.ts tests/e2e/windows-lifecycle.spec.ts` exited 0: **20 tests discovered in 3 files**. Listing does not execute Electron scenarios. Full containment integration, full default tests, source Electron execution, NSIS build/install and real Provider acceptance remain unexecuted in R0.

Final recovery directory: `../EpoWork-recovery-close-r0-final-20261206-085733`. The local breakpoint SHA, repository bundle, final ref/status record, raw check logs and their SHA256 manifest are sealed there during handoff. No old release output is deleted or rebound to this source. The breakpoint is `wip: stabilize CLOSE-R0 integration recovery`; it is local WIP, not product verification or a remote CI result.

Raw first-attempt output is retained without replacement in `test-results/close-r0-20261206-081914/`: `install-attempt-1.log`, `typecheck-attempt-1.log`, `lint-attempt-1.log`, `format-attempt-1.log`, `provenance-attempt-1.log`, and `powershell-parse-attempt-1.log`. Commands use `set -o pipefail` and `tee`; recorded exit codes are command outcomes, not only `tee` outcomes. Subsequent attempts use distinct filenames.

Checkpoint integration review covered all 35 files in `git diff 18a4e6c dc1ebe2 --name-only`: six architecture/security/ledger documents; desktop main/build configuration and both package manifests; five Agent contracts/dispatch/schema/loop/test files; Run repository/recovery; three native sources/smoke; executor/supervisor/helper adapter and local tests; five native-build/provenance/PowerShell scripts; Projects and Windows lifecycle E2E; two Windows process fixtures; real-entry IPC and containment integration. The additional current dirty files were also included. Review traced runtime protocols, all production batch callers, raw revision identity, cancellation/terminal state, helper packaging paths and shutdown; a TypeScript pass alone was not treated as runtime evidence.

Local breakpoint file set (35 files, including all 21 dirty entry-state files):

```text
.github/workflows/ci.yml
CHECKLIST.log
IMPLEMENTATION_LOG.md
TEST_REPORT.md
apps/desktop/electron/main.ts
apps/desktop/electron/preload.ts
apps/desktop/src/views/ProjectsView.tsx
docs/desktop-product-acceptance.md
eslint.config.mjs
packages/agent-core/src/agent-core.test.ts
packages/agent-core/src/native-loop.ts
packages/agent-core/src/tool-dispatch.ts
packages/agent-core/src/tool-schemas.ts
packages/agent-core/src/types.ts
packages/desktop-storage/src/desktop-repos.ts
packages/desktop-storage/src/run-recovery.test.ts
packages/local-executor/native/smoke-windows-job.mjs
packages/local-executor/native/windows-job-probe.cpp
packages/local-executor/native/windows-job.cpp
packages/local-executor/src/executor.ts
packages/local-executor/src/local-executor.test.ts
packages/local-executor/src/process-host.ts
packages/local-executor/src/process-utils.ts
packages/local-executor/src/windows-job.ts
packages/local-executor/src/windows-job.protocol.test.ts
scripts/desktop-acceptance.mjs
scripts/desktop-acceptance.ps1
scripts/desktop-acceptance.test.mjs
tests/e2e/offline.spec.ts
tests/e2e/projects.spec.ts
tests/e2e/windows-lifecycle.spec.ts
tests/fixtures/windows-job/host.mjs
tests/fixtures/windows-job/worker.mjs
tests/integration/desktop-executor-ipc.test.ts
tests/integration/windows-job-containment.test.ts
```

## Earlier CLOSE-R0 recovery checkpoint (WIP; no new tests claimed)

- Initial HEAD: `18a4e6c3cdc36d6a52574d2201fd8188ba0f0dc1`; branch: `desktop/stage1-readiness`; staged changes: none.
- `git diff --check` exited 0. Initial tracked changes: 21 files, 1,423 insertions and 298 deletions; 11 untracked source/test files. Recovery snapshot at `../EpoWork-recovery-20261206-030923` includes tracked patches, status/ref metadata, untracked files, and a SHA256 manifest; every listed hash verified successfully.
- Existing ignored release output (`apps/desktop/release/win-unpacked`) and generated test evidence were observed but not included in the backup. Process inventory showed no EpoWork build/Electron/NSIS/MSVC process; unrelated Node host services were not stopped.
- DPR-04/05/07/08 definitions were read; all remain `IN_PROGRESS`. Historical verification tables above are not evidence for this resumed source state.

## Historical Desktop Stage 1 source acceptance (2026-12-06; before recovery edits)

Overall **IN_PROGRESS; RC release BLOCKED**. This table records the earlier source state, including 205 PASS / 18 E2E, and is not evidence for `dc1ebe2` plus current recovery changes. No live model requests were made. Installed-product acceptance is separate from these source results.

| Command/check after implementation                                                                               | Exit | Observed result                                                                             |
| ---------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------- |
| `pnpm test`                                                                                                      | 0    | **205 passed / 3 live skipped**, 19 files passed / 1 live-gated file skipped                |
| `pnpm test:e2e`                                                                                                  | 0    | **18 passed**, 1 worker, retries 0, Chromium sandbox enabled; real Windows Electron windows |
| `pnpm typecheck`                                                                                                 | 0    | All workspace packages/apps passed                                                          |
| `pnpm lint`                                                                                                      | 0    | Source and scripts passed; generated Playwright bundles excluded as generated artifacts     |
| `pnpm format:check`                                                                                              | 0    | All matched files passed at this checkpoint                                                 |
| `pnpm build`, `pnpm build:desktop`                                                                               | 0    | Web and Desktop built; existing large renderer chunk warning remains                        |
| `pnpm db:migrate:local`                                                                                          | 0    | Local D1 migrations up to date; no remote operation                                         |
| `pnpm exec vitest run packages/desktop-storage tests/integration/desktop-data-backup.test.ts`                    | 0    | 17 passed: vault7, storage3, run/DB recovery6, actual SQLite backup/restore1                |
| Provider protocol/regression suite, all live flags 0                                                             | 0    | 111 passed / 3 live skipped; protocol101 = 93 HTTP + 8 authorization/budget checks          |
| `pnpm exec vitest run tests/integration/desktop-executor-ipc.test.ts packages/agent-core/src/agent-core.test.ts` | 0    | 42 passed; IPC bundles the real Electron executor entry                                     |
| `git diff --check`                                                                                               | 0    | No whitespace errors; CHECKLIST.log CRLF-to-LF warning observed                             |
| Windows PowerShell UTF-8/BOM parser                                                                              | 0    | Acceptance script parses; no installation performed                                         |

Actual scenarios cover system credential persistence/rotation/delete/restart, corrupt vault preservation, true streaming/edit/regenerate/stop, write approval/rejection, exactly-once builds, revision conflicts, path/junction rejection, active process-tree cancellation, executor crash and interrupted history. Local model responses are deterministic fixtures; filesystem, IPC, SQLite, Git/shell and process operations are real.

A real Windows detached-descendant probe demonstrated a remaining limitation: after the parent exits, a detached descendant can survive cleanup. The probe was independently terminated and confirmed gone. Strong containment remains BLOCKED; taskkill and the child process are not OS sandboxes.

Intermediate failures are preserved: initial E2E overlapped build cleanup; expanded suites caught duplicate executor registration, Windows Git null-device config, outdated create fixtures, missing provider tool imports and React lint defects. Subsequent 17/18 runs caught missing failure reporting and a fixture rejecting the intentionally unadvertised hostile tool before transport. The fixture now explicitly permits that malicious output only in its negative case; the product records tool.failed/failed rather than an empty successful task. Final 18/18 passed. No assertions were deleted and retries remain zero. The Node starter now checks real syntax and a regression proves malformed source fails build; an actual assertion test is included.

Reports/screenshots: `test-results/desktop/results.json`, `test-results/desktop/html/`, `test-results/desktop/artifacts/` (generated, not committed). Exact-source package/hash and packaged-artifact results are recorded separately when observed. Historical tables below are not current RC evidence.

## Desktop Stage 1 baseline and in-progress checks

Initial source: `02b3ea925e00d1afd24d10093dbbd0a8f94ec5e1`; branch `desktop/stage1-readiness`; Windows x64 / Node v24.14.0 / pnpm 10.34.5. These are baseline results only; final edited code must be rechecked.

| Command                                                                                                          | Exit   | Observed result                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `git status --short`, `git branch --show-current`, `git rev-parse HEAD`, `git log -8 --oneline`, `git remote -v` | 0 each | Initially clean main at reference SHA; origin points to shijianus/EpoWork                                                        |
| `git ls-remote --heads origin main`                                                                              | 0      | Remote SHA matches initial local HEAD                                                                                            |
| `node --version`, `pnpm --version`                                                                               | 0 each | v24.14.0; 10.34.5                                                                                                                |
| `gh run list --repo shijianus/EpoWork --limit 5 --json databaseId,headSha,name,status,conclusion,url,createdAt`  | 127    | gh is not installed; no permissions changed                                                                                      |
| Public GET `https://api.github.com/repos/shijianus/EpoWork/actions/runs?per_page=3`                              | 0      | Latest 47533591403 completed/success at initial SHA                                                                              |
| `pnpm install --frozen-lockfile`                                                                                 | 0      | 14 workspace projects, lockfile unchanged, already up to date                                                                    |
| `pnpm typecheck`                                                                                                 | 0      | Baseline strict checks passed                                                                                                    |
| `pnpm lint`                                                                                                      | 0      | Baseline passed                                                                                                                  |
| `pnpm format:check`                                                                                              | 0      | Baseline passed                                                                                                                  |
| `pnpm test`                                                                                                      | 0      | 14 files passed, 1 live-gated file skipped; 34 tests passed / 3 skipped                                                          |
| `pnpm build`                                                                                                     | 0      | Web and Desktop built; existing large bundle warnings                                                                            |
| `pnpm build:desktop`                                                                                             | 0      | Renderer and Electron main/preload/executor bundles built                                                                        |
| `pnpm test:e2e`                                                                                                  | 1      | 1 failed at preload bridge assertion. It overlapped build cleanup; fixed-artifact serial recheck required, no assertions removed |
| `pnpm db:migrate:local`                                                                                          | 0      | Local migrations passed; no remote operation                                                                                     |
| `pnpm --filter @ai-workspace/desktop typecheck` during integration                                               | 2      | App props temporarily out of sync while UI implementation in progress; not a final result                                        |

Live OpenAI, Anthropic and Gemini requests were not executed. Windows installer build, installed-product acceptance and final source regression remain pending. Historical tables below record earlier sessions and do not establish Stage 1 release readiness.

## Repository Delivery Verification (2026-12-05, Asia/Taipei)

The prior [GitHub Actions run](https://github.com/shijianus/EpoWork/actions/runs/47493928353) stopped at pnpm setup with `Multiple versions of pnpm specified`. The workflow now defers to the root package manager pin. See the [CI workflow runs](https://github.com/shijianus/EpoWork/actions/workflows/ci.yml) for the corresponding Ubuntu and Windows results.

[The first rerun](https://github.com/shijianus/EpoWork/actions/runs/47529260228) passed pnpm setup but stopped during installation with `Expected "2026-11-17" but got "workerd 2026-11-16"`. The updated Cloudflare packages resolve to a shared December 1 runtime. A frozen lockfile install passed on Windows after the change.

[GitHub Actions run 47531851515](https://github.com/shijianus/EpoWork/actions/runs/47531851515) passed on commit `7afcbe8`. Ubuntu completed the frozen install, typecheck, lint, format check, default tests and build. On `windows-latest`, `pnpm test`, `pnpm package:win` and `pnpm test:e2e` all passed. The [NSIS installer artifact](https://github.com/shijianus/EpoWork/actions/runs/47531851515/artifacts/15938146638) was uploaded. Local Electron end-to-end testing timed out during the binary download. The Windows runner completed the same check.

| Check                                                | Result on Windows                                                           |
| ---------------------------------------------------- | --------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                     | Passed with pnpm 10.34.5                                                    |
| `pnpm typecheck`, `pnpm lint`, `pnpm format:check`   | Passed                                                                      |
| `pnpm test`                                          | 14 files passed, 1 skipped. 34 tests passed, 3 live-provider tests skipped. |
| `pnpm build`                                         | Built the web and desktop apps. Vite reported large bundle warnings.        |
| `pnpm db:migrate:local`                              | Applied all three local migrations successfully.                            |
| GitHub repository API `GET /repos/shijianus/EpoWork` | Verified the live description and seven topics.                             |

Historical results recorded on 2026-11-17.

## Full Monorepo & Desktop Verification Results

| Check                                  | Command                                               | Result                                   | Details                                                                                                                                                                                                                                                                                                                                                |
| :------------------------------------- | :---------------------------------------------------- | :--------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typecheck                              | `pnpm typecheck`                                      | PASS                                     | All 13 workspace projects (`shared`, `contracts`, `database`, `auth`, `ui`, `model-registry`, `providers`, `chat-core`, `agent-core`, `local-executor`, `desktop-storage`, `web`, `desktop`)                                                                                                                                                           |
| Lint                                   | `pnpm lint`                                           | PASS                                     | ESLint 9 zero errors, zero warnings                                                                                                                                                                                                                                                                                                                    |
| Format                                 | `pnpm format:check`                                   | PASS                                     | All matched files conform to Prettier                                                                                                                                                                                                                                                                                                                  |
| Vitest Unit & Integration              | `pnpm test`                                           | PASS (14/15 files, 1 live-gated skipped) | 34 tests passed (`security` 4, `contracts` 4, `auth` 4, `model-registry` 3, `database` 2, `providers` 2, `chat-core` 1, `agent-core` 2, `local-executor` 2, `desktop-storage` 3, `worker` 2, `p1-auth-settings-storage` 3, `p2-chat` 1, `desktop-executor-ipc` 1); 3 live API tests in `providers-live.test.ts` skipped (`RUN_LIVE_PROVIDER_TESTS!=1`) |
| Production Build                       | `pnpm build`                                          | PASS                                     | `apps/web` (`dist/ai_workspace_platform` + `dist/client`) + `apps/desktop` (`dist/renderer` + `dist/electron/{main,preload,executor-host}.cjs`)                                                                                                                                                                                                        |
| Electron Desktop E2E                   | `xvfb-run -a pnpm test:e2e`                           | PASS                                     | `tests/e2e/desktop.spec.ts` passed (2.3s): Renderer sandbox (`window.process`/`require` undefined), encrypted `vault.json` (no plaintext), Chat ready state, local project create/edit/save/`npm run build` (`Exit 0`, `Build check OK`)                                                                                                               |
| Windows Portable EXE + ZIP             | `pnpm --filter @ai-workspace/desktop package:win:zip` | PASS                                     | Produces `apps/desktop/release/win-unpacked/EpoCanvas AI Workspace.exe` + `EpoCanvas AI Workspace-0.1.0-win.zip`                                                                                                                                                                                                                                       |
| Windows NSIS Installer (`package:win`) | `pnpm --filter @ai-workspace/desktop package:win`     | BLOCKED / FAIL ON LINUX                  | `spawn wine ENOENT` on Linux host; requires Windows host or GitHub Actions `windows-latest` runner                                                                                                                                                                                                                                                     |
| Windows Host Install & Live LLM E2E    | `DESK-11`, `DESK-12`, `P2-02`..`04`                   | BLOCKED                                  | No Windows OS host and no `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`                                                                                                                                                                                                                                                                    |

## Repository Documentation & Discoverability (2026-12-05, Asia/Taipei)

| Check                    | Command                                                                                                                                                                                                                                                                                                                                   | Result      | Details                                                                                                                                                                                                                               |
| :----------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Documentation formatting | `pnpm dlx prettier@3.6.2 --check README.md CONTRIBUTING.md SECURITY.md PROJECT_SPEC.md ARCHITECTURE.md package.json .github/repository-about.md .github/pull_request_template.md .github/ISSUE_TEMPLATE/bug_report.yml .github/ISSUE_TEMPLATE/feature_request.yml .github/ISSUE_TEMPLATE/config.yml IMPLEMENTATION_LOG.md TEST_REPORT.md` | PASS        | All modified Markdown, YAML, and JSON files formatted with Prettier.                                                                                                                                                                  |
| Root package metadata    | `node -e "JSON.parse(require('node:fs').readFileSync('package.json','utf8')); console.log('package.json: valid JSON')"`                                                                                                                                                                                                                   | PASS        | package.json parses as valid JSON.                                                                                                                                                                                                    |
| README document links    | PowerShell existence check over the README linked documents                                                                                                                                                                                                                                                                               | PASS        | All local documentation link targets exist.                                                                                                                                                                                           |
| Full application checks  | `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`                                                                                                                                                                                                                                                                                  | NOT RUN     | Documentation-only change; dependencies are not installed in this checkout.                                                                                                                                                           |
| GitHub About panel       | Repository About settings                                                                                                                                                                                                                                                                                                                 | NOT UPDATED | Public GitHub About currently has no description, website, or topics. A copy-ready description and topics reference is in `.github/repository-about.md`; this session was not authenticated and could not update repository settings. |
