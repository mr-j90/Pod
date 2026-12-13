# [spec] Provision projects from one versioned template

Closes POC criteria 2 and 11. Use the same template and approval-gated deployment path to give the first two projects and a third project added later their own persistent Orca orchestrator bots and logical Beats.

## Current state

The checked-in manifests name `project-orchestrator@0.1.0`. Parsing checks that the template and version are strings. Deployment reconciles a project-specific coordinator terminal and native Run. The adapter reports `ensureBot` as unsupported. Beat schedules and cursors already use project and source IDs. The deployment fixture always returns the same coordinator resources, leaving distinct project identities untested. `projects/pod.yaml:7–16`, `projects/examples/example.yaml:7–15`, `src/core.ts:18–20`, `src/orchestrator.ts:35–53`, `src/orca.ts:29,129–134,211–239,318–321`, `src/scheduler.ts:8–29`, `src/store.ts:39–40`, `tests/orchestrator.test.ts:16–30,75–89`.

## Scope

Add one versioned template definition to the existing deployment flow. Resolve the manifest's template and version into an `ensureBot` step that creates or reuses one persistent Orca bot per project. Discover supported bot capabilities, use the supported Orca CLI commands, and report unsupported operations explicitly. Record the bot's identity and state on the project and link it to the project's native Run. Show the resolved template and these resources in deployment output. Reuse the shared Beat runtime with project-scoped polling state and the existing registration, approval and deploy commands.

When Orca requires app acceptance, persist the bot request and completed provisioning steps and report “awaiting owner acceptance.” A later deploy or reconcile of the same approved manifest resumes the pending request and completes activation after acceptance. Reapplying while pending or active reuses the existing bot request or bot.

## Acceptance criteria

- Two manifests referring to the same template and version activate through the normal workflow. Each records a distinct persistent Orca bot identity linked to its own Run. The shared Beat runtime polls each project's configured source with its own schedule and cursor.
- A third manifest uses the same commands and template version. Its deployment leaves the first two projects' identities and polling state intact. Reapplying an unchanged manifest returns the original resources and creates no duplicate bots.
- An automated integration test loads three real fixture manifests and uses the ordinary registration, approval and deployment handlers with a stub at the Orca command boundary. It verifies three distinct bot identities, Run links, independent Beat state, and no duplicates on reapply. It also verifies that a pending bot request is persisted once, reported as awaiting owner acceptance, and resumed after acceptance. Unknown template versions and unsupported bot capabilities fail explicitly before creating bots.

## Live Orca acceptance

Use three owner-approved manifests and matching local GitHub checkouts. Have the owner accept each creation request in the Orca app. Rerun deployment for each project and verify that three distinct persistent bots are visible in Orca, each linked to its project's native Run. Verify a successful Beat tick for each configured source. The local fixture test simulates Orca receipts and GitHub responses. `SPEC.md:129`.

## Dependencies and order

Suggested order 1. No prerequisite issues. Criteria 2 and 11 share the resolver and provisioning test, and the third project changes only the fixture data. Live results can also verify discovery in #4.
