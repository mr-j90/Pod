# [spec] Provision projects from one versioned template

Closes POC criteria 2 and 11. Use the same template and approval-gated deployment path for the first two projects and a third project added later.

## Current state

The checked-in manifests name `project-orchestrator@0.1.0`. Parsing checks that the template and version are strings. Deployment uses the configured provider, local checkout and GitHub repository to reconcile a project-specific coordinator terminal and native Run. Beat schedules and cursors already use project and source IDs. The deployment fixture always returns the same coordinator resources, so it cannot demonstrate distinct identities across three projects. `projects/pod.yaml:7–16`, `projects/examples/example.yaml:7–15`, `src/core.ts:18–20`, `src/orchestrator.ts:35–53`, `src/orca.ts:211–239`, `src/scheduler.ts:8–29`, `src/store.ts:39–40`, `tests/orchestrator.test.ts:16–30,75–89`.

## Scope

Add one versioned template definition to the existing deployment flow. Resolve the manifest's template and version into its shared coordinator setup, with the project ID, repository and Beat settings supplied by the manifest. Show the resolved template version alongside the project's own coordinator and Run IDs in deployment output. Reuse the shared Beat runtime with project-scoped polling state. Reuse `project register`, manifest-specific approval and `project deploy` for every project.

## Acceptance criteria

- Two manifests referring to the same template and version activate through the normal workflow and record distinct coordinator and Run identities. The shared Beat runtime polls each project's configured source with its own schedule and cursor.
- A third manifest uses the same commands and template version. Its deployment leaves the first two projects' resource IDs and polling state intact. Reapplying an unchanged manifest returns the original resources.
- An automated integration test loads three real fixture manifests, uses the ordinary registration/approval/deployment handlers with a stub at the Orca command boundary, and verifies all three resource sets and independent Beat scheduling. The test also verifies that an unknown template version is rejected before Orca resource creation.

## Live Orca acceptance

Use three owner-approved manifests and matching local GitHub checkouts. Verify three distinct native Runs and coordinator terminals and a successful Beat tick for each configured source. The local fixture test uses simulated Orca receipts and GitHub responses. If product acceptance calls for persistent Orca bots, bot creation requires separate owner acceptance in the live app (`SPEC.md:129`).

## Dependencies and order

Suggested order 1. No prerequisite issues. Criteria 2 and 11 share the resolver and provisioning test, and the third project changes only the fixture data. Live results can also verify discovery in #4.
