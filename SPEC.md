# Pod — Technical Product Specification

Version: 0.1.0 | Status: Draft | Current checkout: `$HOME/Development/fleet`

## Purpose
Pod is a local-first, event-driven multi-project agent management and coordination layer built on Orca. Humans own authority; Atlas coordinates the portfolio; project orchestrators own operations; Beat monitors; workers execute. New projects should be provisioned from versioned manifests in minutes. Pod must not replace Orca, GitHub or Linear unnecessarily.

## Architecture
- Atlas: singleton logical portfolio orchestrator, not assigned to any project. Aggregates status, coordinates dependencies, resolves resource conflicts and escalates decisions. Routine project work stays with project orchestrators.
- Project orchestrator: one primary persistent logical identity per project. Maintains context, communicates with stakeholders, manages native Orca tasks, delegates and validates work.
- Beat: shared monitoring runtime with independent project identities. Webhooks preferred; incremental polling fallback. Read-only by default. Normalize, deduplicate and route GitHub, Linear, Slack, Orca and Pod events. Email/calendar optional later. No implementation decisions or commitments.
- Workers: temporary scoped execution agents for coding, research, testing, security, documentation and review. Receive acceptance criteria, permissions and budgets; report results to parent.
- Gateway: durable project registry, event delivery, agent inboxes, dependencies, status aggregation and audit.
- Orca: preferred native bot, memory, task, automation, worktree and worker runtime. Adapter isolates version-specific capabilities.

## Project-as-Code
```yaml
apiVersion: pod/v1alpha1
kind: Project
metadata:
  id: security-platform
  name: Security Platform
spec:
  reportsTo: atlas
  orchestrator:
    template: project-orchestrator
    version: '0.1.0'
    provider: codex
  beat:
    enabled: true
    pollingInterval: 5m
    preferWebhooks: true
  integrations:
    github:
      repositories: [organization/security-platform]
      credentialRef: github-security
    linear:
      projectId: PROJECT_ID
      credentialRef: linear-security
    slack:
      channels: [CHANNEL_ID]
      credentialRef: slack-security
  execution:
    maxConcurrentWorkers: 4
    requireReview: true
  policies:
    allowProductionDeploy: false
    allowProtectedBranchMerge: false
    allowCrossProjectAccess: false
  lifecycle:
    desiredState: active
```
This is a proposed Pod schema, not native Orca configuration. Secrets are references only. Stakeholder identities, roles, communication rules, schedules and timezone are additional schema fields.

## Provisioning
Atlas can propose a project from a GitHub repository or a manifest. Pod resolves the checkout and posts a bot offer in Atlas’s Home Chat. The macOS per-user service waits for the owner to accept the card in Orca before it registers the checkout, creates its coordinator terminal and Run, and activates the project. Reapplication preserves active resources and records partial progress. The service polls active projects, dispatches matching work and collects worker results.

## Events and messaging
Event envelope: id, version, type, source, projectId, occurredAt, receivedAt, correlationId, deduplicationKey, priority, payload. Event families: project, GitHub, Linear, Slack, task, worker, coordination, approval and health. At-least-once delivery, idempotent consumers, durable acknowledgments, bounded retries and dead-letter queue. Persist source cursors. Never assume exactly-once external side effects.

Message envelope: id, from, to, type, priority, correlationId, subject, body, requiresResponse, expiresAt. States: pending, delivered, acknowledged, resolved, expired, failed. Authorize routing and persist messages independently of active sessions. Slack is human-facing, not the authoritative agent message bus. Direct authorized project-to-project communication is allowed; Atlas handles portfolio conflicts.

## Task management
Linear/GitHub retain business objectives; Orca retains execution tasks; workers execute bounded assignments. Tasks include project, source, objective, owner, priority, acceptance criteria, dependencies, status, attempts and evidence. Pod stores references and coordination metadata, not a duplicate full task database. Support communication and research tasks as well as coding.

## Orca adapter
Desired operations: discoverCapabilities, health, provisionProject, ensureBot, invokeBot, ensureTask, dispatchWorker, ensureAutomation, getExecutionStatus, cancelExecution. These are proposed Pod interfaces, not verified Orca APIs. Discover capabilities and fail explicitly for unsupported operations. Prefer supported CLI/API, then upstream extension; avoid a fork initially.

