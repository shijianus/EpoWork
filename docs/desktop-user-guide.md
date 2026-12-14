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

**New Project** creates template files at a new path that must not already exist. An existing directory is refused even when it is empty; enter a new child-folder path instead of creating that folder first. **Open Existing Project** registers an existing directory without scaffolding. Neither operation runs a model request. Choose a location outside application, operating-system and credential directories.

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

### What the backup contains

The backup contains only SQLite history, preferences and registrations: saved Chat conversations and messages, Work tasks and events, usage, model preferences and project registrations/metadata. It does not copy project source files, local blobs, Chromium preferences, the credential vault or system-bound provider keys, or separate acceptance authorizations. Back up project source and blobs separately. Provider credentials must be reauthorized in the restored profile before making requests; keys are never exported as plaintext.

**Restoring project registrations does not create independent copies of your projects.** Their saved absolute paths still point to the original source directories. Opening a registered project reads those original files; saving edits, running builds or approving Work file operations affects those source files. A separate application data directory isolates database history and preferences, not project source. If the source has moved or is missing, restore it separately and use **Open Existing Project** to register its current location.

### Save a verified backup in Settings

1. Save open files and finish Chat requests, Work tasks and builds. Open **Settings → Local data maintenance** and note **Current data directory** so you can identify your original profile later.
2. Choose **Back up SQLite data**. In the Save dialog, choose a new `.sqlite` filename in a writable folder with enough free space. Existing backups and manifests are never overwritten.
3. Keep the app open until **Backup verified** appears. The app takes a consistent SQLite snapshot, checks database integrity and foreign keys, and writes an adjacent SHA256 manifest. For example, `EpoCanvas-backup.sqlite` is paired with `EpoCanvas-backup.sqlite.manifest.json`. Settings shows both paths, the checksum, size and scope; **Copy backup details** copies this record.
4. Keep both files together with their matching names when moving or storing them. Backups contain private conversation and task text; store them securely.

You can cancel in the file dialog before work starts. **Backup canceled** means no new backup was created and the current data directory is unchanged. While a request is pending, wait for a verified result or an error; the UI does not show a progress percentage or offer cancellation once file work has begun.

If **Backup failed** appears, finish active requests, tasks and builds, check free disk space and folder permissions, then choose **Retry backup…** with a new filename. Low disk space, write errors or incomplete verification are failures, not completed backups. An interrupted operation may leave temporary or unverified files; a `.sqlite` file alone is not a verified backup.

### Restore to an independent data directory

1. With requests, tasks and builds finished, choose **Restore backup to new directory** in Settings. Select the backup `.sqlite` file with its matching `.manifest.json` beside it.
2. Choose an existing parent folder for recovery. The app proposes a new `EpoCanvas-restored-…` child directory beneath it. Review the backup and new directory in the native confirmation, then choose **Restore to new directory**.
3. Wait for **Backup restored and verified in a new directory**. Restore checks the manifest format, file size, SHA256, database integrity and foreign keys. Damaged backups and existing destination directories are rejected. The original application data stays in place: restore neither overwrites the active database nor switches the running app to the recovered profile.
4. Under **Open restored data**, record **Restored data directory**, **Restored SQLite DB** and the checksum. **Copy restored data details** copies these details, including the full directory path. Save them before closing the app.

Canceling either folder/file selection or the confirmation before work starts creates no restored directory and leaves current data unchanged. If **Restore failed** appears, check free space and folder permissions and keep the backup and matching manifest together. For checksum or database errors, use another verified backup and choose **Retry restore…**. A failed restore may preserve a diagnostic directory; do not open it as verified data. **Open restored data** retains the last successful restore from this Settings session after a later canceled or failed request, so check which result you are copying.

### Open and check the restored profile

1. Find the installed **EpoCanvas AI Workspace** shortcut on the desktop or in Start. From Start, right-click and choose **Open file location** to find the shortcut in Explorer. Open the shortcut's **Properties** and copy the full application `.exe` path from **Target**. Use the installed application EXE, not the Setup installer or the `.lnk` shortcut. Copy only the executable path, without shortcut arguments; surrounding double quotes are accepted. If needed, use **Open File Location** in Properties to locate the EXE in Explorer.
2. Paste that path into **Installed application EXE path** under **Open restored data**. Review the generated command and choose **Copy PowerShell launch command**. The app checks the absolute Windows path format and `.exe` suffix, but you must select the correct installed file. If copying details or the command fails, select the displayed text and press Ctrl+C.
3. Save the copied command somewhere you can access after closing the app. Save open files, finish active Chat requests, Work tasks and builds, then close every EpoCanvas window before launching the restored profile.
4. Open Windows PowerShell as your normal Windows user. Paste the entire copied command and press Enter. Leave PowerShell open until the app closes. The installed app needs no Node.js or pnpm for this procedure.

