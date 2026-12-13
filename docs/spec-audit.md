# Pod POC acceptance audit

Audited `79cb9cf` on `spec-completion-status-check` in the `milkfish` worktree. `main` and `origin/main` pointed to the same commit. The audit covers the 11 criteria in `SPEC.md:106–117`.

- **MET** means an automated test or a reproduced command demonstrated the criterion at the POC boundary described below.
- **PARTIAL** means a working piece exists and an acceptance behavior remains missing.
- **NOT MET** means the requested output or workflow is absent.

## Verdicts

| # | Criterion | Verdict | Evidence and verification |
| --- | --- | --- | --- |
| 1 | Atlas discovers two projects automatically | PARTIAL | The registry and Orca inventory can list projects. Atlas's HTTP/MCP discovery is filtered by a static per-project list in the gateway config. The gateway test seeds two projects and preconfigures Atlas for one. No test demonstrates automatic enrollment or discovery by Atlas. `src/cli.ts:59,99`, `src/orca.ts:137–146`, `src/gateway.ts:15–24,50–52,83–91`, `src/gateway.test.ts:13–23,32–49`, `src/orca.test.ts:47–53`. |
| 2 | Both projects provision from one reusable template with independent orchestrators and logical Beats | PARTIAL | Both manifests name the same template and version, which manifest parsing checks for presence. Deployment never resolves those fields. The Orca adapter keys the coordinator terminal and Run by project, and Beat keys its schedule and cursor by project and source. The deployment fixture returns the same resource IDs for every project and the scheduler test exercises per-project polling separately. No test proves two template-based deployments with distinct orchestrators and Beat state. `projects/pod.yaml:7–16`, `projects/examples/example.yaml:7–15`, `src/core.ts:18–20`, `src/orchestrator.ts:35–53`, `src/orca.ts:211–239`, `src/scheduler.ts:8–29`, `tests/orchestrator.test.ts:16–30,75–89`, `tests/scheduler.test.ts:5–24`. |
| 3 | Beat detects an issue and emits a normalized event | PARTIAL | GitHub polling normalizes the issue payload and Beat persists a deduplicated, project-scoped row. The row lacks five fields defined by the event envelope in `SPEC.md:59` (`version`, `type`, `correlationId`, `deduplicationKey`, and `priority`). A local smoke check ran a GitHub fixture through the real poller and scheduler and confirmed the stored row shape. The polling, scheduler, and store tests cover detection, ingestion and deduplication. No test asserts the full envelope. `src/beat.ts:53–65`, `src/scheduler.ts:26–30`, `src/store.ts:11,39–40,182–195`, `src/beat.test.ts:7–20`, `tests/scheduler.test.ts:13–23`, `tests/store.test.ts:36–45`. |
| 4 | Orchestrator creates a native Orca task, dispatches a worker and receives completion evidence | MET | The orchestration test covers the event, task, dispatch and persisted evidence through a fake adapter. Its issue-order assertion is intermittent. Read-only inspection of the live Orca Run confirmed a completed native task, a matching dispatch and a successful worker report for `GitHub mr-j90/Pod#1`. `src/cli.ts:76–78`, `src/orchestrator.ts:60–71,95–110`, `src/orca.ts:243–245,277–316`, `tests/orchestrator.test.ts:128–146`, `SPEC.md:129`. |
| 5 | Projects exchange durable messages and resolve a cross-project dependency | PARTIAL | Two project principals can use authenticated messaging and acknowledge messages. Dependency create, list and resolve exist through the trusted operator CLI. The gateway/MCP has no dependency actions. Separate CLI processes exchanged messages in both directions and resolved a dependency in a temporary database. No automated test follows the two project identities through both the exchange and resolution. `src/gateway.ts:50–58,63–80,93–96`, `src/cli.ts:105–118`, `src/store.ts:129–139,163–176,255–261`, `src/gateway.test.ts:53–61`, `tests/store.test.ts:13–26`. |
| 6 | Atlas produces a consolidated briefing | NOT MET | `pod status` prints raw projects and dependencies for the trusted operator. Atlas can read scoped project summaries over HTTP/MCP, but the app exposes no Atlas briefing operation. No briefing test exists. `src/cli.ts:46,99–104`, `src/gateway.ts:50–52,83–98`, `src/gateway.test.ts:32–49`. |
| 7 | Unauthorized cross-project access is rejected | MET | The test rejects another project's metadata and inbox over HTTP, rejects a cross-project MCP read, rejects spoofed message senders and wrong-recipient acknowledgments, and verifies permitted operations. The store test rejects messaging when one manifest disallows access. This verifies the shipped Pod agent boundary, which is the authenticated gateway/MCP. The operator CLI and OS-level credential isolation have different trust boundaries. `src/gateway.ts:17–20,38–56,63–96`, `src/store.ts:129–136,156–161`, `src/cli.ts:46`, `src/gateway.test.ts:30–60,69–76`, `tests/store.test.ts:13–22`, `README.md:54–75`. |
| 8 | Pending messages survive restart | MET | The store test writes a pending message, closes and reopens the file-backed SQLite database, then finds and acknowledges it. The audit also sent and read a pending message in separate CLI processes. `src/store.ts:30–36,125–139,156–161`, `tests/store.test.ts:9–26`. |
| 9 | Reapplying a manifest creates no duplicate resources | MET | Re-registering the same manifest preserves the project row. The deploy test reapplies a successfully deployed, unchanged manifest and checks the same provisioning run and resource IDs, exactly one provisioning run, and zero additional adapter calls. The prior live reapply is recorded in the spec. The verified scope is reapplication after success. `src/store.ts:54–62,82–108`, `src/orchestrator.ts:35–53`, `tests/store.test.ts:9–14`, `tests/orchestrator.test.ts:75–89`, `SPEC.md:129`. |
| 10 | Pausing one project does not affect another | MET | The scheduler test proves another project's polling continues. A smoke check deployed two fixtures, used the actual `project pause` CLI for one, and verified that only the other project polled, recorded an event and dispatched a worker. The GitHub and Orca boundaries were stubbed. The documented pause scope covers future polling and dispatch. `src/cli.ts:101–103`, `src/store.ts:64–77,182–189,199–205`, `src/scheduler.ts:8–29`, `src/orchestrator.ts:74–86`, `tests/scheduler.test.ts:5–24`, `README.md:79`. |
| 11 | A third project provisions through the same workflow | PARTIAL | Deployment is parameterized by project ID, manifest and checkout. The current fixtures have one successful deployment at a time and there is no reusable template resolver or three-project deployment proof. `src/cli.ts:70–74`, `src/orchestrator.ts:35–53`, `src/orca.ts:202–240`, `tests/orchestrator.test.ts:6–43,75–89`. |

