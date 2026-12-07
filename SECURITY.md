# Security Architecture & Policy (SECURITY.md)

## 1. Credential & Secret Management

- **Zero Client Secrets**: Model API keys, Cloudflare tokens, and session signing keys never ship to the browser bundle or API responses.
- **Encrypted BYOK Storage**: User-provided provider API keys are encrypted server-side using WebCrypto AES-256-GCM with a server-managed `ENCRYPTION_MASTER_KEY` (per-record random 96-bit IV + AAD bound to `userId` and `providerId`). Database stores ciphertext only; UI displays masked hints (e.g. `sk-...a1b2`).
- **Session Token Hashing**: Raw session tokens live only in `HttpOnly; Secure; SameSite=Lax` cookies; D1 `sessions` stores only the SHA-256 digest.
- **Sandbox Egress Isolation**: API keys are never written to Sandbox disk or long-lived container env files; Worker/Egress injects credentials only on approved outbound requests.

## 2. Authentication, Authorization & Tenant Isolation

- **Password Hashing (Free-First 10ms CPU Safe)**: Self-describing format `v2:pbkdf2_sha256:<iterations>:<peppered>:<hash>`. On Workers Free (`WORKERS_PLAN=free`), passwords are HMAC-SHA256 pre-peppered with a server-side `PASSWORD_PEPPER` secret (never stored in D1) and hashed with PBKDF2-SHA256 at `10,000` iterations + 16-byte random salt (`~2.8 ms` CPU, safe under the 10 ms Workers Free limit). Legacy `100,000`-iteration hashes remain verifiable. Unknown-email logins execute a dummy PBKDF2 check to prevent timing-based account enumeration.
- **Persistent Rate Limiting**: Auth endpoints enforce both bounded in-memory L1 limiting and D1-backed persistent rate limiting (`rate_limits` table) so limits survive isolate evictions and cannot leak isolate memory.
- **CSRF & CORS Protection**: State-changing authenticated endpoints require `X-CSRF-Token` matching the session's `csrf_token` alongside `SameSite=Lax`. Unauthenticated auth routes (`/api/auth/login`, `/api/auth/register`) validate `Origin` when present. `http://localhost:*` CORS origins are strictly disabled when `APP_ENV=production`.
- **Session Write Throttling**: `last_seen_at` updates are throttled to once per 5 minutes to protect D1 Free write quotas (`100k/day`).
- **Master Key Fail-Closed Policy**: `ENCRYPTION_MASTER_KEY` never silently falls back to an all-zero dev key outside explicit local/test environments (`APP_ENV === "test"` or explicit `ALLOW_INSECURE_DEV_KEY=1` on localhost).
- **Strict Resource Ownership**: Every D1 query, R2 key (`users/{userId}/...`), Durable Object routing check, and Preview token validates `resource.userId === auth.userId` (or explicit organization membership). Cross-tenant IDs return `403`/`404` consistently.

## 3. Sandbox & Execution Security

- **Path Traversal Prevention**: All file operations canonicalize relative paths and reject `..`, null bytes, and escapes outside `/workspace`.
- **Execution Policy & Approvals**:
  - `read`: auto-allowed in bound workspace.
  - Desktop Work `write`: requires a one-time approval bound to the run, project, tool call and exact validated arguments. Unknown tools and protected project paths are denied. A prompt or tool result cannot switch execution mode.
  - Desktop Work defaults to controlled file tools without Shell. Trusted-project execution requires a native user confirmation, and each agent command still requires approval. Projects commands are user-initiated and require native confirmation for the exact command.
  - Cloud Work permission and external-write capabilities remain future P3–P10 work. They are not enabled by desktop approvals.
- **No Host/Docker Socket Exposure**: Neither Cloudflare Sandbox nor optional P10 VPS containers may mount Docker sockets or host credentials.

## 4. Network, SSRF & Upload Protections

- **SSRF Guard**: Outbound URLs (Git import, MCP server registration, web fetch, preview proxy) parse IP/hostname and block `localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`, and non-`http(s):` schemes.
- **Preview Isolation**: Live previews use isolated origins/subdomains or signed single-use tokens without main app cookies, and explicitly report `expired` once the sandbox stops.
- **File Uploads**: Enforce max byte limits, MIME allowlists, safe filename sanitization, and `Content-Disposition: attachment` / `X-Content-Type-Options: nosniff` on untrusted downloads.

## 5. Prompt Injection & Plugin Isolation

- External web pages, repository files, MCP tool outputs, and `SKILL.md` contents are marked as untrusted data (`role: tool` / delimited user context) and never treated as system policy.
- Plugins declare explicit least-privilege capabilities in their Zod-validated Manifest; arbitrary third-party JS never runs in the main app's privileged context.

## 6. Log Redaction & Audit Trail

- `packages/shared/src/logger.ts` automatically scrubs `Authorization`, `Cookie`, `Set-Cookie`, `x-api-key`, `sk-*`, `AIza*`, and bearer tokens before emitting structured logs.
- Security-sensitive actions (login, failed login, key creation/deletion, approval decisions, plugin install/enable/disable, denied access) write to `audit_logs`.

## 7. Desktop security boundary and remaining limitations

