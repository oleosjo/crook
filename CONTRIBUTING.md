# Contributing to Crook

Crook is experimental and currently developed from `main`. Bug reports and focused pull requests
are welcome. For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Development setup

Crook requires a POSIX environment, Node 20.19+ (or 22.9+), Corepack, Herdr, and Claude Code and/or OpenCode.

```sh
corepack enable
pnpm install
cp apps/gateway/.env.example apps/gateway/.env
pnpm dev:gateway
```

Run `pnpm dev:pwa` in a second terminal. Never commit `.env`, pairing URLs, bearer tokens, provider
credentials, transcripts, logs, databases, or machine-specific paths and hostnames. Use clearly
fictional fixtures such as `/home/you/projects/example` and `example.com` in tests and docs.

## Checks

Run the complete release check before submitting a pull request:

```sh
pnpm verify
```

Tests use Vitest and normally live beside the code they cover. TypeScript is strict, Biome owns
formatting and linting, and Knip checks for unused files, exports, and dependencies. Lefthook runs a
smaller pre-commit check; passing the hook does not replace `pnpm verify`.

## Architecture

The gateway owns the normalized conversation contract. Provider-specific data and behavior stay
behind gateway adapters; the PWA should not branch on provider identity. Read `_docs/v2-plan.md`
before changing this boundary, ownership transfer, or the exposed route surface.

Keep changes small and include a regression test for behavior changes. Update the README or example
environment file whenever setup, compatibility, security behavior, or configuration changes.