Criterion 3 is checked in `SPEC.md:109`. The issue payload is normalized today. The partial verdict uses the event envelope defined in `SPEC.md:59` as the acceptance contract. Criteria 4 and 9 remain met.

## Verification

| Command | Result |
| --- | --- |
| `bun install --frozen-lockfile` | Succeeded with Bun 1.4.4. The initial test and typecheck invocations encountered missing dependencies. |
| `bun test` | First run after install exited 0 with 22 passed, 0 failed and 128 assertions across 7 files. Across 12 runs after install, 10 passed and 2 failed on the same dispatch-order assertion. |
| `bun run typecheck` | Exit 0. `tsc --noEmit` checked the `src/**/*.ts` files included by `tsconfig.json:11`. |

The failing runs dispatched issue 2 first, where the test expects issue 1. Ingestion stamps `receivedAt` with millisecond precision. Equal receipt timestamps are sorted by random event ID, and dispatch consumes issues in that resulting insertion order with one slot available. This affects the test's ordering assumption. The native Orca receipt independently verifies completion. `src/store.ts:182–195`, `src/orchestrator.ts:87–96`, `tests/orchestrator.test.ts:133–138`.

### Native Orca task evidence for criterion 4

Local Orca 1.4.309 reported the provisioning, task, dispatch and status adapter capabilities. The following read-only commands reproduced the existing receipt on the host that owns the Run.

