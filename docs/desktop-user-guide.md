# EpoCanvas AI Workspace — Windows Stage 1 user guide

EpoCanvas AI Workspace is the application display name. EpoWork is the source repository name. The current application version remains 0.1.0; the Stage 1 product is an alpha candidate for approved internal evaluation. RC approval, signing and public release are separate decisions.

## First use

The welcome guide explains local data, provider transfers and permissions. Choose **Start with local Projects** to create or open a project without an API key. Reopen the guide from the sidebar at any time.

In **Settings**, choose OpenAI, Anthropic or Google Gemini and an exact supported model. Paste a key into its password field. Session-only storage lasts until the application exits; persistent storage uses the operating system credential protection available on this device. Saved keys are not returned to the UI. A saved key does not establish connectivity or provider account entitlement.

**Review one connection test** opens a native confirmation naming the provider, model, one-request scope, output-token limit and timeout. It sends only a short test prompt after confirmation. Provider charges, including reasoning, may apply; the output limit is not a dollar spending cap. Opening the application, saving a key and changing preferences do not run this test. Bounded product-acceptance authorization is a separate advanced workflow and does not authorize unrelated tests.

## Chat

Use **New Chat**, select a model and enter text. Sending shares a recent conversation window with the selected provider and may incur API charges. Saved history is local. The desktop currently displays the most recent 100 saved messages; requests use a bounded recent context, not an unlimited archive. The model context limit is not a guarantee that every historical message is included.

Markdown, code blocks and copy controls display received text. Copy errors have a manual-copy fallback. **Stop** requests cancellation and waits for the saved response state; partial text can remain. A stopped request can still be charged. Unknown usage does not mean zero cost.

Editing a user message removes later messages and regenerates a reply after request preflight. Regeneration replaces the latest response and can incur charges. Switching models explains which provider will receive the next request and preserves the recorded model on previous responses. Use **Reload conversation history** after a history refresh error before retrying. A failed/incomplete response remains visibly failed.

Image input, attachments, web search and image generation are unavailable in this Desktop Stage 1 release. Text mentioning a website is not evidence that the model accessed it.

**Continue in Work** carries saved Chat context into a project task. Review this context and remove it if it should not be sent. Work results can be returned to Chat without making another model request.

## Local Projects

**New Project** creates template files in a new or empty directory. **Open Existing Project** registers an existing directory without scaffolding. Neither operation runs a model request. Choose a location outside application, operating-system and credential directories.

The file tree groups folders and supports path filtering. Protected files, linked paths, dependency/build directories and over-budget entries are omitted. Listing is limited to 1,500 files. Open several file tabs and use CodeMirror's search, line numbers and go-to-line controls. JavaScript, TypeScript and JSX have syntax highlighting; other file types use plain text. This is a basic editor, not a full IDE or language server.

An asterisk marks an unsaved tab. Save with **Save** or Ctrl+S. Switching projects, reloading modified files or closing dirty tabs asks before discarding the buffer. External changes cause a revision conflict instead of a silent overwrite. Compare the disk version, merge manually and accept a new baseline only after reviewing it.

Git status/diff uses actual local Git output. An untracked file's content is not included by ordinary `git diff`. If Git is missing, the UI reports the failure; install/configure the project toolchain outside this application.

**Run Build** displays the target directory and command and requires native authorization. Scripts run with your Windows account permissions and may modify files or use the network. Review project code and dependencies before authorization. The Electron runtime does not provide a general project Node/npm/Git toolchain; install those tools as required by the project. Exit codes and stdout/stderr are real. The current output is bounded and can appear when the command exits. Save buffers before building.

## Work

Choose the project, model and task. Controlled mode enables bounded file tools and approval for each write; project scripts are blocked. Trusted project mode additionally permits commands with separate approval. It is not an operating-system sandbox: authorized scripts have your account permissions.

Review each exact project, tool and parameter set. A proposed write includes its path, content and read revision. Approval allows one bound operation; rejection refuses it. Cancel separately to stop remaining work.

The persisted task state controls the result: RUNNING, CANCELLING, CANCELLED, FAILED, INTERRUPTED or COMPLETED. A model's claim of completion does not override this state. Cancellation waits for executor cleanup; uncertainty is reported as interruption/failure. Previously committed file changes are not rolled back automatically.

After restart, interrupted tasks remain in history and are not automatically replayed. Review events, files, approvals and actual command output before starting a new task. **Open project in Projects** opens the associated project while preserving dirty-buffer guards. **Send results to Chat** records the actual terminal state and result events.

**Export task evidence** saves JSON after the task and cleanup settle. It includes project/task identity, changed-file revision hashes at export time, file events, approvals, actual command results, terminal state and limitations. This is not a full source archive, signed certificate or independent test result. Private task text, project paths and tool output may be included; review before sharing. Keep project source/Git history separately.

## Back up and restore application data

In Settings, finish tasks, builds and Chat requests, then choose **Back up SQLite data**. Pick a new filename. A consistent SQLite snapshot is checked for integrity and foreign keys and gets an adjacent SHA256 manifest. Keep both files together. Backups contain private history and should be stored securely.

Scope: conversations, usage, model preferences, project registrations, task history and database records. Project source files, local blobs, Chromium preferences, OS-bound provider credentials and non-database acceptance authorizations are excluded. Back up project source separately. Credentials are never converted to cross-device plaintext.

**Restore backup to new directory** validates the backup and manifest, asks for confirmation, then creates an independent directory beneath the chosen parent. Damaged backups and existing destinations are rejected. Original data remains in place and the running app does not switch to the restored directory. Provider keys require reauthorization when restored data is opened.

For controlled recovery, close the app and launch its EXE with the absolute restored data directory in `EPOCANVAS_USER_DATA`. This overrides both application and Chromium data for that launch. For example, in PowerShell:

```powershell
$env:EPOCANVAS_USER_DATA = 'C:\EpoCanvas-recovery\EpoCanvas-restored-data'
& 'C:\Path\To\EpoCanvas AI Workspace.exe'
```

Remove the environment override before returning to the original profile. If startup reports SQLite damage, preserve the original data directory before diagnosing it. Do not replace the database with an unverified copy. An interrupted backup may leave temporary/unverified files; restore accepts only a matching, valid snapshot and manifest. Low disk space or a write failure is an error, never a completed backup.

## Privacy, security and feedback

Chat and Work send selected text and tool results to the selected API provider. Provider retention, pricing and account spending settings remain governed by that provider. This application does not promise provider-side confidentiality or zero cost. No background telemetry or model connectivity is established by these offline acceptance tests.

Local history and project data are not encrypted as a whole. OS vault protection applies to saved API keys. SQLite backups and engineering exports can contain sensitive content. Use disk protection and account permissions appropriate for the device. Executor path checks, approval bindings and process containment are not an OS filesystem/network sandbox.

Issue tracker: https://github.com/shijianus/EpoWork/issues. Before filing, remove API keys, credentials, private conversation/source text, usernames and local paths. Include application version, Windows version, observed state, reproducible steps and sanitized error text. Security reporting guidance is in SECURITY.md. Signing, installation support and known release gates are listed in `desktop-known-limitations.md`.
