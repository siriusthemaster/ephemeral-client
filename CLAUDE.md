# CLAUDE.md: ephemeral-client

Web client for ephemeral stealth payments (receive, scan, send, receipts) built with React 19, Vite, viem and @noble. Deployed as the ephemeral app; the live site is changed only by the owner.

## Layout
- `src/`: app and library code (TypeScript, React).
- `test/`: `node --test` suites (unit, mocked RPC/Blockscout, vectors in `test/fixtures/`). Browser e2e helpers (`e2e.mjs`, `e2e-setup.mjs`, `csp-serve.mjs`) need a local anvil and are not part of `npm test`.
- `public/`, `examples/`, `index.html`, `vite.config.ts`.

## Commands
```bash
npm ci          # install (CI uses Node 22)
npm test        # node --import tsx --test test/*.test.ts
npm run build   # tsc --noEmit && vite build
```

CI (`.github/workflows/ci.yml`) runs `npm test` and `npm run build` on every pull request and on pushes to `main`.

## Hard rules for AI contributors (Claude Code, Codex, review bots, hired devs)

1. Work ONLY on a branch named `claude/<topic>` (or another feature branch you were told to use). Open **Draft PRs** only, targeting `main`.
2. EVERY PR must pass `npm test && npm run build` locally before you push. Paste the result summary in the PR description.
3. NEVER push to `main` or `mainnet-kit`, and never force-push shared branches.
4. NEVER merge PRs. Merging is done by the owner (Sirius) only.
5. NEVER deploy to production (no npm publish, no site deploy, no contract deploy, no broadcast scripts).
6. NEVER commit secrets: private keys, keystores, mnemonics, RPC URLs with API keys, `.env` files, tokens. Use throwaway keys generated inside tests only.
7. NEVER touch mainnet contracts or send transactions to a public network without explicit owner approval.
8. Keep changes small and focused; do not reformat or refactor unrelated code. Describe what changed and why in the PR.