```sh
orca orchestration run-list --environment local --json --full --limit 100
orca orchestration task-list --run run_ee00963046ab --environment local --json --full
orca orchestration worker-show --dispatch ctx_12d596aac45c --environment local --json --full
```

The Run objective was `Pod project pod (mr-j90/pod)`. Task `task_11f462de4349` was completed on December 13, 2026 at 17:38 UTC. Its result reported `provenance: pod_worker_report`, `outcome: succeeded`, a summary, and dispatch `ctx_12d596aac45c`. The dispatch referenced the same task and Run. This inspection reused the recorded Run.

### Local pause smoke check for criterion 10

Run from the repository root after installing dependencies. This uses a temporary SQLite file, the real pause command, and simulated GitHub and Orca responses.

```sh
bun run - <<'TS'
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrcaAdapter } from "./src/orca";
import { dispatchIssues, deployProject } from "./src/orchestrator";
import { tick } from "./src/scheduler";
import { Store } from "./src/store";

const dir = mkdtempSync(join(tmpdir(), "pod-pause-audit-"));
const db = join(dir, "pod.sqlite");
const store = new Store(db);
const calls: string[] = [];
const adapter = {
  async discoverCapabilities() {
    return { adapter: { provisionProject: true, ensureTask: true, dispatchWorker: true } };
  },
  async provisionProject({ projectId }: { projectId: string }) {
    return { repoId: projectId, runId: projectId, caller: projectId };
  },
  async ensureTask({ runId }: { runId: string }) {
    calls.push(runId);
    return `task-${runId}`;
  },
  async dispatchWorker({ runId }: { runId: string }) {
    return { dispatchId: `dispatch-${runId}`, worktree: dir };
  },
} as Pick<OrcaAdapter, "discoverCapabilities" | "provisionProject" | "ensureTask" | "dispatchWorker" | "getExecutionStatus">;

try {
  for (const id of ["alpha", "beta"]) {
    const spec = {
      lifecycle: { desiredState: "active" },
      orchestrator: { provider: "codex" },
      integrations: { github: { repositories: [`org/${id}`] } },
      beat: { enabled: true, pollingInterval: "5m" },
      execution: { maxConcurrentWorkers: 1 },
    };
    store.register({ id, name: id, state: "draft", manifest: JSON.stringify({ spec }) });
    store.resolveApproval(store.requestApproval(id, "deploy"), "approved");
    await deployProject(store, adapter, id);
  }
  const child = Bun.spawnSync([process.execPath, "src/cli.ts", "project", "pause", "alpha"], {
    env: { ...process.env, POD_DB: db },
  });
  assert.equal(child.exitCode, 0, child.stderr.toString());
  assert.equal(store.project("alpha")?.state, "paused");
  assert.equal(store.project("beta")?.state, "active");

  const time = new Date("2026-12-13T12:00:00Z");
  const results = await tick(store, { now: time, poll: async () => ({
    issues: [{ sourceId: "123", number: 1, title: "Issue", state: "open", url: "https://example.com/issue", updatedAt: time.toISOString() }],
    cursor: time.toISOString(),
  }) });
  assert.deepEqual(results.map(result => result.projectId), ["beta"]);
  assert.equal(store.events("alpha").length, 0);
  assert.equal(store.events("beta").length, 1);
  await assert.rejects(dispatchIssues(store, adapter, "alpha"), /requires an active deployment/);
  assert.equal((await dispatchIssues(store, adapter, "beta"))[0]?.state, "running");
  assert.deepEqual(calls, ["beta"]);
  console.log("Pause isolation verified: only beta polled, ingested an issue, and dispatched a worker.");
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
TS
```

## Stack and repository layout

