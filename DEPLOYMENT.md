# Deployment & Operations Guide (DEPLOYMENT.md)

## 1. Prerequisites

- **Node.js**: `>= 22.18.0`
- **pnpm**: `>= 10.x`
- **Git**: `>= 2.40`
- **Wrangler**: Installed locally as workspace devDependency (`pnpm exec wrangler`)
- **Cloudflare Account** (only required for remote deployment; local development runs via Vite + Miniflare/Wrangler local bindings without remote cost)

## 2. Dependency Installation

```bash
pnpm install
```

## 3. Local Development

Copy environment template (never commit `.env` or `.dev.vars`):

```bash
cp .env.example apps/web/.dev.vars
```

Run local typecheck, lint, tests, and dev server:

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm dev
```

## 4. D1 & R2 Initialization (Local vs Remote)

### Local (Zero Cloud Cost)

Migrations in `infra/migrations/` are applied locally via Wrangler/D1 local state:

```bash
pnpm db:migrate:local
```

### Remote Cloudflare Provisioning (Requires Explicit User Approval)

> **WARNING**: Creating remote D1, R2, Containers, or deploying Workers requires explicit user approval and valid `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`.

1. Create D1 database: `pnpm exec wrangler d1 create ai-workspace-db`
2. Create R2 bucket: `pnpm exec wrangler r2 bucket create ai-workspace-storage`
3. Update `apps/web/wrangler.jsonc` with returned `database_id`.
4. Apply remote migrations: `pnpm exec wrangler d1 migrations apply ai-workspace-db --remote`

## 5. Secrets Configuration

Set secrets via Wrangler (never in `wrangler.jsonc` or git):

```bash
pnpm exec wrangler secret put SESSION_SECRET
pnpm exec wrangler secret put ENCRYPTION_MASTER_KEY
# Optional platform-level default keys (users can also configure BYOK in Settings):
pnpm exec wrangler secret put OPENAI_API_KEY
pnpm exec wrangler secret put ANTHROPIC_API_KEY
pnpm exec wrangler secret put GEMINI_API_KEY
```

## 6. Deployment & Verification

Dry-run bundle check:

```bash
pnpm build
pnpm --filter @ai-workspace/web exec wrangler deploy --dry-run
```

Actual deployment (only after user approval):

```bash
pnpm --filter @ai-workspace/web exec wrangler deploy
```

## 7. Rollback Procedure

1. List deployments: `pnpm exec wrangler deployments list`
2. Roll back Worker code: `pnpm exec wrangler rollback <DEPLOYMENT_ID>`
3. Never drop user tables to fix migrations; apply forward-fix additive SQL migrations.

## 8. Desktop data backup and recovery

The desktop app provides **Settings → Local data maintenance → Back up SQLite data** and **Restore backup to new directory**. Settings shows progress, cancellation/errors and verified results, with controls to copy backup details, the restored directory details and a PowerShell launch command. Ordinary users can use the installed application without Node.js or pnpm. Follow the [Windows user guide's backup and recovery instructions](docs/desktop-user-guide.md#back-up-and-restore-application-data) for the file dialogs, installed EXE selection, closing the current app, opening and restarting the restored profile, and returning to the original profile.

Backup creates a consistent SQLite snapshot, checks integrity and foreign keys, and writes an adjacent `<backup>.sqlite.manifest.json` SHA256/size manifest. Keep the snapshot and its matching manifest together. Restore validates both files, asks for confirmation in Settings, and creates an independent new directory beneath the selected parent. Existing destinations and checksum/database failures are rejected. It preserves original data and never automatically overwrites or switches the active data directory. A canceled or failed request is not a verified backup or restore; check the displayed result before using any output.

Scope is limited to SQLite history, preferences and registrations: conversations/messages, task history/events, usage, model preferences and project registrations/metadata. Project source files, local blobs, Chromium preferences, the credential vault/system-bound provider keys and separate acceptance authorizations are excluded. Back up project source and blobs separately; reauthorize providers in the restored profile before making requests. Registered absolute project paths still refer to the original source directories, so edits, builds and approved Work file operations from the restored profile affect those source files.

Opening recovered data requires an explicit launch of the installed EXE with `EPOCANVAS_USER_DATA` set to the new absolute directory; this also isolates Chromium profile/cache data. The Settings-generated PowerShell command preserves the previous process value with `try`/`finally` and uses `Start-Process -Wait -ErrorAction Stop`. Copy it before closing the app, and follow the linked guide to verify older Chat/Work/project records, use local features without a model request, and restart with the same restored directory. Backup and restore operate locally without sending data over the network. Restore does not automatically resume interrupted Work tasks or provide a full agent checkpoint.

The source repository also includes an optional maintenance CLI for operators. It requires Node with `node:sqlite.backup` support (verified here on Node 24.14.0). Close the application first and choose new backup and restore paths:

```powershell
node scripts/desktop-data-backup.mjs backup "C:\path\to\EpoCanvas data" "D:\Backups\EpoCanvas-2026-12-06.sqlite"
node scripts/desktop-data-backup.mjs restore "D:\Backups\EpoCanvas-2026-12-06.sqlite" "D:\Recovery\EpoCanvas recovered"
```

The CLI uses the same snapshot/manifest verification and new-directory restrictions. Keep both original and recovered directories; do not copy the restored database over the active database. To return to the original profile, close the restored app and its PowerShell window, then use the usual shortcut or original custom-profile launcher.

## 9. Windows internal candidate acceptance

Build from a clean, reviewed local commit. No publishing or signing credential is needed for the internal unsigned installer. Before packaging, archive any historical `apps/desktop/release/` output outside the repository (for example, `../EpoWork-release-archive/<timestamp>/`), preserving its files and evidence. The package wrapper requires the release directory to be absent or empty. Keep that archive as historical recovery evidence.

Use a new, empty evidence directory for each attempt. The sequence below uses `test-results/provenance/current/`; preserve any earlier evidence before choosing this path:

```powershell
$sourceSha = git rev-parse HEAD
node scripts/desktop-acceptance.mjs source --expect-source-sha $sourceSha --require-clean --output test-results/provenance/current/source-manifest.json
node scripts/desktop-acceptance.mjs package --source-manifest test-results/provenance/current/source-manifest.json --output test-results/provenance/current/artifact-manifest.json
node scripts/desktop-acceptance.mjs verify --manifest test-results/provenance/current/artifact-manifest.json --expect-source-sha $sourceSha --installer "<absolute Setup.exe path>" --require-clean
```

The manifest binds tracked source, lockfile, NSIS installer, packaged EXE and ASAR hashes. Keep the manifest with the installer. Run installed-product acceptance only on a disposable clean Windows host with no existing EpoCanvas install; a temporary install path alone does not isolate HKCU or shortcut effects.

```powershell
./scripts/desktop-acceptance.ps1 -Installer "<absolute Setup.exe path>" -Manifest "test-results/provenance/current/artifact-manifest.json" -ExpectedSourceSha $sourceSha -RequireCleanSource -AllowInstall -ConfirmIsolatedWindowsHost -ConfirmDisposableHost -AllowUninstall
```

These switches are operator authorization, not a claim that the current computer is disposable. The script refuses an existing install, tests the actual installed executable with a separate data directory, and retains evidence and user data. Uninstall is separately gated. Installed builds deliberately skip the unpackaged loopback-provider suite; live AI workflows require their own explicit provider authorization. Windows 10/11, upgrade and abnormal-install cases still require separate recorded coverage. See [Stage 1 acceptance](docs/desktop-product-acceptance.md).

## 10. Monitoring & Troubleshooting

- Live Worker tail logs (redacted): `pnpm exec wrangler tail`
- Health endpoint: `GET /api/health` returns `{ status: "ok", version, timestamp, checks }`.
