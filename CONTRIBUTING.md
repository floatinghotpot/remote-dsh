# Contributing to remote-dsh

Thanks for your interest! This project is in its early stage. Here is how to
get oriented.

## Ground rules

- **Code, identifiers and commit messages in English**; user-facing docs in
  `doc/` are in Chinese (repository convention).
- **Minimal dependencies**: prefer Node built-ins (`node:http`, `node:sqlite`,
  `node:crypto`, `node:test`) over new packages; justify any new dependency.
- **Protocol-first**: `rdsh-tunnel` (layer 2) and the hub public API (layer 1)
  are cross-language contracts — changes must update the protocol docs in
  `packages/tunnel/` first.
- **Surgical changes**: touch only what the task requires. No drive-by
  refactors, no global reformatting.
- **Zero-defect gate**: TypeScript changes must pass `tsc --strict`
  (`pnpm build`); plain JS must pass `node --check`.

## Development setup

```bash
git clone git@github.com:<you>/remote-dsh.git
cd remote-dsh
corepack enable          # or install pnpm separately
pnpm install
pnpm lint                # eslint --max-warnings 153
pnpm build               # tsc across packages/*
pnpm test                # node --test
```

`pnpm install` also runs the root `prepare` script, which points
`core.hooksPath` at `.githooks`: the pre-commit hook runs `pnpm lint`, and the
pre-push hook blocks the `history` archive branch. If you skipped lifecycle
scripts, run `git config core.hooksPath .githooks` once. Local hooks can be
bypassed with `git commit --no-verify`; CI still enforces the same lint gate.

## Feature pipeline

Implementation-process docs (`discussion → req → solution → plan → verification`)
are maintained in the **private repository**, not here. Public contributions
should open an issue or PR; requirements are agreed in the issue before
implementation starts.

This public repository keeps only user docs (`doc/blog/`, `doc/overview/`),
protocols/API contracts, and package READMEs. `doc/feature/`, `doc/fix/`,
`doc/review/`, and `doc/ops/` are intentionally absent; CI enforces this.

## Commit conventions

- Conventional Commits style: `feat(scope): summary` / `fix(scope): summary`.
- Batch commits use explicit file lists; no `git add .`.
- Push to a public repository requires explicit confirmation.

## Open questions

See `doc/overview/proposal.md` §10 — open decisions are tracked there before
they land in `req.md` files.
