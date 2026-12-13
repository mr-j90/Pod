# [spec] Make issue dispatch order deterministic

Make dispatch select issues in a repeatable order when multiple updates arrive in the same millisecond.

## Current state

The dispatch-order assertion failed in 2 of 12 audit runs. Event ingestion timestamps rows with millisecond precision, and the event query breaks equal `receivedAt` timestamps with a random event ID. Dispatch follows the resulting issue order, so issue 2 sometimes takes the only available worker slot before issue 1. `src/store.ts:182–195`, `src/orchestrator.ts:87–96`, `tests/orchestrator.test.ts:133–138`.

## Scope

Define a stable tie-break for equal receipt timestamps, such as insertion sequence or issue number. Keep the existing worker concurrency limit and latest-update selection for each issue.

## Acceptance criteria

- Dispatch selects issues in a documented, deterministic order when receipt timestamps are identical.
- An automated regression test gives multiple issues the same receipt timestamp and asserts which one dispatches first when only one worker slot is available.
- `bun test` passes 30 consecutive runs.

## Dependencies and order

Suggested order 6. This fix can proceed independently of the acceptance work.
