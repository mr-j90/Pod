# [spec] Update SPEC.md to describe the shipped stack and layout

Bring the specification in sync with the implementation and record the evidence for completed POC criteria.

## Current state

The spec still lists a proposed Node.js and pnpm monorepo, a stale checkout path, and proposed interfaces beside current behavior. The repository ships a single Bun and TypeScript package with SQLite, a CLI, and a loopback HTTP/MCP gateway. The audit records the exact differences and the current criterion verdicts. `SPEC.md:3,69–98,106–117`, `README.md:3–5,54–90`, `docs/spec-audit.md`.

## Scope

Update `SPEC.md` with the shipped Bun stack, repository layout, and supported CLI and gateway surfaces. Mark future interfaces and architecture as proposals. Replace the checkout path with a repository-relative reference. Update the POC checkboxes using the evidence available after the other issues land.

## Acceptance criteria

- The stack and directory layout in `SPEC.md` agree with `package.json`, `bun.lock`, and the checked-in files.
- The documented CLI commands match `bun run src/cli.ts --help`. The documented HTTP and MCP surface matches the gateway implementation and README.
- Future interfaces are labeled as proposals. Each checked criterion cites an automated test or a reproducible verification command, with live Orca evidence where needed.

## Dependencies and order

Suggested order 7. Update the spec after #4, #5, #6, #7, #8, and #9 land.
