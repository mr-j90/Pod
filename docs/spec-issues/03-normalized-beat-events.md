# [spec] Emit the normalized event envelope for GitHub issues

Closes POC criterion 3 against the event contract in `SPEC.md:59`. Keep the existing GitHub issue payload and emit it in the documented event envelope.

## Current state

Beat already detects issues, converts GitHub fields into an internal payload and stores one row per project, source, external issue ID and occurrence time. The stored event has an ID, project, source, source issue ID, timestamps and payload. It lacks the envelope's version, type, correlation ID, deduplication key and priority. The existing tests check polling, ingestion and deduplication. `src/beat.ts:53–65`, `src/scheduler.ts:26–30`, `src/store.ts:11,39–40,182–195`, `src/beat.test.ts:7–20`, `tests/store.test.ts:36–45`.

## Scope

Define one versioned GitHub issue event type and a default priority. Correlate occurrences of the same issue and expose a stable deduplication key derived from the existing project, source, issue and update-time identity. Produce the complete envelope when Beat ingests an issue and make it available to event consumers. Preserve the cursor transaction, worker dispatch inputs and readable historical rows.

## Acceptance criteria

- A GitHub issue fixture through Beat produces an event containing every field in `SPEC.md:59` and the normalized issue payload.
- Polling the same update again yields one stored event. A later update for the issue has the same correlation ID and a distinct deduplication key.
- An automated test runs the real poller and scheduler with a simulated GitHub response and asserts the complete persisted envelope, the duplicate case and the later update. Existing worker dispatch coverage still passes.

## Dependencies and order

Suggested order 3. No prerequisite issues. Local verification can use a GitHub response fixture.