| Proposed in `SPEC.md:76–95` | Current checkout |
| --- | --- |
| Node.js LTS, pnpm workspaces, layered `apps/` and `packages/` | One Bun/TypeScript package with a `bun.lock`, CLI entry point and shared modules under `src/`. `package.json:1–19`, `src/cli.ts:1–9`, `README.md:83–90`. |
| Fastify and Commander | `Bun.serve` provides loopback HTTP. The CLI parses `process.argv` directly. `src/gateway.ts:27–42`, `src/cli.ts:11–14,47–66`. |
| Zod schemas, SQLite migrations and a storage abstraction | Manifests use `Bun.YAML` with handwritten validation. The MCP tool schemas use Zod. The single store uses `bun:sqlite` with inline schema setup and migrations. `src/core.ts:12–28`, `src/gateway.ts:1–3,50–56`, `src/store.ts:1,28–48`. |
| Dedicated MCP app and Vitest suites split by test tier | The official MCP SDK serves `/mcp` through the gateway. `bun:test` suites live beside source and in `tests/`. `src/gateway.ts:1–3,43–61`, `src/beat.test.ts:1–2`, `tests/orchestrator.test.ts:1–4`. |
| Pino, OpenTelemetry, separate agent templates, policies and migrations directories | The current implementation uses JSON CLI output and an SQLite audit log. Policy checks and migrations are in source. No committed agent template or Atlas runtime exists. `package.json:11–19`, `src/cli.ts:46–48`, `src/store.ts:34–51,263–266`, `src/orchestrator.ts:35–53`. |

Update `SPEC.md` to record the actual Bun stack, current layout and supported CLI/gateway surface. Label future interfaces and architecture as proposals. Replace the stale checkout path at `SPEC.md:3` with a repository-relative reference. The documentation update is tracked separately from the acceptance gaps. [GitHub issue #10](https://github.com/mr-j90/Pod/issues/10)

## GitHub issues and suggested order

| Order | Criteria | Draft and title | GitHub issue | Dependencies |
| --- | --- | --- | --- | --- |
| 1 | 2, 11 | [02-reusable-project-provisioning.md](spec-issues/02-reusable-project-provisioning.md) · `[spec] Provision projects from one versioned template` | [#5](https://github.com/mr-j90/Pod/issues/5) | None. |
| 2 | 1 | [01-atlas-project-discovery.md](spec-issues/01-atlas-project-discovery.md) · `[spec] Let Atlas discover newly provisioned projects` | [#4](https://github.com/mr-j90/Pod/issues/4) | #5 supplies persisted bot identities and the live deployments. |
| 3 | 3 | [03-normalized-beat-events.md](spec-issues/03-normalized-beat-events.md) · `[spec] Emit the normalized event envelope for GitHub issues` | [#6](https://github.com/mr-j90/Pod/issues/6) | None. |
| 4 | 5 | [05-project-dependency-exchange.md](spec-issues/05-project-dependency-exchange.md) · `[spec] Let project identities resolve a cross-project dependency` | [#7](https://github.com/mr-j90/Pod/issues/7) | None. |
| 5 | 6 | [06-atlas-consolidated-briefing.md](spec-issues/06-atlas-consolidated-briefing.md) · `[spec] Produce a consolidated briefing for Atlas` | [#8](https://github.com/mr-j90/Pod/issues/8) | #4 supplies the authorized portfolio. |
| 6 | Dispatch test reliability | [07-deterministic-dispatch-order.md](spec-issues/07-deterministic-dispatch-order.md) · `[spec] Make issue dispatch order deterministic` | [#9](https://github.com/mr-j90/Pod/issues/9) | None. |
| 7 | Specification accuracy | [08-spec-reflects-actual-stack.md](spec-issues/08-spec-reflects-actual-stack.md) · `[spec] Update SPEC.md to describe the shipped stack and layout` | [#10](https://github.com/mr-j90/Pod/issues/10) | #4, #5, #6, #7, #8, #9. |

Criteria 2 and 11 share the template resolver, approval and deployment path. A third-project test extends the same workflow, so both acceptance checks belong in #5.

The owner confirmed that the POC requires a persistent Orca bot as each project's orchestrator identity. The live provisioning check needs the second and third GitHub repositories, approval for each manifest, and owner acceptance of the bot creation requests in the Orca app. Each deployed bot must link to its project's Run. Issue #5 covers resuming deployment after acceptance. Atlas discovers and reports each enrolled project's bot identity and state in #4 and #8. `SPEC.md:129`.