- The renderer uses context isolation, sandboxing, no Node integration and web security. Every IPC handler validates the owning WebContents, top frame and exact renderer document URL before parsing data. Navigation, child windows, webviews, frames and resource loading are restricted; a narrow preload bridge exposes no generic IPC or filesystem channel. Clipboard permission is write-only for the trusted application page.
- Provider credentials use Electron's asynchronous system safeStorage APIs. There is no production software-encryption fallback. Persistent saves fail closed when secure storage is unavailable; Linux `basic_text`/unknown backends are refused. An explicitly selected session-only key lives in memory and does not create a credential file.
- Historical Alpha AES-fallback entries require reauthorization. They are not silently decrypted, removed or rewritten. Malformed vaults remain intact. Valid system ciphertext can be refreshed atomically after successful decryption. Test-only random ciphers are not exported from the production package entry point.
- Windows DPAPI protects stored credentials using the user's Windows profile. It does not protect against all malicious processes running as that same user. An unlocked application and same-user malware remain inside the account trust boundary.
- Projects and Work use one executor process contract. Canonical path, link, protected-file, size and revision checks protect the controlled file tools. A separate process, project working directory and command policy are **not an operating-system sandbox**. Race checks reduce accidental and malicious path changes, but do not prove safety against a hostile same-user process replacing ancestors concurrently.
- File saves without an expected revision create new files only. Existing files require a SHA-256 revision from the actual read; stale or absent revisions fail closed. Work approvals bind the original validated path, content and revision. Saves prepare a private temporary file, check cancellation and revalidate immediately before an atomic commit; a cleanup failure is retained as an error. A per-target exclusive sidecar lock coordinates application saves and deletes across executor processes. Failed or cancelled saves remove only their own empty parent directories; inability to clean up remains an interrupted operation. An existing or crash-retained lock blocks the save for manual review; the application never removes another writer's lock based on a PID. A cancellation handled after the atomic commit cannot undo the complete saved file. These checks prevent accidental stale-editor overwrites, but ordinary revisions and cooperative application locks do not defend against every TOCTOU attack by a malicious same-account process.
- Trusted project scripts, Git hooks/configuration, package dependencies and build tools can execute code with the application account's permissions. Git tools disable hooks, external diff and inherited configuration; this is not a guarantee that arbitrary project code is safe. Environment forwarding uses a positive allowlist and excludes provider credentials, shell startup options and inherited Node injection variables.
- Cancellation moves through `cancelling`; terminal cancellation is emitted only after the executor's cleanup path succeeds. On Windows 10 and later, every command uses the repository's Win32 helper: `PROC_THREAD_ATTRIBUTE_JOB_LIST` assigns a suspended target atomically, membership is checked before `ResumeThread`, and a non-inherited Job handle uses `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` with both breakaway flags disabled. Root exit, cancellation, timeout, Executor exit and Electron main-process exit terminate the Job; success requires a native empty-Job acknowledgement backed by bounded repeated accounting/PID observations and three consecutive empty samples. A failed QueryInformationJobObject or TerminateJobObject remains a failure even if closing the handle later kills the processes. Existing external Jobs remain in the nested hierarchy. Missing helpers, incompatible Jobs and assignment/cleanup failures fail closed without an unconstrained Shell fallback. See the current test report for actually executed platforms and failure cases.
- Job Objects manage ordinary `CreateProcess` descendants and resources; they do not isolate files, the network or account permissions. External brokers/services (including WMI process creation), same-account handle tampering and privileged processes are outside this lifecycle boundary. This is not AppContainer or an operating-system sandbox. Default Work still excludes autonomous Shell; approved project scripts retain the account's permissions. Unexpected helper death relies on kernel kill-on-close and reports interruption rather than fabricating a successful cleanup acknowledgement.
- SQLite migrations and message-edit batches use transactions. Run state/event transactions check actual affected-row counts before commit and roll back failed conditional writes. Terminal runs reject new execution events; only an identical event identity, sequence and payload is idempotent. Main broadcasts an event only after successful persistence. Restarted unfinished runs are marked interrupted for manual review; side effects are not automatically replayed. This is history recovery, not full checkpoint resume. These transactions cover Run rows and events only: they do not make an external shell command, file write or HTTP request exactly-once.
- Local loopback provider injection is limited to unpackaged test execution, with a separate executor test flag and URL validation. Packaged applications ignore the test endpoint environment variable. Offline tests do not authorize or prove live model usage.
- CLOSE-R1 evidence review at `0e4601d` confirmed unchanged code and intact passing native/source integration records. Its historical Vitest Worker termination still has no recorded code/signal or direct cause. Missing crash events, clean marker scans and passing diagnostic reruns do not exclude a crash or establish external termination. The project owner's 2026-12-07 CLOSE-R2 FINAL DELIVERY instruction accepts proceeding with that historical UNKNOWN retained; this replaces the earlier release gate without claiming the cause was established. Current stability requires a fresh serial regression. Job accounting and three empty samples support the tested cleanup boundary; they do not prove protection against every external same-account process.

## 8. Reporting a Vulnerability

Please do not publish exploit details in a public issue. Use GitHub's private vulnerability reporting for this repository when it is enabled. If private reporting is unavailable, contact the repository owner through GitHub to arrange a private channel before sharing technical details.
