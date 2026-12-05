# EpoCanvas AI Workspace

**EpoWork is a local-first AI workspace for multi-provider chat, coding agents, and project tools, with an optional Cloudflare web app.**

[![CI](https://github.com/shijianus/EpoWork/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/shijianus/EpoWork/actions/workflows/ci.yml)

## About

EpoCanvas brings AI chat and software work into one desktop workspace. The desktop app runs on Electron and works with local project folders. You can configure API keys for OpenAI, Anthropic, or Google Gemini, chat with supported models, and ask a local agent to inspect or change a project with policy-controlled tools.

The repository also contains an optional Cloudflare web app. The desktop app is the current product focus; the web app retains its own authentication, chat, settings, and storage foundation.

## Project status

This is an early-stage project (version 0.1.0). Features below describe the code currently present in this repository.

| Area                                                    | Current status                                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Desktop Chat                                            | Multi-provider model selection, streamed responses, and local conversation history             |
| Desktop Work                                            | Local agent runs with project file, Git, and command tools; policy checks and approval prompts |
| Desktop Projects                                        | Create or open local projects, browse and edit files, view Git diffs, and run build commands   |
| Desktop Settings                                        | Provider API key management and model preferences                                              |
| Optional Web app                                        | Registration/login, chat, settings, and file/storage API foundations                           |
| Cloud Work, cloud IDE, Studio, Plugins, and Automations | Roadmap; these are not complete web product features yet                                       |

The web routes for Work, Projects, Studio, Plugins, and Automations currently show staged module information. Cloudflare remote deployment and real-provider end-to-end acceptance are not included in the repository's recorded verification.

## Features

- **One workspace for chat and project work.** Switch between Chat, Work, Projects, and Settings in the desktop app.
- **Provider adapters.** OpenAI, Anthropic, and Google Gemini are represented through a shared provider interface and model capability registry.
- **Local project access.** Project files, Git status/diff, and approved commands are handled by a separate local executor process.
- **Approval controls.** Agent writes require one-time approval. The default controlled mode exposes file tools without Shell; trusted project commands require explicit authorization and retain approval checks.
- **Local persistence.** Conversations, project metadata and task events use SQLite. Provider credentials require system safeStorage for persistence, or an explicitly selected session-only memory mode. Old software-encrypted credentials require reauthorization.
- **Optional Cloudflare web stack.** The web app uses React, Vite, Hono, Workers, D1, and R2 bindings.

## Architecture

    apps/desktop (Electron + React)
      ├─ Electron main process ─ typed IPC ─ renderer
      ├─ local executor child process ─ project files / Git / commands
      └─ shared packages ─ providers / chat / agent / desktop storage

    apps/web (React + Vite)
      └─ Hono Worker API ─ auth / chat / files / settings / storage
           └─ Cloudflare D1 and R2 bindings

The desktop renderer runs with context isolation, Node integration disabled, and a constrained preload bridge. The local executor is a separate child process. The web Worker and desktop app share contracts and domain packages where practical.

## Repository layout

    apps/
      desktop/          Electron desktop application
      web/              Optional Cloudflare web application and Worker API
    infra/
      migrations/       Shared SQL migrations
    packages/
      agent-core/       Agent loop, execution policy, and approvals
      auth/             Password, session, key-encryption, and rate-limit helpers
      chat-core/        Conversation persistence and provider orchestration
      contracts/        Shared Zod schemas and TypeScript contracts
      database/         D1/SQLite repositories and R2 storage helpers
      desktop-storage/  Local SQLite, credential vault, and blob storage
      local-executor/   Bounded local filesystem, Git, and process execution
      model-registry/   Model definitions and capability metadata
      providers/        OpenAI, Anthropic, and Google provider adapters
      shared/           IDs, logging, budgets, and security utilities
      ui/               Shared React UI primitives
    tests/
      e2e/              Playwright desktop end-to-end tests
      integration/      Cross-package and Worker integration tests

## Getting started

### Requirements

- Git
- Node.js 22.18 or later
- pnpm 10.x (the repository pins pnpm 10.34.5)
- Windows, macOS, or Linux for development; Windows is the target for the NSIS installer

### Run the desktop app

```sh
git clone https://github.com/shijianus/EpoWork.git
cd EpoWork
pnpm install --frozen-lockfile
pnpm build:desktop
pnpm --filter @ai-workspace/desktop exec electron .
```

After the initial build, start `pnpm dev:desktop` in one terminal for renderer hot reload. In a second PowerShell terminal, set the renderer URL to the address Vite prints and launch Electron.

    $env:VITE_DEV_SERVER_URL = "http://localhost:5173"
    pnpm --filter @ai-workspace/desktop exec electron .

The app opens without a provider key, but model requests require a key. Add one in Settings for the provider you want to use.

### Run the optional web app locally

Install the dependencies from the repository root first. In PowerShell, copy the variables template next to the Wrangler configuration.

```powershell
Copy-Item .env.example apps/web/.dev.vars
pnpm db:migrate:local
pnpm dev
```

In Bash, use `cp .env.example apps/web/.dev.vars` for the first command. Open the URL printed by Vite and register a local account.

Local development uses Wrangler's local D1/R2 bindings. The sample credentials in .env.example are development placeholders and must never be used for a deployed environment. Remote Cloudflare resources are not created by these commands.

## Common commands

| Command           | Purpose                                                |
| ----------------- | ------------------------------------------------------ |
| pnpm dev:desktop  | Start the desktop renderer in development mode         |
| pnpm dev          | Start the optional web app and local Worker            |
| pnpm typecheck    | Type-check workspace packages and apps                 |
| pnpm lint         | Run ESLint                                             |
| pnpm format:check | Check formatting                                       |
| pnpm test         | Run Vitest unit and integration tests                  |
| pnpm test:e2e     | Run Playwright desktop end-to-end tests                |
| pnpm build        | Build all packages and apps that define a build script |
| pnpm package:win  | Build the Windows NSIS installer                       |

Live provider tests are opt-in. They may make billable API requests and require explicit environment configuration; the default test run skips them.

Build with `pnpm build:desktop` before running `pnpm test:e2e` locally. A successful [GitHub Actions run](https://github.com/shijianus/EpoWork/actions/workflows/ci.yml) provides the `epocanvas-windows-installer` artifact. Local Windows builds write the installer to `apps/desktop/release/`.

## Security and data

- Never commit .env, .dev.vars, API keys, Cloudflare credentials, or generated user data.
- Configure model keys in the application settings; do not put secrets in frontend source or build-time public variables.
- Controlled file tools enforce project boundaries, protected-file checks and write approvals. Trusted project scripts run with your account permissions and can access resources outside that project; they are not contained in an OS sandbox.
- Cancelling tasks wait for execution cleanup. Interrupted tasks retain their history for review and are not automatically re-executed.
- Review the approval prompt before allowing an agent action with side effects.
- Read [SECURITY.md](SECURITY.md) before reporting or investigating a security issue.
- Cloudflare remote deployment and paid infrastructure setup require separate operator approval.

## Documentation

- [Project introduction report (简体中文)](docs/project-report.zh-CN.md)
- [Project specification](PROJECT_SPEC.md)
- [Architecture](ARCHITECTURE.md)
- [Architecture decisions](DECISIONS.md)
- [Free-first Cloudflare constraints](FREE_FIRST_ARCHITECTURE.md)
- [Development checklist](CHECKLIST.log)
- [Deployment guide](DEPLOYMENT.md)
- [Security policy](SECURITY.md)
- [Contribution guide](CONTRIBUTING.md)
- [Recorded verification results](TEST_REPORT.md)
- [Desktop Stage 1 acceptance and remaining gates](docs/desktop-product-acceptance.md)
- [GitHub About metadata reference](.github/repository-about.md)

## Contributing

Bug reports, focused fixes, and documentation improvements are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Describe what changed and include the checks you actually ran.

## License

No LICENSE file is included yet. Please do not assume that the code is available under an open-source license; contact the repository owner before reusing or redistributing it.
