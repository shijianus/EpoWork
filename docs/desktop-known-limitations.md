# Desktop Stage 1 known limitations

This document describes product boundaries. Current acceptance results are recorded separately in TEST_REPORT.md and the authoritative CHECKLIST.log. A feature description is not a passing release gate.

- Application name: EpoCanvas AI Workspace. Repository: EpoWork. Version remains 0.1.0 alpha; no formal version or brand change was authorized.
- Basic CodeMirror editor: JavaScript/TypeScript/JSX highlighting, text search and line navigation; other languages use plain text. No full IDE, language server, debugger or integrated dependency installer.
- Files are bounded by existing safe-path, byte, entry and traversal budgets. Listings stop at 1,500 entries and omit protected/link/dependency/build paths. This is not an arbitrary-size filesystem browser.
- Chat shows the latest 100 saved messages and sends bounded recent context. Earlier history is retained in SQLite but this release has no full-history pagination UI. Model context-window size does not establish unlimited conversation support.
- Native text Chat and Work tools are implemented; image/attachment input, web search, media generation, cloud Work and the P3–P10 ecosystem remain outside Desktop Stage 1.
- Provider documentation/protocol tests do not establish live model access, account entitlement or live quality. Real OpenAI/Anthropic/Google acceptance remains independently gated by exact authorization and fees. No automatic paid long soak is included.
- Project builds require an external toolchain when the project needs it (for example Node/npm/Git). Build output can be buffered until exit and is bounded. The runtime does not install dependencies automatically.
- Controlled file checks, revision matching and Windows Job containment are not an OS filesystem/network sandbox. Trusted commands run with the current user's permissions. Ordinary revision controls do not defend against every same-account malicious process race.
- Cancellation does not roll back saved files or external effects. Unknown cleanup is interruption, not successful cancellation. Interrupted tasks are not automatically replayed.
- Engineering evidence describes recorded events and changed-path revisions observed at export. It is not a full source snapshot, immutable Git record, signed audit or independent test certificate. Commands not recorded remain NOT_RUN_OR_NOT_RECORDED.
- SQLite backup includes database history/usage/preferences/project metadata; project source, blobs, Chromium preferences, encrypted credentials and separate acceptance authorizations are excluded. Restore creates a new directory and preserves original data. Using restored data requires an explicit launch-profile change and provider reauthorization.
- Local history, exports and backups can contain private text. Saved keys use the OS vault; the database and projects are not encrypted as a whole.
- No custom application/installer icon is currently approved or configured. The current Windows packaging uses the existing application identity and default icon. A final icon is an outstanding product decision.
- Current source work does not establish an Authenticode-signed installer. Prior CI signing probes were NOT_VERIFIED. Signing authorization, certificate choice and public distribution remain owner decisions; only approved internal evaluation is permitted.
- Actual Win10/Win11 client installation, interactive wizard/default paths/shortcuts, real older-version upgrade, uninstall/reinstall retention and installation-interruption recovery need independent evidence. A source or unpacked Electron pass cannot substitute.
- Remote CI must correspond to the exact final source SHA. The old 3489c72 candidate and its hashes stay historical and unchanged; they do not represent current source.
- The bounded 100-cycle/concurrency and 60-minute offline scenarios provide evidence only for their recorded environment and duration. They do not guarantee indefinite production stability or define unmeasured performance claims.
- Project licensing has not been changed. Third-party license notices/dependency inventory must accompany any approved distribution; a dependency list alone is not a legal clearance or signing proof.

Stage 1 RC remains blocked until all required acceptance gates and the release owner's decisions are complete. Public release, main merge and public deployment are not part of this closure.
