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

The maintenance tool requires Node with `node:sqlite.backup` support (verified here on Node 24.14.0). Close the application first and choose new backup and restore paths. It snapshots the actual SQLite database, checks integrity and foreign keys, and writes a SHA256 manifest. It does not send data over the network.

```powershell
node scripts/desktop-data-backup.mjs backup "C:\\path\\to\\EpoCanvas data" "D:\\Backups\\EpoCanvas-2026-12-06.sqlite"
node scripts/desktop-data-backup.mjs restore "D:\\Backups\\EpoCanvas-2026-12-06.sqlite" "D:\\Recovery\\EpoCanvas recovered"
```

Restore requires a new directory and matching manifest; it refuses existing destinations and checksum failures. The original database is preserved. To inspect the recovered data, launch the application with `EPOCANVAS_USER_DATA` set to the new absolute directory. This variable also isolates Chromium profile/cache data. Keep a copy of the original directory before changing normal startup settings.

The backup covers conversations, messages, task events, usage, model preferences and project metadata. Local project source folders and blobs must be backed up separately. System-bound provider credentials are deliberately excluded; reauthorize providers in the recovered profile. There is no in-app automatic backup/restore or full agent checkpoint resume claim.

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
