# Contributing

Thanks for helping improve EpoCanvas AI Workspace. Contributions should keep the desktop-first product direction, report feature status accurately, and preserve the security boundaries around credentials and local execution.

## Before you start

- Check existing issues and the project checklist before starting a larger change.
- For substantial work, open an issue first so the scope and expected behavior can be agreed.
- Keep pull requests focused. Avoid bundling unrelated formatting or refactoring.
- Do not add real API keys, Cloudflare credentials, local databases, or generated build output.

## Development setup

Requirements and desktop/web start instructions are in the [README](README.md). Install dependencies from the repository root:

    pnpm install

## Before opening a pull request

Run the checks that apply to your change:

    pnpm typecheck
    pnpm lint
    pnpm format:check
    pnpm test
    pnpm build

For Electron behavior changes, also run:

    pnpm test:e2e

Live provider tests can call billable external APIs. Do not enable them unless you have configured your own keys and intend to make those requests. Mocked or unit tests do not establish that a real provider API is available.

## Pull request description

Include:

- The user-visible problem and resulting behavior.
- Any setup, migration, or configuration changes.
- The exact checks you ran and whether they passed.
- Screenshots for meaningful UI changes, when practical.

Do not mark checklist items as verified unless the implementation and required checks have actually been completed. Keep the checklist, implementation log, and test report consistent with the work performed.

## Security and external services

- Follow [SECURITY.md](SECURITY.md) for security reports.
- Do not deploy, provision paid services, or use production credentials as part of a pull request.
- Never extract or forward personal CLI subscription credentials.
- Keep API keys out of logs, frontend bundles, examples, and screenshots.
