import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { manifestHash, Store } from "../src/store";
import { serviceCycle } from "../src/service";
import { OrcaAdapter } from "../src/orca";
import { startGateway } from "../src/gateway";
import { defaultProject, readManifest } from "../src/core";
import { runCli } from "../src/cli";
import { resolveCheckout } from "../src/checkout";
import { deployProject } from "../src/orchestrator";
import { prepareCheckout } from "./fixtures/provisioning/checkout";
import * as service from "../src/service";

test("database selection preserves legacy data and honors explicit configuration", () => {
  const home = mkdtempSync(join(tmpdir(), "pod-home-"));
  const legacy = join(home, ".fleet", "fleet.sqlite");
  const current = join(home, ".pod", "pod.sqlite");
  const env = { ...process.env, HOME: home };
  delete env.POD_DB; delete env.FLEET_DB;
  const run = (extra: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [resolve("src/cli.ts"), "projects", "list"], { env: { ...env, ...extra }, encoding: "utf8" });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  };
  try {
    mkdirSync(join(home, ".fleet"));
    const store = new Store(legacy);
    store.register({ id: "legacy", name: "Legacy", manifest: "{}", state: "draft" });
    store.close();
    expect(run()[0].id).toBe("legacy");
    expect(existsSync(current)).toBe(false);
    expect(run({ FLEET_DB: join(home, "custom-fleet.sqlite") })).toEqual([]);
    expect(run({ FLEET_DB: legacy, POD_DB: join(home, "custom-pod.sqlite") })).toEqual([]);
    const newStore = new Store(current); newStore.close();
    expect(run()).toEqual([]);
    rmSync(current);
    expect(run()[0].id).toBe("legacy");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("new and legacy manifest versions are accepted", () => {
  const dir = mkdtempSync(join(tmpdir(), "pod-manifest-"));
  try {
    const manifest = readFileSync(resolve("projects/examples/example.yaml"), "utf8");
    for (const version of ["pod/v1alpha1", "fleet/v1alpha1"]) {
      const path = join(dir, "project.yaml");
      writeFileSync(path, manifest.replace(/(?:pod|fleet)\/v1alpha1/, version));
      expect(readManifest(path).id).toBeTruthy();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an upgraded project with a legacy reserved selector can show status and register a repair", () => {
  const dir = mkdtempSync(join(tmpdir(), "pod-legacy-selector-"));
  const path = join(dir, "pod.sqlite"), manifestPath = join(dir, "project.json");
  let store: Store | undefined;
  try {
    const project = defaultProject("org/repo");
    const manifest = JSON.parse(project.manifest);
    const selector = { labels: ["pod:lane:billing"] };
    manifest.spec.orchestrators = [{ name: "api", match: selector }];
    const legacy = JSON.stringify(manifest);
    const old = new Database(path);
    try {
      old.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, manifest TEXT NOT NULL, state TEXT NOT NULL);
        CREATE TABLE provisioning_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, manifest_hash TEXT NOT NULL,
          state TEXT NOT NULL, resources TEXT NOT NULL, error TEXT, owner INTEGER NOT NULL, updated_at TEXT NOT NULL, approval_id TEXT);
        PRAGMA user_version = 2`);
      old.query("INSERT INTO projects VALUES (?, ?, ?, 'active')").run(project.id, project.name, legacy);
      const lane = (name: string) => ({ repoId: "repo", caller: "coordinator", runId: name, bot: { name, id: name, state: "active", runId: name } });
      old.query("INSERT INTO provisioning_runs VALUES ('legacy', ?, ?, 'active', ?, NULL, ?, ?, NULL)").run(project.id,
        manifestHash(legacy), JSON.stringify({ ...lane("default"), lanes: { api: lane("api") } }), process.pid, new Date().toISOString());
    } finally { old.close(); }
    store = new Store(path, { migrate: true });
    const cli = (...args: string[]) => {
      const result = spawnSync(process.execPath, [resolve("src/cli.ts"), ...args], { env: { ...process.env, HOME: dir, POD_DB: path }, encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr);
      return JSON.parse(result.stdout);
    };
    expect(cli("project", "status", project.id).lanes[1]).toMatchObject({ name: "api", state: "active", runId: "api" });
    selector.labels = ["billing"];
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(cli("project", "register", manifestPath)).toMatchObject({ id: project.id, state: "active" });
    expect(JSON.parse(store.project(project.id)!.manifest).spec.orchestrators[0].match.labels).toEqual(["billing"]);
    expect(cli("project", "status", project.id).lanes[1]).toMatchObject({ name: "api", state: "active", runId: "api" });
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the service upgrades signed Pod and Atlas deployments without redeploying either", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pod-atlas-migration-"));
  const path = join(dir, "state.sqlite"), config = join(dir, "gateway.json");
  const project = readManifest(resolve("projects/pod.yaml"));
  const hash = manifestHash(project.manifest);
  const timestamp = "2026-12-13T12:00:00.000Z";
  const atlasId = "ea8eadd6-signed-atlas";
  const resources = { repoId: "repo-pod", repoPath: "/checkout", caller: "coordinator", runId: "run_ee00963046ab",
    bot: { id: "pod-pod-id", name: "pod-pod", state: "active", runId: "run_ee00963046ab" } };
  const token = "x".repeat(43);
  writeFileSync(config, JSON.stringify({ principals: [] }), { mode: 0o600 });
  writeFileSync(`${path}.atlas-token`, token, { mode: 0o600 });
  const server = startGateway(config, 0, { database: path });
  let store: Store | undefined;
  try {
    const legacy = new Database(path);
    try {
      legacy.exec(`PRAGMA foreign_keys = ON;
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, manifest TEXT NOT NULL, state TEXT NOT NULL);
        CREATE TABLE approvals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), action TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, manifest_hash TEXT, repo_path TEXT, checkout_identity TEXT, signature TEXT);
        CREATE TABLE provisioning_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), manifest_hash TEXT NOT NULL, approval_id TEXT NOT NULL REFERENCES approvals(id), state TEXT NOT NULL, resources TEXT NOT NULL, error TEXT, owner INTEGER NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE atlas_approvals (id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at TEXT NOT NULL, signature TEXT);
        CREATE TABLE atlas_deployment (singleton INTEGER PRIMARY KEY CHECK(singleton=1), approval_id TEXT NOT NULL REFERENCES atlas_approvals(id), state TEXT NOT NULL, mcp_url TEXT NOT NULL, bot TEXT, error TEXT, owner INTEGER);
        CREATE TABLE events (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL, source_id TEXT NOT NULL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(project_id, source, source_id, occurred_at));
        CREATE TABLE task_refs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), event_id TEXT NOT NULL REFERENCES events(id), source TEXT NOT NULL, source_id TEXT NOT NULL, task_id TEXT UNIQUE, UNIQUE(project_id, source, source_id));
        CREATE TABLE worker_runs (id TEXT PRIMARY KEY, task_ref_id TEXT NOT NULL UNIQUE REFERENCES task_refs(id), run_id TEXT NOT NULL, dispatch_id TEXT UNIQUE, state TEXT NOT NULL, worktree TEXT, evidence TEXT);`);
      legacy.query("INSERT INTO projects VALUES ('pod', 'Pod', ?, 'active')").run(project.manifest);
      legacy.query("INSERT INTO approvals VALUES ('approved-pod', 'pod', 'deploy', 'approved', ?, ?, '/checkout', '1:42', 'legacy-project-signature')").run(timestamp, hash);
      legacy.query("INSERT INTO provisioning_runs VALUES ('provision-pod', 'pod', ?, 'approved-pod', 'active', ?, NULL, 1, ?)").run(hash, JSON.stringify(resources), timestamp);
      legacy.query("INSERT INTO atlas_approvals VALUES ('approved-atlas', 'approved', ?, 'legacy-atlas-signature')").run(timestamp);
      legacy.query("INSERT INTO atlas_deployment VALUES (1, 'approved-atlas', 'active', ?, ?, NULL, NULL)").run(
        `http://127.0.0.1:${server.port}/mcp`, JSON.stringify({ id: atlasId, name: "Atlas", state: "active" }));
      legacy.query("INSERT INTO events VALUES ('event-legacy', 'pod', 'github:mr-j90/Pod', '42', ?, ?, '{}')").run(timestamp, timestamp);
      legacy.query("INSERT INTO events VALUES ('event-prelaunch', 'pod', 'github:mr-j90/Pod', '43', ?, ?, '{}')").run(timestamp, timestamp);
      legacy.exec(`INSERT INTO task_refs VALUES ('ref-legacy', 'pod', 'event-legacy', 'github:mr-j90/Pod', '42', 'task-legacy');
        INSERT INTO worker_runs VALUES ('worker-legacy', 'ref-legacy', 'run_ee00963046ab', 'dispatch-legacy', 'running', '/checkout', NULL);
        INSERT INTO task_refs VALUES ('ref-prelaunch', 'pod', 'event-prelaunch', 'github:mr-j90/Pod', '43', NULL);
        INSERT INTO worker_runs VALUES ('worker-prelaunch', 'ref-prelaunch', 'run_ee00963046ab', NULL, 'starting', NULL, NULL);`);
    } finally { legacy.close(); }
    store = new Store(path, { migrate: true });
    expect(store.db.query("SELECT launch_pending FROM worker_runs WHERE id='worker-prelaunch'").get()).toEqual({ launch_pending: 0 });
    // An earlier migration could have set the launch bit even without a native task.
    store.db.exec("UPDATE worker_runs SET launch_pending=1 WHERE id='worker-prelaunch'");
    const calls: string[] = [];
    let tool = `/old/bun /old/Pod/src/cli.ts atlas mcp ${path}`;
    const encode = (result: object) => JSON.stringify({ ok: true, result });
    const checkout = resolveCheckout(prepareCheckout(join(dir, "pod"), "mr-j90/Pod"));
    const orca = new OrcaAdapter(async () => encode({ app: { running: true }, runtime: { state: "ready", reachable: true,
      capabilities: ["orchestration.contract.v1", "project-host-setup.v1", "worktree.create-idempotency.v1"] } }), undefined, undefined, async args => {
      const command = args.slice(0, 2).join(" ");
      if (command === "bot tools") {
        expect(args).toContain(atlasId);
        calls.push(args[2]?.startsWith("--") ? command : `${command} ${args[2]}`);
        if (args[2] === "rm") { tool = ""; return encode({ removed: "pod" }); }
        if (args[2] === "add") { tool = args[3]!; return encode({ tool: { detail: tool } }); }
        return encode({ own: [{ name: "pod", detail: tool }] });
      }
      calls.push(command);
      if (command === "bot list") return encode({ bots: [resources.bot] });
      if (command === "repo list") return encode({ repos: [{ id: resources.repoId, path: checkout.path }] });
      if (command === "terminal list") return encode({
        terminals: [{ handle: resources.caller, tabId: "original-tab" }],
        visualLayouts: [{ root: { tabs: [{ tabId: "original-tab", title: "Pod: pod" }] } }],
      });
      if (command === "orchestration run-list") return encode({ runs: [{
        id: resources.runId, objective: "Pod project pod (mr-j90/pod)", coordinator_handle: resources.caller,
      }] });
      expect(command).toBe("orchestration task-create");
      expect(args).toContain("run_ee00963046ab");
      return encode({ task: { id: "task-new" } });
    });
    orca.dispatchWorker = async (project, taskId) => {
      expect(project.caller).toBe("coordinator");
      return { dispatchId: `dispatch-${taskId}`, worktree: "/fake-worktree" };
    };
    orca.getExecutionStatus = async worker => ({ state: "succeeded", evidence: { kind: "worker_report", report: worker.dispatchId } });
    await serviceCycle(store, orca, { now: new Date(timestamp), poll: async ({ owner, repo }) => {
      expect(`${owner}/${repo}`).toBe("mr-j90/pod");
      return { issues: [{ sourceId: "99", number: 99, title: "[pod-e2e] New issue", state: "open", updatedAt: timestamp, url: "https://github.com/mr-j90/Pod/issues/99" }] };
    } }, true);
    await serviceCycle(store, orca, { now: new Date(timestamp), poll: async () => { throw new Error("Beat should wait for the next interval"); } });
    expect(store.activeAtlas()?.bot.id).toBe(atlasId);
    expect(store.provisioningRuns("pod")).toEqual([expect.objectContaining({ id: "provision-pod", state: "active", approvalId: "approved-pod", resources: JSON.stringify(resources) })]);
    expect(store.workers("pod").map(worker => [worker.dispatchId, worker.lane, worker.runId, worker.state])).toEqual([
      ["dispatch-legacy", "default", "run_ee00963046ab", "succeeded"], [null, "default", "run_ee00963046ab", "failed"],
      ["dispatch-task-new", "default", "run_ee00963046ab", "succeeded"],
    ]);
    expect(store.workers("pod")[1]?.evidence).toContain("before launch");
    const status = spawnSync(process.execPath, [resolve("src/cli.ts"), "project", "status", "pod"], {
      env: { ...process.env, HOME: dir, POD_DB: path }, encoding: "utf8",
    });
    expect(status.status).toBe(0);
    expect(JSON.parse(status.stdout).lanes).toEqual([expect.objectContaining({
      name: "default", state: "active", bot: { name: "pod-pod", id: "pod-pod-id", state: "active" }, runId: "run_ee00963046ab", workerCount: 3,
    })]);
    const previous = process.env.POD_DB;
    process.env.POD_DB = path;
    const health = spyOn(service, "serviceStatus").mockResolvedValue({ loaded: true, running: true, healthy: true, url: "", log: "" });
    const output = spyOn(process.stdout, "write").mockReturnValue(true);
    let summary: string;
    try {
      await runCli(["status"]);
      summary = String(output.mock.calls[0]?.[0]);
    } finally {
      output.mockRestore(); health.mockRestore();
      if (previous === undefined) delete process.env.POD_DB; else process.env.POD_DB = previous;
    }
    expect(JSON.parse(summary)).toMatchObject({
      atlas: { state: "active", bot: { id: atlasId } },
      projects: [{ id: "pod", lanes: JSON.parse(status.stdout).lanes }],
    });
    expect(calls).toEqual(["bot tools", "bot tools rm", "bot tools add", "orchestration task-create"]);
    expect(tool).toContain(resolve("src/cli.ts"));
    const portfolio = await fetch(`http://127.0.0.1:${server.port}/v1/portfolio/status`, { headers: { Authorization: `Bearer ${token}` } });
    expect(await portfolio.json()).toMatchObject({ projects: [{ id: "pod", state: "active", bot: { id: "pod-pod-id" }, workerStatus: { succeeded: 2, failed: 1 } }] });
    expect(store.db.query("SELECT a.signature FROM provisioning_runs p JOIN approvals a ON a.id=p.approval_id").get()).toEqual({ signature: "legacy-project-signature" });
    expect(store.db.query("SELECT a.signature FROM atlas_deployment d JOIN atlas_approvals a ON a.id=d.approval_id").get()).toEqual({ signature: "legacy-atlas-signature" });
    expect(store.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    const registrationId = store.project("pod")?.registrationId;
    expect(registrationId).toMatch(/^[\da-f-]{36}$/);
    const interrupted = { ...resources, repoPath: checkout.path, checkoutIdentity: checkout.identity,
      bot: { ...resources.bot, state: "accepted" } };
    store.db.query("UPDATE provisioning_runs SET resources=?, state='degraded' WHERE id='provision-pod'").run(JSON.stringify(interrupted));
    store.db.query("UPDATE projects SET state='degraded' WHERE id='pod'").run();
    await deployProject(store, orca, "pod", { reconcile: true });
    expect(calls.slice(4)).toEqual(["bot list", "repo list", "terminal list", "orchestration run-list"]);
    expect(JSON.parse(store.latestProvisioning("pod")!.resources)).toMatchObject({
      caller: resources.caller, runId: resources.runId, bot: resources.bot,
    });
    expect(store.project("pod")).toMatchObject({ registrationId, state: "active" });
  } finally { await server.stop(true); store?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the event envelope is readable for rows created before its metadata was stored", () => {
  const dir = mkdtempSync(join(tmpdir(), "pod-events-"));
  const path = join(dir, "state.sqlite");
  const projectId = "legacy", source = "github:org/repo";
  const occurredAt = "2026-01-01T00:00:00.000Z", receivedAt = "2026-01-01T00:05:00.000Z";
  const payload = { sourceId: "42", number: 7, title: "Example", state: "open", url: "https://github.com/org/repo/issues/7", updatedAt: occurredAt };
  try {
    const legacy = new Database(path);
    try {
      legacy.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, manifest TEXT NOT NULL, state TEXT NOT NULL);
        CREATE TABLE events (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL,
          source_id TEXT NOT NULL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL,
          UNIQUE(project_id, source, source_id, occurred_at));`);
      legacy.query("INSERT INTO projects VALUES (?, 'Legacy', '{}', 'active')").run(projectId);
      legacy.query("INSERT INTO events VALUES ('event-42', ?, ?, ?, ?, ?, ?)").run(projectId, source, payload.sourceId, occurredAt, receivedAt, JSON.stringify(payload));
    } finally { legacy.close(); }

    const store = new Store(path, { migrate: true });
    try {
      store.ingestIssues(projectId, source, [payload], occurredAt);
      expect(store.events()).toEqual([{
        id: "event-42", version: 1, type: "github.issue", source, projectId, sourceId: payload.sourceId,
        occurredAt, receivedAt, correlationId: JSON.stringify([projectId, source, payload.sourceId]),
        deduplicationKey: JSON.stringify([projectId, source, payload.sourceId, occurredAt]), priority: "normal", payload,
      }]);
      const [first] = store.events();
      const withLabels = { ...payload, labels: ["api"] };
      store.ingestIssues(projectId, source, [withLabels], occurredAt);
      expect(store.events()).toEqual([{ ...first, payload: withLabels }]);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