## Gateway and MCP
HTTP endpoints under `/v1`: health; projects (list/register/get/status); events (ingest); messages (send/ack); agents/:id/inbox; dependencies; escalations; portfolio/status.
MCP tools: pod_add_project, pod_propose_project, pod_list_projects, pod_get_project, pod_publish_status, pod_send_message, pod_get_inbox, pod_ack_message, pod_create_dependency, pod_resolve_dependency, pod_escalate, pod_get_portfolio_status. Authenticate caller identity and enforce scope server-side.

## Persistence
SQLite initially, storage abstraction for PostgreSQL. Tables: projects, agents, events, event_deliveries, messages, dependencies, task_refs, worker_runs, project_status, source_cursors, provisioning_runs, audit_log. Agent memory is not authoritative state. Preserve ownership and delivery state in structured records.

## Repository and stack
TypeScript, Node.js LTS, pnpm workspaces, Fastify, Zod, SQLite, Commander, MCP, Vitest, Pino, OpenTelemetry. Local-first deployment; optional containers.
```
pod/
  apps/{cli,gateway,beat,mcp}/
  packages/{core,schemas,storage,events,messaging,provisioning,policy,orca-adapter,integrations}/
  agents/atlas/
  agents/templates/{orchestrator,beat,workers}/
  skills/
  projects/examples/
  policies/
  migrations/
  tests/{unit,integration,e2e}/
  docs/
  AGENTS.md
  README.md
  package.json
  pnpm-workspace.yaml
  tsconfig.json
```

## CLI
Commands include `pod up`, `pod down`, `pod doctor`, `pod atlas deploy`, `pod project create NAME`, `pod project plan NAME`, `pod project deploy NAME`, `pod projects list`, `pod status`, `pod project status NAME`, `pod agents list`, `pod events tail`, `pod messages list`, `pod project pause|resume|reconcile|upgrade|archive NAME`. Support JSON output, noninteractive operation, dry runs and meaningful exit codes.

## Security
Authenticated agent identities, scoped credentials, authorization enforced outside prompts, approval gates, concurrency and execution budgets, append-only protected audit records and secret redaction. Beat read-only; workers limited to assigned scope; orchestrators manage project tasks and approved routine communication; Atlas coordinates the portfolio and proposes projects. The owner accepts new project bot cards in Orca. Future approval gates cover external commitments, restricted cross-project access, protected branch merges and production deployments. Treat external content as untrusted data. Worktrees are not security boundaries; use separate execution environments and credentials where required.

## Reliability targets
Provision within five minutes after prerequisites; webhook ingestion under five seconds under normal load; polling fallback five minutes; status freshness fifteen minutes. Recover pending events and messages after restart. Detect worker failures and retry according to policy. Monitor queue depth, event latency, heartbeat freshness, integration errors, worker health and provisioning failures. Targets are unmeasured.

## POC acceptance criteria
- [ ] Atlas discovers two projects automatically.
- [ ] Both projects provision from one reusable template with independent orchestrators and logical Beats.
- [x] Beat detects an issue and emits a normalized event.
- [x] Orchestrator creates a native Orca task, dispatches a worker and receives evidence of completion.
- [ ] Projects exchange durable messages and resolve a cross-project dependency.
- [ ] Atlas produces a consolidated briefing.
- [ ] Unauthorized cross-project access is rejected.
- [ ] Pending messages survive restart.
- [x] Reapplying a manifest creates no duplicate resources.
- [ ] Pausing one project does not affect another.
- [ ] Third project provisions through the same workflow.

## Roadmap
0. Inspect Orca source and supported interfaces; produce verified capability matrix.
1. Initialize monorepo, schemas, database, CLI, gateway and templates.
2. Implement manifest reconciliation, registry and adapter.
3. Implement Beat and GitHub/Linear/Slack integrations.
4. Implement durable messaging, dependencies, status aggregation and MCP.
5. Integrate native tasks, workers, approval gates and audit.
6. Validate recovery, isolation, performance and upgrades.

## Open questions / blockers
The Pod manifest was deployed and reapplied on the local Orca runtime. Beat detected the [live GitHub issue](https://github.com/mr-j90/Pod/issues/1), and the project Run dispatched Codex and recorded its completion report. Orca's CLI bot creation requires owner acceptance in the app. Dormant bot invocation, automation provisioning, execution event subscriptions, credential isolation, unattended hosting, and template upgrades still need verification. The stack and schema choices above are proposed defaults.