The generated command uses `try`/`finally` to preserve the previous process value of `EPOCANVAS_USER_DATA`, including when launch fails. `Start-Process -Wait -ErrorAction Stop` waits for the app to exit before restoring that value. It selects the restored application and Chromium data directories for this launch without changing your user or system environment settings. For example, the command has this form; use your actual restored directory and installed EXE path:

```powershell
$epocanvasPreviousData = [Environment]::GetEnvironmentVariable('EPOCANVAS_USER_DATA', 'Process')
try {
  $env:EPOCANVAS_USER_DATA = 'C:\EpoCanvas-recovery\EpoCanvas-restored-data'
  $epocanvasDatabase = [IO.FileInfo]::new([IO.Path]::Combine($env:EPOCANVAS_USER_DATA, 'epocanvas.sqlite'))
  if (-not $epocanvasDatabase.Exists -or $epocanvasDatabase.Length -eq 0) {
    throw 'Restored database missing or empty. Check the restored folder or restore another verified backup.'
  }
  Start-Process -FilePath 'C:\Path\To\EpoCanvas AI Workspace.exe' -Wait -ErrorAction Stop
} finally {
  if ($null -eq $epocanvasPreviousData) {
    Remove-Item Env:EPOCANVAS_USER_DATA -ErrorAction SilentlyContinue
  } else {
    $env:EPOCANVAS_USER_DATA = $epocanvasPreviousData
  }
}
```

If PowerShell reports **Restored database missing or empty**, the command stopped before opening the app. Check that the recorded directory still contains its `epocanvas.sqlite` file. If necessary, restore the verified backup into another new directory and copy the new command. Do not create an empty database or point the recovery command at the original profile.

In the restored app, open **Settings → Appearance & local privacy** and confirm **Local data** matches the recorded restored directory. Inspect older Chat conversations, Work history and project registrations saved at the time of the backup. Interrupted Work tasks are not automatically replayed. Existing project registrations still refer to the original source paths described above; inspecting restored history does not restore source files to their earlier contents.

You can inspect saved history and preferences and open/edit local projects without a provider key or model request. Edits and authorized builds still act on the registered source files; builds may use the network. Reauthorize provider keys in Settings before sending Chat or starting model-driven Work. Backup, restore and launching the restored profile do not make a provider request.

To check persistence, close the restored app, wait for the PowerShell prompt to return, then run the same saved command again. Confirm the restored **Local data** path, history and any saved local changes remain after restart. Using the usual shortcut would reopen your normal profile instead. If startup reports SQLite damage, preserve the original and recovery directories before diagnosing it; do not replace the active database with an unverified copy.

### Return to the original profile

Close every restored app window, let the command finish, then close that PowerShell window and open your usual EpoCanvas shortcut. Confirm Settings shows the original data directory you recorded before backup. The command restores any previous process override instead of discarding it; if you normally use a custom profile, return through its original launcher. Keep both directories. History or preference changes in the restored profile are not automatically merged into the original profile, and neither profile should be overwritten by manually copying the restored database over the active database.

## Privacy, security and feedback

Chat and Work send selected text and tool results to the selected API provider. Provider retention, pricing and account spending settings remain governed by that provider. This application does not promise provider-side confidentiality or zero cost. No background telemetry or model connectivity is established by these offline acceptance tests.

Local history and project data are not encrypted as a whole. OS vault protection applies to saved API keys. SQLite backups and engineering exports can contain sensitive content. Use disk protection and account permissions appropriate for the device. Executor path checks, approval bindings and process containment are not an OS filesystem/network sandbox.

Issue tracker: https://github.com/shijianus/EpoWork/issues. Before filing, remove API keys, credentials, private conversation/source text, usernames and local paths. Include application version, Windows version, observed state, reproducible steps and sanitized error text. Security reporting guidance is in SECURITY.md. Signing, installation support and known release gates are listed in `desktop-known-limitations.md`.
