# [spec] Produce a consolidated briefing for Atlas

Closes POC criterion 6. Give Atlas one readable portfolio briefing with project state and the open dependencies that need attention.

## Current state

`pod status` prints registry and dependency rows for a trusted operator. The authenticated Atlas surface offers scoped project summaries and has no briefing operation. `src/cli.ts:46,99–104`, `src/gateway.ts:50–52,83–98`, `src/store.ts:52–53,176,196–198`.

## Scope

Add a portfolio briefing operation under the existing authenticated gateway, available to Atlas. Use the discovery scope and project, worker and dependency records. Return one concise entry per visible project with lifecycle state, persistent Orca bot identity and state, and relevant worker status. Include open dependencies between visible projects. Use a deterministic format suitable for Atlas to present.

## Acceptance criteria

- An authorized Atlas request produces one briefing covering two enrolled projects, their lifecycle, bot identity and state, worker status, and an open dependency between them. Resolving that dependency removes it from the open list on the next request.
- Project credentials cannot invoke the Atlas briefing. The briefing excludes out-of-scope projects and dependencies that would reveal them.
- An automated gateway integration test seeds two visible projects, an out-of-scope project, worker status and open and resolved dependencies. It asserts that one Atlas response contains the expected summaries and blocker and observes the scope rules.

## Dependencies and order

Suggested order 5. Requires the authorized discovery scope from #4. The local test can seed dependency records using the existing store while #7 proceeds independently. Live acceptance can call the briefing with the two enrolled projects.
