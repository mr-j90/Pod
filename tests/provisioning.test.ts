import { expect, spyOn, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startGateway } from "../src/gateway";
import { OrcaAdapter, OrcaAdapterError, workerReport } from "../src/orca";
import { serviceCycle, serviceSettings, serviceStatus } from "../src/service";
import * as service from "../src/service";
import { runCli } from "../src/cli";
import { Store } from "../src/store";
import { parseManifest, readManifest } from "../src/core";
import { deployProject, dispatchIssues, syncWorkers } from "../src/orchestrator";
import type { OrcaFixture } from "./fixtures/provisioning/orca";
import { prepareCheckout } from "./fixtures/provisioning/checkout";

const fixtures = resolve(import.meta.dir, "fixtures/provisioning");
const cli = resolve(import.meta.dir, "../src/cli.ts");
const fakeOrca = join(fixtures, "orca.ts");
const noIssues = { poll: async () => ({ issues: [] }) };
const apiLane = { name: "api", match: { labels: ["api"] }, maxConcurrentWorkers: 1, model: "api-model" };
const webLane = { name: "web", match: { titlePrefix: "[web]" } };

function laneManifest(orchestrators: unknown[], { limit, defaultLane = true }: { limit?: number; defaultLane?: boolean } = {}) {
  const manifest = Bun.YAML.parse(readFileSync(join(fixtures, "alpha.yaml"), "utf8")) as { spec: Record<string, unknown> };
  Object.assign(manifest.spec, {
    orchestrator: { ...manifest.spec.orchestrator as object, model: "base-model" },
    orchestrators, defaultLane,
    execution: { requireReview: true, maxConcurrentWorkers: limit },
  });
  return manifest;
}

test("lane manifests allow ordered prefix matches and reject shared labels and duplicate names", () => {
  expect(parseManifest(laneManifest([apiLane, webLane])).id).toBe("alpha");
  expect(() => parseManifest(laneManifest([apiLane, { ...webLane, name: "api" }]))).toThrow(/duplicate.*api/i);
  expect(() => parseManifest(laneManifest([apiLane, { name: "other", match: { labels: ["API"] } }]))).toThrow(/overlap.*label.*api/i);
  expect(parseManifest(laneManifest([webLane, { name: "other", match: { titlePrefix: "[web] docs" } }])).id).toBe("alpha");
  expect(() => parseManifest(laneManifest([{ name: "empty", match: {} }]))).toThrow(/match/);
  expect(() => parseManifest(laneManifest([{ ...apiLane, maxConcurrentWorkers: 0 }]))).toThrow(/api.*maxConcurrentWorkers/);
  expect(() => parseManifest(laneManifest([apiLane], { limit: 0 }))).toThrow(/execution.maxConcurrentWorkers/);
});

test("lane focus is optional short plain text", () => {
  expect(() => parseManifest(laneManifest([apiLane, { name: "default", focus: "General maintenance" }]))).not.toThrow();
  for (const focus of [42, null, " ", "one\ntwo", "one\u0000two", "x".repeat(241)]) {
    expect(() => parseManifest(laneManifest([{ ...apiLane, focus }]))).toThrow(/api.*focus/i);
  }
});

test("lane focus reaches the Orca offer and project, portfolio, and Atlas status", async () => {
  const f = fixture();
  const config = join(f.home, "gateway.json"), token = "a".repeat(32);
  writeFileSync(config, JSON.stringify({ principals: [{ id: "atlas", role: "atlas", projects: [], discoverProjects: true, token }] }), { mode: 0o600 });
  const server = startGateway(config, 0, { database: f.db });
  try {
    const path = join(f.home, "lanes.yaml"), focus = "Billing API, Stripe webhooks, invoices";
    writeFileSync(path, JSON.stringify(laneManifest([{ ...apiLane, focus }, webLane])));
    const env = f.register("alpha", path);
    const deploy = ["project", "deploy", "alpha"];
    f.json(deploy, env);
    const offers = f.state().offers;
    expect(offers.find(offer => offer.name === "pod-alpha-api")?.does).toContain(focus);
    expect(offers.find(offer => offer.name === "pod-alpha-api")?.does).toMatch(/flag.*outside/i);
    expect(offers.find(offer => offer.name === "pod-alpha-web")?.does).not.toContain(focus);
    f.accept("pod-alpha-api");
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    await serviceCycle(f.store, orca, noIssues);
    const lanes = f.json(["project", "status", "alpha"]).lanes;
    expect(lanes.find((lane: { name: string }) => lane.name === "api")).toMatchObject({ focus, state: "active" });
    expect(lanes.find((lane: { name: string }) => lane.name === "web")).not.toHaveProperty("focus");

    const previous = process.env.POD_DB;
    process.env.POD_DB = f.db;
    const health = spyOn(service, "serviceStatus").mockResolvedValue({ loaded: false, running: false, healthy: false, url: "", log: "" });
    const output = spyOn(process.stdout, "write").mockReturnValue(true);
    let status: string;
    try {
      await runCli(["status"]);
      status = String(output.mock.calls[0]?.[0]);
    } finally {
      output.mockRestore(); health.mockRestore();
      if (previous === undefined) delete process.env.POD_DB; else process.env.POD_DB = previous;
    }
    expect(JSON.parse(status).projects[0].lanes).toEqual(lanes);

    const get = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    expect((await (await get("/v1/projects/alpha/status")).json()).lanes).toEqual(lanes);
    expect((await (await get("/v1/portfolio/status")).json()).projects[0].lanes).toEqual(lanes);

    const changed = "Invoices and refunds";
    renameFakeBot(f, "pod-alpha-api");
    writeFileSync(path, JSON.stringify(laneManifest([{ ...apiLane, focus: changed }, webLane])));
    f.json(["project", "register", path]);
    f.json(deploy, env);
    expect(f.state().offers.slice(offers.length)).toEqual([expect.objectContaining({ name: "pod-alpha-api", does: expect.stringContaining(changed) })]);
  } finally { await server.stop(true); f.close(); }
});

test("each lane requires its own card proof and uses its own Run", async () => {
  const f = fixture();
  try {
    const path = join(f.home, "lanes.yaml");
    writeFileSync(path, JSON.stringify(laneManifest([apiLane, webLane])));
    expect(f.json(["project", "plan", path])).toMatchObject({ valid: true, actions: ["register draft", "post Orca bot cards"] });
    const env = f.register("alpha", path);
    expect(f.json(["project", "deploy", "alpha", "--dry-run"], env).actions[0]).toMatch(/one .* card per new lane/i);
    const deploy = ["project", "deploy", "alpha"];
    const status = () => f.json(["project", "status", "alpha"]);
    f.save({ ...f.state(), bots: [{ id: "preexisting", name: "Unrelated", specialty: "Unrelated" }] });
    f.json(deploy, env);
    const initial = f.state();
    expect(initial.offers.map(({ name }) => name)).toEqual(["pod-alpha", "pod-alpha-api", "pod-alpha-web"]);
    expect(new Set(initial.offers.map(({ purpose }) => purpose)).size).toBe(3);
    expect(initial.runs).toEqual([]);
    f.json(deploy, env);
    expect(f.state().offers).toEqual(initial.offers);

    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    const cycle = () => serviceCycle(f.store, orca, noIssues);
    const apiProof = initial.offers[1]!.purpose, webProof = initial.offers[2]!.purpose;
    f.save({ ...initial, bots: [
      { id: "accepted-api", name: "pod-alpha-api", specialty: apiProof },
      { id: "preexisting", name: "pod-alpha-web", specialty: webProof },
      { id: "wrong-marker", name: "pod-alpha", specialty: "Unrelated marker" },
    ] });
    await cycle();
    expect(f.state().runs).toHaveLength(1);
    expect(status()).toMatchObject({ state: "active", lanes: [
      { name: "default", state: "awaiting_owner_acceptance", workerCount: 0 },
      { name: "api", state: "active", bot: { id: "accepted-api" }, runId: "run-1", workerCount: 0 },
      { name: "web", state: "awaiting_owner_acceptance", workerCount: 0 },
    ] });
    const firstRun = f.store.provisioningRuns("alpha")[0]!;
    f.store.db.query("UPDATE provisioning_runs SET state='provisioning', owner=2147483647 WHERE id=?").run(firstRun.id);
    f.store.db.query("UPDATE projects SET state='provisioning' WHERE id='alpha'").run();
    await cycle();
    expect(status().state).toBe("active");
    expect(f.state().runs).toHaveLength(1);

    f.save({ ...f.state(), bots: [f.state().bots[0]!] });
    f.accept("pod-alpha-web");
    await cycle();
    f.accept("pod-alpha");
    await cycle();
    expect(status().lanes).toEqual([
      expect.objectContaining({ name: "default", state: "active", runId: "run-3" }),
      expect.objectContaining({ name: "api", state: "active", runId: "run-1" }),
      expect.objectContaining({ name: "web", state: "active", runId: "run-2" }),
    ]);
    expect(f.state().terminals).toHaveLength(3);
    expect(f.state().repos).toHaveLength(1);
  } finally { f.close(); }
});

test("adding and removing lanes keeps the live default binding and collects retired workers", async () => {
  const f = fixture();
  const serverConfig = join(f.home, "gateway.json");
  const token = "a".repeat(32);
  writeFileSync(serverConfig, JSON.stringify({ principals: [{ id: "atlas", role: "atlas", projects: [], discoverProjects: true, token }] }), { mode: 0o600 });
  const server = startGateway(serverConfig, 0, { database: f.db });
  try {
    const initialPath = join(f.home, "initial.yaml");
    writeFileSync(initialPath, readFileSync(join(fixtures, "alpha.yaml"), "utf8").replace("provider: codex", "provider: codex\n    model: base-model"));
    const env = f.register("alpha", initialPath);
    const deploy = ["project", "deploy", "alpha"];
    f.json(deploy, env);
    f.accept("pod-alpha");
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    const finished = new Set<string>();
    let failRetired = false;
    orca.ensureTask = async (_, task) => task.title;
    orca.dispatchWorker = async (_, taskId) => ({ dispatchId: taskId, worktree: join(f.home, "worker") });
    orca.getExecutionStatus = async worker => {
      if (worker.lane === "api" && failRetired) throw new Error("Run lookup unavailable");
      return finished.has(worker.sourceId) ? { state: "succeeded", evidence: { kind: "worker_report", report: worker.runId } } : undefined;
    };
    const cycle = () => serviceCycle(f.store, orca, noIssues);
    await cycle();
    const original = f.state();
    const path = join(f.home, "lanes.yaml");
    const update = (lanes: unknown[]) => {
      writeFileSync(path, JSON.stringify(laneManifest(lanes, { limit: 2 })));
      f.json(["project", "register", path]);
    };
    const ingest = (number: number, title: string, labels: string[] = []) => {
      f.store.ingestIssues("alpha", "github:fixtures/alpha", [{ sourceId: String(number), number, title, labels, state: "open", updatedAt: "2026-01-01T00:00:00Z" }], undefined);
    };
    update([apiLane]);
    f.json(deploy, env);
    expect(f.state()).toMatchObject({ bots: original.bots, runs: original.runs, terminals: original.terminals });
    expect(f.state().offers.slice(original.offers.length)).toEqual([expect.objectContaining({ name: "pod-alpha-api" })]);
    ingest(1, "Fallback");
    ingest(2, "Waiting for API", ["api"]);
    await cycle();
    expect(f.store.workers("alpha")).toEqual([expect.objectContaining({ sourceId: "1", lane: "default", runId: "run-1" })]);
    const get = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const detail = await (await get("/v1/projects/alpha/status")).json();
    expect(detail.lanes).toEqual([
      expect.objectContaining({ name: "default", state: "active", workerCount: 1 }),
      expect.objectContaining({ name: "api", state: "awaiting_owner_acceptance", workerCount: 0 }),
    ]);
    const portfolio = await (await get("/v1/portfolio/status")).json();
    expect(portfolio.projects[0].lanes).toEqual(detail.lanes);

    f.accept("pod-alpha-api");
    await cycle();
    const withApi = f.state();
    expect(f.store.workers("alpha")[1]).toMatchObject({ sourceId: "2", lane: "api", runId: "run-2" });
    update([{ name: "default", maxConcurrentWorkers: 2 }]);
    ingest(3, "After removal", ["api"]);
    ingest(4, "Waiting for the retired worker's slot");
    failRetired = true;
    finished.add("1");
    await cycle();
    expect(f.store.workers("alpha").map(({ sourceId, state }) => [sourceId, state])).toEqual([
      ["1", "succeeded"], ["2", "running"], ["3", "running"],
    ]);
    const failure = { lane: "api", runId: "run-2", error: "Run lookup unavailable" };
    expect(f.json(["project", "status", "alpha"]).workerLookupErrors).toEqual([expect.objectContaining(failure)]);
    expect((await (await get("/v1/projects/alpha/status")).json()).workerLookupErrors).toEqual([expect.objectContaining(failure)]);
    failRetired = false;
    finished.add("2");
    await cycle();
    expect(f.store.workers("alpha").map(({ sourceId, lane, state }) => [sourceId, lane, state])).toEqual([
      ["1", "default", "succeeded"], ["2", "api", "succeeded"], ["3", "default", "running"], ["4", "default", "running"],
    ]);
    expect(f.json(["project", "status", "alpha"]).workerLookupErrors).toBeUndefined();
    f.json(deploy, env);
    expect(f.state()).toEqual(withApi);
  } finally { await server.stop(true); f.close(); }
});

test("adding a lane after changing only repository case keeps the default Run and issue reservation", async () => {
  const f = fixture();
  try {
    const path = join(f.home, "project.yaml");
    const env = { POD_ORCA_REPO_PATH: prepareCheckout(join(f.home, "alpha"), "fixture/project"), ORCA_AGENT_SESSION_ID: "existing-bot-chat" };
    const manifest = load => {
      writeFileSync(path, JSON.stringify(load));
      f.json(["project", "register", path]);
    };
    const original = laneManifest([]);
    delete original.spec.orchestrators;
    original.spec.integrations = { github: { repositories: ["fixture/project"] } };
    original.spec.execution = { maxConcurrentWorkers: 1, requireReview: true };
    manifest(original);
    f.json(["project", "deploy", "alpha"], env);
    f.accept("pod-alpha");
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    const issue = { sourceId: "123", number: 123, title: "API task", labels: ["api"], state: "open" as const,
      url: "https://github.com/fixture/project/issues/123", updatedAt: "2026-01-01T00:00:00.000Z" };
    const polls: [string, string | undefined][] = [], started: string[] = [];
    orca.ensureTask = async ({ runId }) => `task-${runId}`;
    orca.dispatchWorker = async ({ runId }, id) => {
      started.push(runId);
      return { dispatchId: id, worktree: f.home };
    };
    orca.getExecutionStatus = async () => ({ state: "succeeded", evidence: { kind: "worker_report", report: "done" } });
    const cycle = (now: string) => serviceCycle(f.store, orca, { now: new Date(now), poll: async ({ owner, repo, cursor }) => {
      polls.push([`${owner}/${repo}`, cursor]);
      return { issues: [issue], cursor: issue.updatedAt };
    } });
    await cycle("2026-01-01T00:00:00Z");
    const initialBot = f.state().bots[0]!.id;
    const revised = laneManifest([apiLane]);
    revised.spec.integrations = { github: { repositories: ["fixture/Project"] } };
    manifest(revised);
    f.json(["project", "deploy", "alpha"], env);
    expect(f.state().offers.map(offer => offer.name)).toEqual(["pod-alpha", "pod-alpha-api"]);
    f.accept("pod-alpha-api");
    await cycle("2026-01-01T00:02:00Z");
    expect(polls).toEqual([["fixture/project", undefined], ["fixture/project", issue.updatedAt]]);
    expect(started).toEqual(["run-1"]);
    expect(f.store.workers("alpha")).toEqual([expect.objectContaining({ sourceId: "123", source: "github:fixture/project", runId: "run-1" })]);
    expect(f.json(["project", "status", "alpha"]).lanes).toEqual([
      expect.objectContaining({ name: "default", bot: expect.objectContaining({ id: initialBot }), runId: "run-1", state: "active" }),
      expect.objectContaining({ name: "api", runId: "run-2", state: "active" }),
    ]);
  } finally { f.close(); }
});

test("routing and atomic reservations enforce lane and project caps across concurrent dispatches", async () => {
  const f = fixture();
  try {
    const path = join(f.home, "lanes.yaml");
    writeFileSync(path, JSON.stringify(laneManifest([apiLane, webLane], { limit: 2 })));
    f.json(["project", "deploy", "alpha"], f.register("alpha", path));
    for (const name of ["pod-alpha", "pod-alpha-api", "pod-alpha-web"]) f.accept(name);
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    await serviceCycle(f.store, orca, noIssues);
    const started: [string, string, string | undefined][] = [];
    orca.ensureTask = async ({ runId }, { title }) => {
      if (title.endsWith("#1")) await Bun.sleep(25);
      return `${title.split("#").at(-1)}:${runId}`;
    };
    orca.dispatchWorker = async ({ runId }, taskId, _, model) => {
      started.push([taskId.split(":")[0]!, runId, model]);
      return { dispatchId: taskId, worktree: join(f.home, "worker") };
    };
    let complete = false;
    orca.getExecutionStatus = async worker => complete && worker.sourceId === "1"
      ? { state: "succeeded", evidence: { kind: "worker_report", report: worker.runId } } : undefined;
    const ingest = (number: number, title: string, labels: string[], updatedAt = "2026-01-01T00:00:00Z") =>
      f.store.ingestIssues("alpha", "github:fixtures/alpha", [{ sourceId: String(number), number, title, labels, state: "open", updatedAt }], undefined);
    ingest(1, "API one", ["API"]);
    ingest(2, "API two", ["api"]);
    ingest(3, "[web] Page", []);
    ingest(4, "Fallback", []);
    const dispatch = (store = f.store) => dispatchIssues(store, orca, "alpha");
    const concurrent = new Store(f.db);
    try { await Promise.all([dispatch(), dispatch(concurrent)]); }
    finally { concurrent.close(); }
    expect(started.sort()).toEqual([["1", "run-2", "api-model"], ["3", "run-3", "base-model"]]);
    expect(f.store.workers("alpha").map(({ sourceId, lane }) => [sourceId, lane])).toEqual([["1", "api"], ["3", "web"]]);

    ingest(1, "Changed lane after dispatch", [], "2026-01-02T00:00:00Z");
    complete = true;
    await dispatch();
    expect(started).toContainEqual(["2", "run-2", "api-model"]);
    expect(f.store.workers("alpha").map(({ sourceId, lane, state }) => [sourceId, lane, state])).toEqual([
      ["1", "api", "succeeded"], ["3", "web", "running"], ["2", "api", "running"],
    ]);
  } finally { f.close(); }
});

test("a project can opt out of the default lane and leave the project cap unset", async () => {
  const f = fixture();
  try {
    const path = join(f.home, "lanes.yaml");
    writeFileSync(path, JSON.stringify(laneManifest([apiLane, webLane], { defaultLane: false })));
    f.json(["project", "deploy", "alpha"], f.register("alpha", path));
    expect(f.state().offers.map(offer => offer.name)).toEqual(["pod-alpha-api", "pod-alpha-web"]);
    for (const offer of f.state().offers) f.accept(offer.name);
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    await serviceCycle(f.store, orca, noIssues);
    orca.ensureTask = async (_, { title }) => title;
    orca.dispatchWorker = async (_, taskId) => ({ dispatchId: taskId, worktree: join(f.home, "worker") });
    const updatedAt = "2026-01-01T00:00:00Z";
    const issues = [
      { number: 1, title: "API", labels: ["api"] }, { number: 2, title: "[web] Page", labels: [] }, { number: 3, title: "No match", labels: [] },
    ].map(issue => ({ ...issue, sourceId: String(issue.number), state: "open", updatedAt }));
    f.store.ingestIssues("alpha", "github:fixtures/alpha", issues, undefined);
    const workers = await dispatchIssues(f.store, orca, "alpha");
    expect(workers.map(({ sourceId, lane }) => [sourceId, lane])).toEqual([["1", "api"], ["2", "web"]]);
  } finally { f.close(); }
});

test("the first matching lane wins with spare capacity and queued workers keep their original lane", async () => {
  const f = fixture();
  try {
    const { orca, ingest } = await activeLanes(f, [apiLane, webLane]);
    const dispatch = () => dispatchIssues(f.store, orca, "alpha");
    orca.getExecutionStatus = async () => ({ state: "succeeded", evidence: { kind: "worker_report", report: "complete" } });
    ingest(1, "[web] Both selectors match", ["api"]);
    expect(await dispatch()).toEqual([expect.objectContaining({ sourceId: "1", lane: "api", state: "running" })]);
    ingest(1, "[web] Now web only", [], "2026-01-02T00:00:00Z");
    expect(await dispatch()).toHaveLength(1);

    const start = orca.dispatchWorker;
    orca.dispatchWorker = async () => { throw new OrcaAdapterError("worker_preflight", "Codex unavailable"); };
    ingest(2, "API first", ["api"]);
    await expect(dispatch()).rejects.toThrow("Codex unavailable");
    const queued = f.store.workers("alpha")[1]!;
    expect(queued).toMatchObject({ sourceId: "2", state: "queued", lane: "api" });
    ingest(2, "[web] Now web only", [], "2026-01-02T00:00:00Z");
    orca.dispatchWorker = start;
    expect((await dispatch())[1]).toMatchObject({ id: queued.id, taskId: queued.taskId, lane: "api", state: "running" });

    const reordered = join(f.home, "reordered.yaml");
    writeFileSync(reordered, JSON.stringify(laneManifest([webLane, apiLane])));
    f.json(["project", "register", reordered]);
    ingest(3, "[web] Both selectors match", ["api"]);
    expect((await dispatch())[2]).toMatchObject({ sourceId: "3", lane: "web", state: "running" });
    ingest(4, "[web] Unknown labels");
    expect((await dispatch())[3]).toMatchObject({ sourceId: "4", lane: "web", state: "running" });
  } finally { f.close(); }
});

test("old events with unknown labels wait when a label could change the first match", async () => {
  const f = fixture();
  try {
    const { orca, ingest } = await activeLanes(f, [{ ...apiLane, maxConcurrentWorkers: 3 }, webLane]);
    const dispatch = () => dispatchIssues(f.store, orca, "alpha");
    ingest(1, "Old issue");
    ingest(2, "[web] Old issue");
    ingest(3, "Known empty labels", []);
    const task = orca.ensureTask;
    orca.ensureTask = async (binding, input) => {
      if (input.title.endsWith("#3")) {
        ingest(1, "Old issue", ["api"]);
        ingest(2, "[web] Old issue", []);
      }
      return task(binding, input);
    };
    expect(await dispatch()).toEqual([expect.objectContaining({ sourceId: "3", lane: "default" })]);
    expect((await dispatch()).map(({ sourceId, lane }) => [sourceId, lane])).toEqual([
      ["3", "default"], ["1", "api"], ["2", "web"],
    ]);

    ingest(4, "Before relabel", []);
    ingest(5, "Another API issue", ["api"]);
    const collect = orca.getExecutionStatus;
    orca.getExecutionStatus = worker => worker.sourceId === "3"
      ? Promise.resolve({ state: "succeeded", evidence: { kind: "worker_report", report: "complete" } }) : collect(worker);
    orca.ensureTask = async (binding, input) => {
      if (input.title.endsWith("#5")) ingest(4, "After relabel", ["api"], "2026-01-02T00:00:00Z");
      return task(binding, input);
    };
    // The stale event is behind #5 in this event snapshot.
    f.store.db.query("UPDATE events SET received_at='9999' WHERE source_id='4'").run();
    expect((await dispatch()).map(({ sourceId }) => sourceId)).toEqual(["3", "1", "2", "5"]);
    expect((await dispatch()).find(worker => worker.sourceId === "4")?.lane).toBe("api");
  } finally { f.close(); }
});

test.each([
  ["project", 1, ["web"]],
  ["lane", 2, ["api"]],
] as const)("an uncertain native start retains its %s slot and records a late receipt", async (_, limit, labels) => {
  const f = fixture();
  try {
    const { orca, ingest } = await activeLanes(f, [apiLane, { name: "web", match: { labels: ["web"] } }], limit);
    ingest(1, "Launching", ["api"]);
    ingest(2, "Waiting", [...labels]);
    const entered = Promise.withResolvers<void>(), receipt = Promise.withResolvers<void>();
    const start = orca.dispatchWorker;
    orca.dispatchWorker = async (...args) => {
      if (args[1].endsWith("#1")) {
        args[5]?.();
        entered.resolve();
        await receipt.promise;
      }
      return start(...args);
    };
    const pending = dispatchIssues(f.store, orca, "alpha");
    const concurrent = new Store(f.db);
    try {
      await Promise.race([entered.promise, pending]);
      const original = concurrent.workers("alpha")[0]!;
      concurrent.expireStartingWorkers(new Date(Date.now() + 11 * 60_000));
      expect(await dispatchIssues(concurrent, orca, "alpha")).toEqual([
        expect.objectContaining({ id: original.id, dispatchId: null, state: "unknown" }),
      ]);
      receipt.resolve();
      expect(await pending).toEqual([expect.objectContaining({ id: original.id, dispatchId: original.taskId, state: "running" })]);
      orca.getExecutionStatus = async worker => worker.id === original.id
        ? { state: "succeeded", evidence: { kind: "worker_report", report: "complete" } } : undefined;
      expect(await dispatchIssues(concurrent, orca, "alpha")).toHaveLength(2);
    } finally {
      receipt.resolve();
      await pending;
      concurrent.close();
    }
  } finally { f.close(); }
});

test("an expired prelaunch reservation cannot reach worker-start after its slot is released", async () => {
  const f = fixture();
  try {
    const { orca, ingest } = await activeLanes(f, [apiLane], 1);
    ingest(1, "Preparing", ["api"]);
    ingest(2, "Next", []);
    const entered = Promise.withResolvers<void>(), continuePreparing = Promise.withResolvers<void>();
    const start = orca.dispatchWorker;
    const launched: string[] = [];
    orca.dispatchWorker = async (...args) => {
      if (args[1].endsWith("#1")) {
        entered.resolve();
        await continuePreparing.promise;
      }
      args[5]?.();
      launched.push(args[1]);
      return start(...args);
    };
    const pending = dispatchIssues(f.store, orca, "alpha").catch(error => error);
    const concurrent = new Store(f.db);
    try {
      await Promise.race([entered.promise, pending]);
      concurrent.expireStartingWorkers(new Date(Date.now() + 11 * 60_000));
      expect((await dispatchIssues(concurrent, orca, "alpha")).map(({ state }) => state)).toEqual(["failed", "running"]);
      continuePreparing.resolve();
      expect(await pending).toBeInstanceOf(Error);
      expect(launched).toEqual(["GitHub fixtures/alpha#2"]);
    } finally {
      continuePreparing.resolve();
      await pending;
      concurrent.close();
    }
  } finally { f.close(); }
});

test("only continuously configured lanes with the same effective bot model retain their binding", async () => {
  const f = fixture();
  try {
    const path = join(f.home, "lanes.yaml");
    const first = laneManifest([apiLane]);
    writeFileSync(path, JSON.stringify(first));
    const env = f.register("alpha", path);
    const deploy = () => f.json(["project", "deploy", "alpha"], env);
    const register = (lanes: unknown[]) => {
      writeFileSync(path, JSON.stringify(laneManifest(lanes)));
      f.json(["project", "register", path]);
    };
    const status = () => f.json(["project", "status", "alpha"]);
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    const cycle = () => serviceCycle(f.store, orca, noIssues);
    deploy();
    f.accept("pod-alpha");
    await cycle();
    const original = f.state().offers.find(offer => offer.name === "pod-alpha-api")!;

    register([{ ...apiLane, match: { titlePrefix: "API" } }]);
    deploy();
    expect(f.state().offers.filter(offer => offer.name === "pod-alpha-api")).toEqual([original]);
    register([{ ...apiLane, model: "replacement-model" }]);
    f.accept("pod-alpha-api");
    await cycle();
    expect(status().lanes[1]).toMatchObject({ state: "card_not_posted" });
    expect(f.state().runs).toHaveLength(1);
    renameFakeBot(f, "pod-alpha-api");
    deploy();
    const replacement = f.state().offers.at(-1)!;
    expect(replacement).toMatchObject({ name: "pod-alpha-api", model: "replacement-model" });
    expect(replacement.purpose).not.toBe(original.purpose);
    f.accept("pod-alpha-api");
    await cycle();
    const previousRun = status().lanes[1].runId;
    expect(status().lanes[1].state).toBe("active");

    register([]);
    expect(status().provisioning[0].resources.lanes).toEqual({});
    register([{ ...apiLane, model: "replacement-model" }]);
    await cycle();
    expect(status().lanes[1]).toMatchObject({ state: "card_not_posted", retryCommand: "pod project deploy alpha" });
    expect(status().lanes[1].bot).toBeUndefined();
    expect(f.state().runs).toHaveLength(2);
    renameFakeBot(f, "pod-alpha-api");
    deploy();
    expect(f.state().offers.at(-1)?.purpose).not.toBe(replacement.purpose);
    f.accept("pod-alpha-api");
    await cycle();
    expect(status().lanes[1].runId).not.toBe(previousRun);
    expect(f.state().runs).toHaveLength(3);
  } finally { f.close(); }
});

test("removing a pending lane invalidates its card before the lane is re-added", async () => {
  const f = fixture();
  try {
    const path = join(f.home, "lanes.yaml");
    const write = (lanes: unknown[]) => writeFileSync(path, JSON.stringify(laneManifest(lanes)));
    write([apiLane]);
    const env = f.register("alpha", path);
    f.json(["project", "deploy", "alpha"], env);
    const oldCard = f.state().offers.at(-1)!;
    for (const lanes of [[], [apiLane]]) {
      write(lanes);
      f.json(["project", "register", path]);
    }
    f.accept("pod-alpha-api");
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    await serviceCycle(f.store, orca, noIssues);
    expect(f.state().runs).toEqual([]);
    expect(f.json(["project", "status", "alpha"]).lanes[1]).toMatchObject({ state: "card_not_posted" });
    renameFakeBot(f, "pod-alpha-api");
    f.json(["project", "deploy", "alpha"], env);
    expect(f.state().offers.at(-1)?.purpose).not.toBe(oldCard.purpose);
  } finally { f.close(); }
});

test.each(["pending", "active", "paused"] as const)("an incompatible manifest round trip retires the %s lane identity", async state => {
  const f = fixture();
  try {
    const path = join(f.home, "lanes.yaml");
    const manifest = JSON.stringify(laneManifest([apiLane], { defaultLane: false }));
    writeFileSync(path, manifest);
    const env = f.register("alpha", path);
    const deploy = ["project", "deploy", "alpha"];
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    const cycle = () => serviceCycle(f.store, orca, noIssues);
    f.json(deploy, env);
    if (state !== "pending") {
      f.accept("pod-alpha-api");
      await cycle();
      if (state === "paused") f.json(["project", "pause", "alpha"]);
    }
    const original = f.store.latestProvisioning("alpha")!;
    const oldCard = f.state().offers[0]!;
    const intermediate = laneManifest([]);
    intermediate.spec.lifecycle = { desiredState: "paused" };
    writeFileSync(path, JSON.stringify(intermediate));
    f.json(["project", "register", path]);
    expect(f.store.latestProvisioning("alpha")?.id).not.toBe(original.id);
    writeFileSync(path, manifest);
    f.json(["project", "register", path]);
    expect(f.store.latestProvisioning("alpha")?.manifestHash).toBe(original.manifestHash);
    expect(f.json(["project", "status", "alpha"]).lanes).toEqual([
      expect.objectContaining({ name: "api", state: "card_not_posted" }),
    ]);
    if (state === "pending") f.accept("pod-alpha-api");
    await cycle();
    expect(f.state().runs).toHaveLength(state === "pending" ? 0 : 1);
    renameFakeBot(f, "pod-alpha-api");
    f.json(deploy, env);
    expect(f.state().offers.at(-1)?.purpose).not.toBe(oldCard.purpose);
    f.accept("pod-alpha-api");
    await cycle();
    expect(f.state().runs).toHaveLength(state === "pending" ? 1 : 2);
  } finally { f.close(); }
});

test("a queued retry rechecks the latest event before launching", async () => {
  const f = fixture();
  try {
    const { orca, ingest } = await activeLanes(f, [{ ...apiLane, maxConcurrentWorkers: 2 }]);
    ingest(1, "First", ["api"]);
    ingest(2, "Second", ["api"]);
    const dispatch = () => dispatchIssues(f.store, orca, "alpha");
    orca.dispatchWorker = async () => { throw new OrcaAdapterError("worker_preflight", "Codex unavailable"); };
    await expect(dispatch()).rejects.toThrow("Codex unavailable");
    const second = f.store.workers("alpha")[1]!;
    expect(second.state).toBe("queued");
    const concurrent = new Store(f.db);
    try {
      const launched: string[] = [];
      orca.dispatchWorker = async (_, taskId) => {
        if (taskId.endsWith("#1")) {
          concurrent.ingestIssues("alpha", "github:fixtures/alpha", [{
            sourceId: "2", number: 2, title: "Second", labels: ["api"], state: "closed", updatedAt: "2026-01-02T00:00:00Z",
          }], undefined);
        }
        launched.push(taskId);
        return { dispatchId: taskId, worktree: f.home };
      };
      expect((await dispatch())[1]).toMatchObject({ id: second.id, state: "queued" });
      expect(launched).toEqual(["GitHub fixtures/alpha#1"]);
      ingest(2, "Reopened outside API", [], "2026-01-03T00:00:00Z");
      expect((await dispatch())[1]).toMatchObject({ id: second.id, lane: "api", state: "running" });
    } finally { concurrent.close(); }
  } finally { f.close(); }
});

test.each(["removed", "changed"] as const)("a queued preflight attempt can route fresh after its lane is %s", async edit => {
  const f = fixture();
  try {
    const { orca, ingest } = await activeLanes(f, [apiLane]);
    orca.ensureTask = async ({ runId }, { title }) => `${runId}:${title}`;
    ingest(1, "Retry this issue", ["api"]);
    const dispatch = () => dispatchIssues(f.store, orca, "alpha");
    const start = orca.dispatchWorker;
    orca.dispatchWorker = async () => { throw new OrcaAdapterError("worker_preflight", "Codex unavailable"); };
    await expect(dispatch()).rejects.toThrow("Codex unavailable");
    const [queued] = f.store.workers("alpha");
    expect(queued).toMatchObject({ state: "queued", lane: "api", runId: "run-2" });

    const path = join(f.home, "retirement.yaml");
    writeFileSync(path, JSON.stringify(laneManifest(edit === "removed" ? [] : [{ ...apiLane, model: "next-model" }])));
    f.json(["project", "register", path]);
    expect(f.store.workers("alpha")[0]).toMatchObject({ id: queued!.id, state: "failed", evidence: expect.stringMatching(/retired.*before launch/i) });
    orca.dispatchWorker = start;
    if (edit === "changed") {
      expect(await dispatch()).toHaveLength(1);
      renameFakeBot(f, "pod-alpha-api");
      f.json(["project", "deploy", "alpha"], { ORCA_AGENT_SESSION_ID: "existing-bot-chat" });
      f.accept("pod-alpha-api");
      await serviceCycle(f.store, orca, noIssues);
    }
    const workers = await dispatch();
    expect(workers).toHaveLength(2);
    expect(workers[0]).toMatchObject({ taskId: queued!.taskId, runId: "run-2", state: "failed" });
    expect(workers[1]).toMatchObject({ sourceId: "1", lane: edit === "removed" ? "default" : "api", runId: edit === "removed" ? "run-1" : "run-3", state: "running" });
  } finally { f.close(); }
});

test("a lost worker receipt recovers the dispatch by task and collects a file-only report", async () => {
  const f = fixture();
  try {
    const { ingest } = await activeLanes(f, [apiLane], 1);
    ingest(1, "The original issue", ["api"]);
    const worktree = mkdtempSync(join(f.home, "worker-"));
    const encode = (result: object) => JSON.stringify({ ok: true, result });
    const calls: string[] = [];
    let exited = false;
    const orca = new OrcaAdapter(async () => encode({ app: { running: true }, runtime: {
      state: "ready", reachable: true, capabilities: ["orchestration.contract.v1", "worktree.create-idempotency.v1"],
    } }), undefined, undefined, async args => {
      const op = args.slice(0, 2).join(" ");
      calls.push(op);
      if (op === "orchestration task-create") return encode({ task: { id: "native-task" } });
      if (op === "worktree list") return encode({ worktrees: [] });
      if (op === "worktree create") return encode({ worktree: { id: "local-worktree", path: worktree } });
      if (op === "terminal create") return encode({ terminal: { handle: "local-terminal" } });
      if (op === "terminal wait") return encode({});
      if (op === "orchestration worker-start") throw new Error("Orca receipt lost");
      if (op === "orchestration task-list") return encode({ tasks: [{ id: "native-task" }] });
      if (op === "orchestration dispatch-show") {
        expect(args.slice(2, 4)).toEqual(["--task", "native-task"]);
        return encode({ dispatch: { id: "lost-dispatch" } });
      }
      if (op === "orchestration worker-show") {
        expect(args.slice(2, 4)).toEqual(["--dispatch", "lost-dispatch"]);
        return encode({ projection: { stage: { activity: exited ? "done" : "working" }, liveness: { verdict: exited ? "exited" : "live" } },
          observation: { exactWorker: true } });
      }
      throw new Error(`Unexpected fake command ${op}`);
    });
    Object.assign(orca, { codexWorkerCommand: async () => "exec fake-codex" });
    await expect(orca.dispatchWorker({ repoId: "repo", runId: "run-2", caller: "coordinator" }, "guarded-task", "guarded", undefined, undefined,
      () => async () => { await Promise.resolve(); throw new Error("Worker reservation was released before launch"); })).rejects.toThrow("released before launch");
    expect(calls).not.toContain("orchestration worker-start");
    await expect(dispatchIssues(f.store, orca, "alpha")).rejects.toThrow("failed without a receipt");
    const [unknown] = f.store.workers("alpha");
    expect(unknown).toMatchObject({ state: "unknown", taskId: "native-task", dispatchId: null, worktree });
    writeFileSync(join(worktree, workerReport), JSON.stringify({ outcome: "succeeded", summary: "File-only result" }));
    const reopened = new Store(f.db);
    try {
      expect(await syncWorkers(reopened, orca, "alpha")).toEqual([expect.objectContaining({
        id: unknown!.id, state: "running", dispatchId: "lost-dispatch", worktree,
      })]);
      exited = true;
      expect(await syncWorkers(reopened, orca, "alpha")).toEqual([expect.objectContaining({
        id: unknown!.id, state: "succeeded", dispatchId: "lost-dispatch", worktree,
        evidence: { kind: "worker_report", report: expect.objectContaining({ summary: "File-only result" }) },
      })]);
      f.store.startWorker(unknown!.id, "lost-dispatch", worktree);
      expect(reopened.workers("alpha")[0]?.state).toBe("succeeded");
      expect(calls.filter(op => op === "orchestration worker-start")).toHaveLength(1);
      expect(calls.filter(op => op === "orchestration dispatch-show")).toHaveLength(1);
    } finally { reopened.close(); }
  } finally { f.close(); }
});

test("owner release cannot free a cap-one slot while the dispatcher is parked after launch intent", async () => {
  const f = fixture();
  try {
    const { orca, ingest } = await activeLanes(f, [apiLane], 1);
    ingest(1, "Dispatcher parked before calling Orca", ["api"]);
    ingest(2, "Next eligible issue", ["api"]);
    const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const launches: string[] = [];
    const start = orca.dispatchWorker;
    orca.dispatchWorker = async (...args) => {
      const confirmLaunch = args[5]?.(f.home);
      if (args[1].endsWith("#1")) {
        parked.resolve();
        await resume.promise;
      }
      confirmLaunch?.();
      launches.push(args[1]);
      return start(...args);
    };
    const pending = dispatchIssues(f.store, orca, "alpha").catch(error => error);
    const concurrent = new Store(f.db);
    try {
      await Promise.race([parked.promise, pending]);
      const [original] = concurrent.workers("alpha");
      concurrent.expireStartingWorkers(new Date(Date.now() + 11 * 60_000));
      concurrent.db.query("UPDATE worker_runs SET starting_at=0 WHERE id=?").run(original!.id);
      const refused = f.run(["workers", "release", original!.id]);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(/launch may still be in progress/i);
      expect(f.json(["project", "status", "alpha"]).stuckWorkers).toBeUndefined();
      expect(await dispatchIssues(concurrent, orca, "alpha")).toEqual([
        expect.objectContaining({ id: original!.id, state: "unknown", launchPid: process.pid }),
      ]);
      expect(launches).toEqual([]);
      resume.resolve();
      expect(await pending).toEqual([expect.objectContaining({ id: original!.id, state: "running", launchPid: null })]);
      expect(launches).toEqual(["GitHub fixtures/alpha#1"]);
    } finally {
      resume.resolve();
      await pending;
      concurrent.close();
    }
  } finally { f.close(); }
});

test("an owner can release a timed-out unknown start, with dispatch and completion guards", async () => {
  const f = fixture();
  try {
    const { orca, ingest } = await activeLanes(f, [apiLane], 1);
    ingest(1, "The dispatcher crashed before invoking Orca", ["api"]);
    ingest(2, "Next eligible issue", ["api"]);
    const project = f.store.project("alpha")!;
    const event = f.store.events("alpha")[0]!;
    const reserved = f.store.reserveWorker(project, event, "run-2", 1, { name: "api", maxConcurrentWorkers: 1 })!;
    f.store.recordNativeTask(reserved.id, "intent-only-task");
    const sender = spawnSync(process.execPath, ["-e", `
      import { Store } from "./src/store";
      const [path, worker, worktree] = process.argv.slice(-3);
      const store = new Store(path);
      store.markWorkerLaunching(worker, worktree);
      store.close();
    `, f.db, reserved.id, f.home], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8" });
    expect(sender.status).toBe(0);
    expect(f.store.workers("alpha")[0]).toMatchObject({ launchPid: sender.pid, dispatchId: null });
    f.store.db.query("UPDATE worker_runs SET starting_at=0 WHERE id=?").run(reserved.id);
    f.store.expireStartingWorkers(new Date());
    expect(await dispatchIssues(f.store, orca, "alpha")).toEqual([expect.objectContaining({ id: reserved.id, state: "unknown" })]);
    const status = () => f.json(["project", "status", "alpha"]);
    expect(status().stuckWorkers).toEqual([expect.objectContaining({
      workerId: reserved.id, lane: "api", runId: "run-2", releaseCommand: `pod workers release ${reserved.id}`,
    })]);
    const release = ["workers", "release", reserved.id];
    f.store.db.query("UPDATE worker_runs SET dispatch_id='recorded-dispatch' WHERE id=?").run(reserved.id);
    expect(f.run(release).stderr).toMatch(/dispatch id/i);
    f.store.db.query("UPDATE worker_runs SET dispatch_id=NULL, evidence=? WHERE id=?")
      .run(JSON.stringify({ kind: "worker_report", report: "done" }), reserved.id);
    expect(f.run(release).stderr).toMatch(/completion evidence/i);
    f.store.db.query("UPDATE worker_runs SET evidence=NULL, starting_at=? WHERE id=?").run(Date.now(), reserved.id);
    expect(f.run(release).stderr).toMatch(/timed out/i);
    expect(status().stuckWorkers).toBeUndefined();
    f.store.db.query("UPDATE worker_runs SET starting_at=0 WHERE id=?").run(reserved.id);
    expect(f.json(release)).toMatchObject({ state: "failed", evidence: { error: "released by owner" } });
    expect(status().stuckWorkers).toBeUndefined();
    expect(() => f.store.markWorkerLaunching(reserved.id, f.home)).toThrow(/before launch/);
    expect((await dispatchIssues(f.store, orca, "alpha")).map(({ sourceId, state }) => [sourceId, state])).toEqual([
      ["1", "failed"], ["2", "running"],
    ]);
  } finally { f.close(); }
});

test("an interrupted card post gives a retry command and preserves a named lane's lost Run receipt", async () => {
  const f = fixture();
  try {
    const path = join(f.home, "lanes.yaml");
    writeFileSync(path, JSON.stringify(laneManifest([apiLane, webLane], { defaultLane: false })));
    const env = f.register("alpha", path);
    const child = spawnSync(process.execPath, ["-e", `
      import { OrcaAdapter } from "./src/orca";
      import { Store } from "./src/store";
      import { deployProject } from "./src/orchestrator";
      const adapter = new OrcaAdapter();
      const offer = adapter.ensurePersistentBot.bind(adapter);
      adapter.ensurePersistentBot = async (...args) => {
        if (args[0].name === "pod-alpha-web") process.exit(42);
        return offer(...args);
      };
      await deployProject(new Store(), adapter, "alpha");
    `], { cwd: resolve(import.meta.dir, ".."), env: { ...f.env, ...env, POD_TEST_LOST_RECEIPT: "1" } });
    expect(child.status).toBe(42);
    const first = f.state().offers[0]!;
    expect(f.state().offers).toEqual([expect.objectContaining({ name: "pod-alpha-api" })]);
    f.accept("pod-alpha-api");
    const reopened = new Store(f.db);
    try {
      await serviceCycle(reopened, f.adapter({ POD_TEST_OWNER_SERVICE: "1", POD_TEST_LOST_RUN_RECEIPT: "1" }), noIssues);
      const interrupted = f.state();
      expect(interrupted.runs).toHaveLength(1);
      await serviceCycle(reopened, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
      expect(f.state().runs).toEqual(interrupted.runs);
      expect(f.json(["project", "status", "alpha"]).lanes).toEqual([
        expect.objectContaining({ name: "api", state: "active", runId: "run-1" }),
        expect.objectContaining({ name: "web", state: "card_not_posted", retryCommand: "pod project deploy alpha" }),
      ]);
      f.json(["project", "deploy", "alpha"], env);
      expect(f.state().offers).toEqual([first, expect.objectContaining({ name: "pod-alpha-web" })]);
    } finally { reopened.close(); }
  } finally { f.close(); }
});

function renameFakeBot(f: ReturnType<typeof fixture>, name: string) {
  const state = f.state();
  state.bots.find(bot => bot.name === name)!.name += "-retired";
  f.save(state);
}

async function activeLanes(f: ReturnType<typeof fixture>, lanes: unknown[], limit?: number) {
  const path = join(f.home, "lanes.yaml");
  writeFileSync(path, JSON.stringify(laneManifest(lanes, { limit })));
  f.json(["project", "deploy", "alpha"], f.register("alpha", path));
  for (const offer of f.state().offers) f.accept(offer.name);
  const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
  await serviceCycle(f.store, orca, noIssues);
  orca.ensureTask = async (_, { title }) => title;
  orca.dispatchWorker = async (_, taskId) => ({ dispatchId: taskId, worktree: join(f.home, "worker") });
  orca.getExecutionStatus = async () => undefined;
  const ingest = (number: number, title: string, labels?: string[], updatedAt = "2026-01-01T00:00:00Z") =>
    f.store.ingestIssues("alpha", "github:fixtures/alpha", [{ sourceId: String(number), number, title, labels, state: "open", updatedAt }], undefined);
  return { orca, ingest };
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "pod-provisioning-"));
  const db = join(home, "pod.sqlite"), stateFile = join(home, "orca.json");
  const store = new Store(db);
  const save = (state: OrcaFixture) => writeFileSync(stateFile, JSON.stringify(state));
  const state = (): OrcaFixture => JSON.parse(readFileSync(stateFile, "utf8"));
  const env = { ...process.env, HOME: home, POD_DB: db, ORCA_CLI_COMMAND: fakeOrca, POD_TEST_ORCA_STATE: stateFile,
    ORCA_AGENT_SESSION_ID: undefined, POD_ATLAS_MCP_URL: undefined, POD_ORCA_REPO_PATH: undefined };
  save({ repos: [], terminals: [], runs: [], offers: [], bots: [] });
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...env, ...extra } });
    if (result.error) throw result.error;
    return result;
  };
  const json = (args: string[], extra?: Record<string, string>) => {
    const result = run(args, extra);
    if (result.status !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  };
  const adapter = (extra: Record<string, string> = {}) => {
    const execute = (args: readonly string[], chat?: string) =>
      execFileSync(fakeOrca, [...args], { encoding: "utf8", env: { ...env, ...extra, ORCA_AGENT_SESSION_ID: chat } });
    return new OrcaAdapter(async () => execute(["status", "--environment", "local", "--json"]), undefined, undefined,
      async (args, chat) => execute(args, chat));
  };
  const accept = (name: string) => {
    const orca = state();
    const offer = orca.offers.findLast(offer => offer.name === name);
    if (!offer) throw new Error(`No offer for ${name}`);
    orca.bots.push({ id: `bot-${orca.bots.length + 1}`, name, specialty: offer.purpose });
    save(orca);
  };
  const register = (id: string, manifest = join(fixtures, `${id}.yaml`)) => {
    const repoPath = prepareCheckout(join(home, id), `fixtures/${id}`);
    expect(json(["project", "register", manifest])).toMatchObject({ id, state: "draft" });
    return { POD_ORCA_REPO_PATH: repoPath, ORCA_AGENT_SESSION_ID: "existing-bot-chat" };
  };
  return { home, db, env, store, run, json, state, save, adapter, accept, register, close() { store.close(); rmSync(home, { force: true, recursive: true }); } };
}

const agentMarkers = ["ORCA_AGENT_SESSION_ID", "ORCA_AGENT_SESSION_SPAWN_TOKEN", "ORCA_STRUCTURED_SESSION",
  "ORCA_CHAT_SCRATCH_DIR", "ORCA_TERMINAL_HANDLE"];

function terminalFixture(extra: (f: ReturnType<typeof fixture>) => Record<string, string> = () => ({})) {
  const f = fixture();
  const env = { ...f.env, ...Object.fromEntries(agentMarkers.map(name => [name, undefined])), ...extra(f) };
  const run = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [cli, ...args], { env: { ...env, ...extra }, encoding: "utf8", input: "y\n" });
  const interactive = async (args: string[], answer: string | undefined, onPrompt: () => void, bunFlags: string[] = []) => {
    let output = "", prompted = false, promptError: unknown;
    const child = Bun.spawn([process.execPath, ...bunFlags, cli, ...args], { env, terminal: {
      data(terminal, bytes) {
        output += new TextDecoder().decode(bytes);
        if (prompted || !output.includes("[y/N]")) return;
        prompted = true;
        try { onPrompt(); } catch (error) { promptError = error; child.kill(); return; }
        if (answer !== undefined) terminal.write(answer + "\n");
      },
    } });
    const timer = setTimeout(() => child.kill(), 5000);
    try {
      const status = await child.exited;
      if (promptError) throw promptError;
      expect(prompted).toBe(true);
      return { status, output };
    } finally { clearTimeout(timer); child.terminal?.close(); }
  };
  return { ...f, runFromTerminal: run, interactive };
}

function adoptionFixture() {
  const f = terminalFixture(({ home }) => ({
    POD_TEST_OWNER_SERVICE: "1", POD_ORCA_REPO_PATH: prepareCheckout(join(home, "alpha"), "fixtures/alpha"),
  }));
  const bot = { id: "existing-bot", name: "Existing bot", specialty: "Maintain Alpha", model: "existing-model" };
  f.save({ ...f.state(), bots: [bot] });
  const manifest = laneManifest([apiLane, webLane]);
  manifest.spec.integrations = { github: { repositories: ["fixtures/alpha"], issueTitlePrefix: "[pod]" } };
  f.store.register(parseManifest(manifest));
  const args = ["adopt", bot.name, "--project", "alpha", "--lane", "api"];
  const run = (words = args, extra?: Record<string, string>) => f.runFromTerminal(words, extra);
  const interactive = (answer: string | undefined, onPrompt: () => void, bunFlags: string[] = [], adoptArgs: string[] = []) =>
    f.interactive([...args, ...adoptArgs], answer, onPrompt, bunFlags);
  return { ...f, bot, manifest, args, runAdopt: run, interactive };
}

test("adoption refuses agent sessions even with --yes and refuses piped confirmation", () => {
  const f = adoptionFixture();
  try {
    const before = f.state();
    for (const name of agentMarkers) {
      const result = f.runAdopt([...f.args, "--yes"], { [name]: "agent", POD_TEST_NO_ORCA: "1" });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/plain terminal/i);
    }
    const result = f.runAdopt(undefined, { POD_TEST_NO_ORCA: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/TTY.*--yes/i);
    expect(f.store.latestProvisioning("alpha")).toBeNull();
    expect(f.state()).toEqual(before);
  } finally { f.close(); }
});

test("declining adoption after inspecting the bot and lane leaves no binding or Orca changes", async () => {
  const f = adoptionFixture();
  try {
    const before = f.state();
    const result = await f.interactive("", () => {
      expect(f.state()).toEqual(before);
      expect(f.store.latestProvisioning("alpha")).toBeNull();
    });
    expect(result.status).toBe(0);
    expect(result.output).toContain(f.bot.name);
    expect(result.output).toContain(f.bot.id);
    expect(result.output).toContain(f.bot.model);
    expect(result.output).toContain("fixtures/alpha");
    expect(result.output).toContain("api");
    expect(result.output).toMatch(/declined/i);
    expect(f.store.latestProvisioning("alpha")).toBeNull();
    expect(f.state()).toEqual(before);
  } finally { f.close(); }
});

test("an expired adoption prompt leaves no binding or Orca changes", async () => {
  const f = adoptionFixture();
  try {
    const before = f.state();
    const expire = join(f.home, "expire.ts");
    writeFileSync(expire, `const wait = globalThis.setTimeout;
globalThis.setTimeout = (callback, ms, ...args) => wait(callback, ms === 300_000 ? 100 : ms, ...args);`);
    const result = await f.interactive(undefined, () => {
      expect(f.state()).toEqual(before);
      expect(f.store.latestProvisioning("alpha")).toBeNull();
    }, ["--preload", expire]);
    expect(result.status).toBe(0);
    expect(result.output).toContain('"state": "expired"');
    expect(f.store.latestProvisioning("alpha")).toBeNull();
    expect(f.state()).toEqual(before);
  } finally { f.close(); }
});

const removeAlpha = ["project", "remove", "alpha"];

test("project removal requires a plain terminal and defaults to keeping the project", async () => {
  const f = terminalFixture();
  try {
    f.register("alpha");
    for (const marker of agentMarkers) {
      for (const flags of [[], ["--yes"]]) {
        const blocked = f.runFromTerminal([...removeAlpha, ...flags], { [marker]: "agent", POD_TEST_NO_ORCA: "1" });
        expect(blocked.status).toBe(1);
        expect(blocked.stderr).toMatch(/^Run pod project remove from a plain terminal/i);
      }
    }
    const piped = f.runFromTerminal(removeAlpha, { POD_TEST_NO_ORCA: "1" });
    expect(piped.status).toBe(1);
    expect(piped.stderr).toMatch(/TTY.*--yes/i);
    const declined = await f.interactive(removeAlpha, "", () => expect(f.store.project("alpha")).not.toBeNull());
    expect(declined.status).toBe(0);
    expect(declined.output).toContain("declined");
    expect(f.store.project("alpha")).not.toBeNull();
    const confirmed = await f.interactive(removeAlpha, "y", () => expect(f.store.project("alpha")).not.toBeNull());
    expect(confirmed.status).toBe(0);
    expect(confirmed.output).toContain("removed");
    expect(f.store.project("alpha")).toBeNull();
  } finally { f.close(); }
});

test("project removal lists all occupied worker slots and rechecks after the prompt", async () => {
  const f = terminalFixture();
  try {
    const { ingest } = await activeLanes(f, [apiLane]);
    for (const number of [1, 2, 3]) ingest(number, "Work", []);
    const project = f.store.project("alpha")!;
    const events = f.store.events("alpha");
    const reserve = (index: number) => f.store.reserveWorker(project, events[index]!, "run-1", 3)!.id;
    const workers: string[] = [];
    const raced = await f.interactive(removeAlpha, "y", () => workers.push(reserve(0)));
    expect(raced.status).toBe(1);
    expect(raced.output).toContain(workers[0]!);
    workers.push(reserve(1), reserve(2));
    f.store.startWorker(workers[1]!, "dispatch", null);
    f.store.db.query("UPDATE worker_runs SET state='unknown' WHERE id=?").run(workers[2]!);
    const denied = f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" });
    expect(denied.status).toBe(1);
    for (const worker of workers) expect(denied.stderr).toContain(worker);
    for (const state of ["starting", "running", "unknown"]) expect(denied.stderr).toContain(state);
    expect(f.store.workers("alpha")).toHaveLength(3);
    expect(f.store.project("alpha")).not.toBeNull();
    expect(f.store.auditLog()).not.toContainEqual(expect.objectContaining({ action: "project.remove" }));
  } finally { f.close(); }
});

test("removal clears Pod records atomically and leaves bots, Runs and the checkout for the owner", async () => {
  const f = terminalFixture();
  try {
    const path = join(f.home, "lanes.yaml");
    const manifest = laneManifest([apiLane, webLane]);
    manifest.spec.policies = { ...manifest.spec.policies as object, allowCrossProjectAccess: true };
    writeFileSync(path, JSON.stringify(manifest));
    const { POD_ORCA_REPO_PATH: checkout, ...env } = f.register("alpha", path);
    f.json(["project", "deploy", "alpha"], { ...env, POD_ORCA_REPO_PATH: checkout });
    f.accept("pod-alpha");
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    await serviceCycle(f.store, orca, noIssues);
    const source = "github:fixtures/alpha", updatedAt = "2026-01-01T00:00:00Z";
    f.store.ingestIssues("alpha", source, [{ sourceId: "1", updatedAt }], updatedAt);
    const worker = f.store.reserveWorker(f.store.project("alpha")!, f.store.events("alpha")[0]!, "run-1", 1)!;
    f.store.settleWorker(worker.id, "succeeded", { summary: "Done" });
    f.store.db.exec(`CREATE TABLE approvals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id));
      INSERT INTO approvals VALUES ('legacy-approval', 'alpha');
      INSERT INTO issue_triage VALUES ('alpha', 'github:fixtures/alpha', '1', 2147483647, NULL);`);
    const beta = readManifest(join(fixtures, "beta.yaml"));
    const betaManifest = JSON.parse(beta.manifest);
    betaManifest.spec.policies.allowCrossProjectAccess = true;
    f.store.register({ ...beta, manifest: JSON.stringify(betaManifest) });
    f.store.dependency("alpha", "beta", "outgoing");
    f.store.dependency("beta", "alpha", "incoming");
    f.store.send("alpha", "beta", "outgoing", "body");
    f.store.send("beta", "alpha", "incoming", "body");
    const keptMessage = f.store.send("beta", "beta", "keep", "body");
    f.json(["project", "archive", "alpha"]);
    const keptOrca = f.state();
    const config = readFileSync(join(checkout, ".git", "config"), "utf8");
    const remove = () => f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" });
    f.store.db.exec(`CREATE TRIGGER reject_removal BEFORE INSERT ON audit_log WHEN NEW.action='project.remove'
      BEGIN SELECT RAISE(ABORT, 'audit failed'); END;`);
    expect(remove().stderr).toContain("audit failed");
    expect(f.store.project("alpha")?.state).toBe("archived");
    expect(f.store.workers("alpha")).toHaveLength(1);
    expect(f.store.dependencies()).toHaveLength(2);
    f.store.db.exec("DROP TRIGGER reject_removal");

    const removed = remove();
    expect(removed.status).toBe(0);
    expect(JSON.parse(removed.stderr)).toMatchObject({
      project: { id: "alpha", state: "archived" },
      lanes: [
        { name: "default", bots: ["pod-alpha"], runs: ["run-1"] },
        { name: "api", pendingOffers: ["pod-alpha-api"] },
        { name: "web", pendingOffers: ["pod-alpha-web"] },
      ],
      kept: expect.arrayContaining(["Everything on GitHub"]),
      recordedCheckouts: [checkout],
    });
    expect(JSON.parse(removed.stdout)).toMatchObject({ projectId: "alpha", state: "removed" });
    expect(f.state()).toEqual(keptOrca);
    expect(readFileSync(join(checkout, ".git", "config"), "utf8")).toBe(config);
    const tables = ["provisioning_runs", "approvals", "events", "source_cursors", "beat_schedule", "issue_triage", "task_refs", "worker_runs", "dependencies"];
    for (const table of tables) expect(f.store.db.query(`SELECT * FROM ${table}`).all()).toEqual([]);
    expect(f.store.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(f.store.messages().map(message => message.id)).toEqual([keptMessage]);
    expect(f.json(["projects", "list"]).map((item: { id: string }) => item.id)).toEqual(["beta"]);
    expect(f.store.auditLog()).toContainEqual(expect.objectContaining({ action: "project.remove", detail: "alpha" }));

    const previous = process.env.POD_DB;
    process.env.POD_DB = f.db;
    const health = spyOn(service, "serviceStatus").mockResolvedValue({ loaded: false, running: false, healthy: false, url: "", log: "" });
    const output = spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      await runCli(["status"]);
      expect(JSON.parse(String(output.mock.calls[0]?.[0])).projects.map((item: { id: string }) => item.id)).toEqual(["beta"]);
    } finally {
      output.mockRestore(); health.mockRestore();
      if (previous === undefined) delete process.env.POD_DB; else process.env.POD_DB = previous;
    }
    await expect(dispatchIssues(f.store, orca, "alpha")).rejects.toThrow(/unknown project/i);
    const betaPath = prepareCheckout(join(f.home, "beta"), "fixtures/beta");
    const adopted = f.runFromTerminal(["adopt", "pod-alpha", "--project", "beta", "--yes"], {
      POD_TEST_OWNER_SERVICE: "1", POD_ORCA_REPO_PATH: betaPath,
    });
    expect(adopted.status).toBe(0);
    expect(JSON.parse(adopted.stdout)).toMatchObject({ projectId: "beta", botId: keptOrca.bots[0]!.id });
    expect(f.json(["project", "register", path])).toMatchObject({ id: "alpha", state: "draft" });
    expect(f.store.provisioningRuns("alpha")).toEqual([]);
  } finally { f.close(); }
});

test("removal waits for live provisioning and triage to finish their external operations", () => {
  const f = terminalFixture();
  try {
    f.register("alpha");
    const { run } = f.store.beginDeployment(f.store.project("alpha")!);
    const remove = () => f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" });
    expect(remove().stderr).toContain("Wait for provisioning to finish");
    f.store.saveProvisioning(run, {}, "active");
    f.store.db.query("INSERT INTO issue_triage VALUES ('alpha', 'github:fixtures/alpha', '1', ?, ?)").run(process.pid, Date.now());
    expect(remove().stderr).toContain("Wait for issue triage to finish");
    f.store.finishIssueTriage("alpha");
    expect(remove().status).toBe(0);
    expect(f.store.project("alpha")).toBeNull();
  } finally { f.close(); }
});

test("a card read that races removal cannot provision the old bot after the same project is registered again", async () => {
  const f = terminalFixture();
  const resume = Promise.withResolvers<void>();
  let cycle: Promise<unknown> | undefined;
  try {
    const env = f.register("alpha");
    const deploy = ["project", "deploy", "alpha"];
    f.json(deploy, env);
    const oldCard = f.state().offers[0]!;
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    const lookup = orca.findAcceptedBot.bind(orca), parked = Promise.withResolvers<void>();
    orca.findAcceptedBot = async (...args) => {
      if (args[0]?.offer?.purpose === oldCard.purpose) {
        parked.resolve();
        await resume.promise;
      }
      return lookup(...args);
    };
    cycle = serviceCycle(f.store, orca, noIssues);
    await Promise.race([parked.promise, cycle]);
    expect(f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" }).status).toBe(0);
    f.json(["project", "register", join(fixtures, "alpha.yaml")]);
    f.json(deploy, env);
    f.save({ ...f.state(), bots: [{ id: "old-card", name: oldCard.name, specialty: oldCard.purpose }] });
    const afterAccept = f.state();
    resume.resolve();
    await cycle;
    await serviceCycle(f.store, orca, noIssues);
    expect(f.store.botBindings("old-card", oldCard.purpose).lanes).toEqual([]);
    expect(f.store.project("alpha")?.state).toBe("awaiting_owner_acceptance");
    expect(f.state()).toEqual(afterAccept);
  } finally { resume.resolve(); await cycle; f.close(); }
});

test("a service Beat poll racing removal cannot publish into a new registration or clear its lease", async () => {
  const f = terminalFixture();
  const resume = Promise.withResolvers<void>(), finishNew = Promise.withResolvers<void>();
  let cycle: Promise<unknown> | undefined, next: Promise<unknown> | undefined;
  try {
    const path = join(fixtures, "alpha.yaml"), source = "github:fixtures/alpha";
    const project = readManifest(path);
    const activate = () => {
      const { run } = f.store.beginDeployment(f.store.register(project));
      f.store.saveProvisioning(run, {}, "active");
    };
    activate();
    const orca = f.adapter({ POD_TEST_NO_ORCA: "1" });
    const parked = Promise.withResolvers<void>(), nextParked = Promise.withResolvers<void>();
    const now = new Date("2026-01-01T00:00:00.000Z");
    cycle = serviceCycle(f.store, orca, { now, poll: async () => {
      parked.resolve();
      await resume.promise;
      return { issues: [{ sourceId: "1", number: 1, title: "Old poll", state: "open", updatedAt: now.toISOString(), url: "" }], cursor: now.toISOString() };
    } });
    await Promise.race([parked.promise, cycle]);
    expect(f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" }).status).toBe(0);
    expect(f.store.db.query("SELECT * FROM beat_schedule").all()).toEqual([]);
    let polledAfterRemoval = false;
    await serviceCycle(f.store, orca, { now, poll: async () => {
      polledAfterRemoval = true;
      return { issues: [] };
    } });
    expect(polledAfterRemoval).toBe(false);
    activate();
    next = serviceCycle(f.store, orca, { now, poll: async () => {
      nextParked.resolve();
      await finishNew.promise;
      return { issues: [] };
    } });
    await Promise.race([nextParked.promise, next]);
    resume.resolve();
    await cycle;
    expect(f.store.events("alpha")).toEqual([]);
    expect(f.store.cursor("alpha", source)).toBeUndefined();
    expect(f.store.db.query("SELECT poll_pid, next_at FROM beat_schedule").all()).toEqual([{ poll_pid: process.pid, next_at: "" }]);
  } finally { resume.resolve(); finishNew.resolve(); await Promise.all([cycle, next]); f.close(); }
});

test("an Atlas proposal awaiting checkout discovery cannot restore a removed project", async () => {
  const f = terminalFixture();
  const { POD_ORCA_REPO_PATH: checkout } = f.register("alpha");
  const config = join(f.home, "gateway.json"), token = "a".repeat(32);
  writeFileSync(config, JSON.stringify({ principals: [{ id: "atlas", role: "atlas", projects: [], discoverProjects: true, token }] }), { mode: 0o600 });
  f.store.beginAtlasDeployment("http://127.0.0.1:8787/mcp");
  f.store.saveAtlasDeployment({ name: "Atlas", id: "atlas", state: "active" }, "active");
  const orca = f.adapter({ POD_TEST_NO_ORCA: "1" });
  const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  orca.registeredCheckout = async () => {
    parked.resolve();
    await resume.promise;
    return checkout;
  };
  const server = startGateway(config, 0, { database: f.db, orca });
  const proposal = fetch(`http://127.0.0.1:${server.port}/v1/projects/propose`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ repository: "fixtures/alpha" }),
  });
  try {
    await Promise.race([parked.promise, proposal]);
    expect(f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" }).status).toBe(0);
    resume.resolve();
    const response = await proposal;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("was removed") });
    expect(f.store.project("alpha")).toBeNull();
    expect(f.state().offers).toEqual([]);
  } finally { resume.resolve(); await proposal; await server.stop(true); f.close(); }
});

test("an Atlas proposal cannot claim provisioning for an identical replacement registration", async () => {
  const f = terminalFixture();
  const { POD_ORCA_REPO_PATH: checkout } = f.register("alpha");
  const manifest = JSON.parse(f.store.project("alpha")!.manifest);
  const config = join(f.home, "gateway.json"), token = "a".repeat(32);
  writeFileSync(config, JSON.stringify({ principals: [{ id: "atlas", role: "atlas", projects: [], discoverProjects: true, token }] }), { mode: 0o600 });
  f.save({ ...f.state(), bots: [{ id: "atlas", name: "Atlas", specialty: "Coordinate the Pod project portfolio." }] });
  f.store.beginAtlasDeployment("http://127.0.0.1:8787/mcp");
  f.store.saveAtlasDeployment({ name: "Atlas", id: "atlas", state: "active" }, "active");
  const orca = f.adapter();
  const original = Store.prototype.beginDeployment;
  let replaced = false;
  const claim = spyOn(Store.prototype, "beginDeployment").mockImplementation(function (this: Store, ...args) {
    if (args[0].id === "alpha" && !replaced) {
      expect(f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" }).status).toBe(0);
      expect(f.json(["project", "register", join(fixtures, "alpha.yaml")])).toMatchObject({ state: "draft" });
      replaced = true;
    }
    return original.apply(this, args);
  });
  const server = startGateway(config, 0, { database: f.db, orca });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/projects/propose`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manifest, repoPath: checkout }),
    });
    expect(replaced).toBe(true);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("registration changed") });
    expect(f.store.project("alpha")?.state).toBe("draft");
    expect(f.store.provisioningRuns("alpha")).toEqual([]);
    expect(f.state().offers).toEqual([]);
  } finally { claim.mockRestore(); await server.stop(true); f.close(); }
});

test("a re-registered project provisions a distinct terminal and Run and reuses them on retry", async () => {
  const f = terminalFixture();
  try {
    const env = f.register("alpha");
    const manifest = join(fixtures, "alpha.yaml"), deploy = ["project", "deploy", "alpha"];
    const before = f.store.project("alpha")!;
    f.json(deploy, env);
    f.accept("pod-alpha");
    const owner = { POD_TEST_OWNER_SERVICE: "1" };
    await serviceCycle(f.store, f.adapter(owner), noIssues);
    const oldOrca = f.state();
    expect(oldOrca.runs).toHaveLength(1);
    expect(oldOrca.terminals).toHaveLength(1);
    expect(f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" }).status).toBe(0);
    f.json(["project", "register", manifest]);
    expect(f.store.provisioningRuns("alpha")).toEqual([]);
    renameFakeBot(f, "pod-alpha");
    f.json(deploy, env);
    f.accept("pod-alpha");
    await serviceCycle(f.store, f.adapter({ ...owner, POD_TEST_LOST_RUN_RECEIPT: "1" }), noIssues);
    const missedReceipt = f.state();
    expect(missedReceipt.runs).toHaveLength(2);
    expect(missedReceipt.terminals).toHaveLength(2);
    expect(missedReceipt.runs[0]).toEqual(oldOrca.runs[0]);
    expect(missedReceipt.terminals[0]).toEqual(oldOrca.terminals[0]);
    expect(missedReceipt.terminals[1]?.title).not.toBe(oldOrca.terminals[0]?.title);
    expect(missedReceipt.runs[1]?.objective).not.toBe(oldOrca.runs[0]?.objective);
    await serviceCycle(f.store, f.adapter(owner), noIssues);
    expect(f.state()).toEqual(missedReceipt);
    expect(f.json(["project", "status", "alpha"]).lanes[0]).toMatchObject({
      state: "active", runId: missedReceipt.runs[1]?.id, bot: { id: missedReceipt.bots[1]?.id },
    });
    const replacement = f.store.project("alpha")!;
    expect(replacement.registrationId).toMatch(/^[\da-f-]{36}$/);
    expect(replacement.registrationId).not.toBe(before.registrationId);
    const edited = join(f.home, "edited.json");
    const name = "Renamed Alpha";
    writeFileSync(edited, JSON.stringify({ ...JSON.parse(replacement.manifest), metadata: { id: "alpha", name } }));
    expect(f.json(["project", "register", edited])).toMatchObject({ name, registrationId: replacement.registrationId });
  } finally { f.close(); }
});

test("project removal refuses a version 7 database until pod up upgrades it", () => {
  const f = terminalFixture();
  try {
    f.register("alpha");
    const columns = f.store.db.query<{ name: string }, []>("PRAGMA table_info(projects)").all();
    if (columns.some(column => column.name === "registration_id")) f.store.db.exec("ALTER TABLE projects DROP COLUMN registration_id");
    f.store.db.exec("PRAGMA user_version = 7");
    const denied = f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" });
    expect(denied.status).toBe(1);
    expect(denied.stderr).toMatch(/run pod up/i);
    expect(f.store.db.query("SELECT id FROM projects").all()).toEqual([{ id: "alpha" }]);
    expect(f.store.db.query("PRAGMA user_version").get()).toEqual({ user_version: 7 });
    expect(f.store.auditLog()).not.toContainEqual(expect.objectContaining({ action: "project.remove" }));
  } finally { f.close(); }
});

test("adoption reuses only the selected bot-coordinated Run and dispatches and collects work for the bound lane", async () => {
  const f = adoptionFixture();
  try {
    const run = { id: "existing-run", objective: "Maintain fixtures/beta", coordinator_handle: `home-${f.bot.id}` };
    const unrelated = { ...run, id: "other-run", objective: "Maintain fixtures/alpha" };
    const stranger = { ...run, id: "stranger-run", coordinator_handle: "another-home" };
    f.save({ ...f.state(), runs: [run, unrelated, stranger] });
    const before = f.state();
    expect(f.runAdopt([...f.args, "--run", stranger.id, "--yes"]).stderr).toMatch(/not coordinated/i);
    expect(f.state()).toEqual(before);
    const result = await f.interactive("y", () => {
      expect(f.state()).toEqual(before);
      expect(f.store.latestProvisioning("alpha")).toBeNull();
    }, [], ["--run", run.id]);
    expect(result.status).toBe(0);
    expect(result.output).toContain(run.id);
    expect(result.output).toContain(unrelated.id);
    expect(f.state()).toMatchObject({ offers: [], terminals: [], runs: before.runs,
      tools: [{ name: "pod", botId: f.bot.id, source: expect.stringContaining("bot mcp") }] });
    const resources = JSON.parse(f.store.latestProvisioning("alpha")!.resources);
    expect(resources.lanes.api).toEqual({ repoId: "repo-alpha", caller: run.coordinator_handle, runId: run.id,
      bot: { id: f.bot.id, name: f.bot.name, state: "active", runId: run.id } });
    expect(f.store.project("alpha")?.state).toBe("active");
    const cliArgs = ["bot", "mcp", f.bot.id, f.db];
    const client = new Client({ name: "adoption-test", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, ...cliArgs],
      env: { ORCA_CLI_COMMAND: fakeOrca, POD_TEST_ORCA_STATE: join(f.home, "orca.json") } }));
    try {
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["pod_get_project", "pod_list_workers"]);
      const result = await client.callTool({ name: "pod_get_project" });
      expect(result.content).toEqual([{ type: "text", text: expect.stringContaining('"id":"alpha"') }]);
      const orca = f.adapter();
      orca.ensureTask = async (binding, { title }) => {
        expect(binding).toMatchObject({ runId: run.id, caller: run.coordinator_handle });
        return title;
      };
      orca.dispatchWorker = async (_, taskId) => ({ dispatchId: taskId, worktree: join(f.home, "worker") });
      let finished = false;
      orca.getExecutionStatus = async () => finished ? { state: "succeeded", evidence: { kind: "worker_report", report: run.id } } : undefined;
      const issue = (number: number, title: string, labels: string[]) =>
        ({ sourceId: String(number), number, title, labels, state: "open", updatedAt: "2026-01-01T00:00:00Z" });
      f.store.ingestIssues("alpha", "github:fixtures/alpha", [
        issue(1, "[pod] API work", ["api"]), issue(2, "[pod][web] Web work", []), issue(3, "Outside the project filter", ["api"]),
      ], undefined);
      await dispatchIssues(f.store, orca, "alpha");
      expect(f.store.workers("alpha")).toEqual([expect.objectContaining({ sourceId: "1", lane: "api", runId: run.id, state: "running" })]);
      const adoptedState = f.state();
      f.store.register(parseManifest({ ...f.manifest, spec: { ...f.manifest.spec, orchestrators: [webLane] } }));
      f.store.ingestIssues("alpha", "github:fixtures/alpha", [issue(4, "[pod] New API work after removal", ["api"])], undefined);
      finished = true;
      await serviceCycle(f.store, orca, noIssues);
      expect(f.store.workers("alpha")).toEqual([expect.objectContaining({ sourceId: "1", lane: "api", runId: run.id, state: "succeeded" })]);
      expect(f.state()).toEqual(adoptedState);
      expect((await client.callTool({ name: "pod_get_project" })).isError).toBe(true);
    } finally { await client.close(); }
  } finally { f.close(); }
});

test("adoption by explicit ID creates its own Run when needed, and refuses Atlas and bots already bound", () => {
  const f = adoptionFixture();
  try {
    f.store.register(readManifest(join(fixtures, "beta.yaml")));
    f.store.beginAtlasDeployment("http://127.0.0.1:8787/mcp");
    f.store.saveAtlasDeployment({ id: "atlas-bot", name: "Atlas", state: "active" }, "active");
    const other = { id: "atlas-bot", name: "Renamed Atlas", specialty: "Portfolio" };
    const unrelated = { id: "other-repo", objective: "Maintain fixtures/beta, coordinate with fixtures/alpha", coordinator_handle: `home-${f.bot.id}` };
    f.save({ ...f.state(), bots: [f.bot, other], runs: [unrelated] });
    const before = f.state();
    expect(f.runAdopt(["adopt", "Existing", "--project", "alpha", "--yes"]).stderr).toMatch(/unknown.*bot/i);
    expect(f.runAdopt(["adopt", other.id, "--project", "alpha", "--yes"]).stderr).toMatch(/atlas/i);
    expect(f.state()).toEqual(before);

    const args = ["adopt", f.bot.id, "--project", "alpha", "--yes"];
    const result = f.runAdopt(args);
    expect(result.stderr).not.toContain("Error");
    expect(result.status).toBe(0);
    expect(f.state()).toMatchObject({ offers: [], runs: [unrelated, { id: "run-2" }], tools: [{ botId: f.bot.id, name: "pod" }] });
    const deployment = JSON.parse(f.store.latestProvisioning("alpha")!.resources);
    expect(deployment).toMatchObject({ runId: "run-2", bot: { id: f.bot.id, runId: "run-2", state: "active" } });
    const adopted = f.state();
    expect(f.runAdopt([...f.args, "--yes"]).stderr).toMatch(/already bound/i);
    const betaPath = prepareCheckout(join(f.home, "beta"), "fixtures/beta");
    expect(f.runAdopt(["adopt", f.bot.id, "--project", "beta", "--yes"], { POD_ORCA_REPO_PATH: betaPath }).stderr).toMatch(/already bound/i);
    expect(f.store.latestProvisioning("beta")).toBeNull();
    expect(f.state()).toEqual(adopted);
  } finally { f.close(); }
});

test("a renamed card bot stays reserved before reconciliation and cannot be adopted elsewhere", async () => {
  const f = adoptionFixture();
  try {
    const args = ["project", "deploy", "alpha"];
    const path = join(f.home, "alpha");
    f.json(args, { POD_ORCA_REPO_PATH: path, ORCA_AGENT_SESSION_ID: "existing-bot-chat" });
    f.accept("pod-alpha-api");
    const bot = f.state().bots.find(bot => bot.name === "pod-alpha-api")!;
    renameFakeBot(f, bot.name);
    f.store.register(readManifest(join(fixtures, "beta.yaml")));
    const betaPath = prepareCheckout(join(f.home, "beta"), "fixtures/beta");
    const before = f.state();
    const result = f.runAdopt(["adopt", bot.id, "--project", "beta", "--yes"], { POD_ORCA_REPO_PATH: betaPath });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/already bound.*alpha \/ api/);
    expect(f.state()).toEqual(before);
    expect(f.store.latestProvisioning("beta")).toBeNull();
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
    expect(f.json(["project", "status", "alpha"]).lanes).toContainEqual(
      expect.objectContaining({ name: "api", bot: { id: bot.id, name: "pod-alpha-api-retired", state: "active" } }),
    );
  } finally { f.close(); }
});

test("a renamed Atlas card bot stays reserved before Atlas tool setup", async () => {
  const f = adoptionFixture();
  try {
    f.json(["atlas", "deploy"], { ORCA_AGENT_SESSION_ID: "existing-bot-chat" });
    f.accept("Atlas");
    const bot = f.state().bots.find(bot => bot.name === "Atlas")!;
    renameFakeBot(f, bot.name);
    const before = f.state();
    expect(f.runAdopt(["adopt", bot.id, "--project", "alpha", "--yes"]).stderr).toMatch(/atlas cannot be adopted/i);
    expect(f.state()).toEqual(before);
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
    expect(f.store.activeAtlas()?.bot.id).toBe(bot.id);
    expect(f.store.latestProvisioning("alpha")).toBeNull();
  } finally { f.close(); }
});

test("a card accepted during adoption after the claim is orphaned in active project status", async () => {
  const f = adoptionFixture();
  try {
    f.json(["project", "deploy", "alpha"], {
      POD_ORCA_REPO_PATH: join(f.home, "alpha"), ORCA_AGENT_SESSION_ID: "existing-bot-chat",
    });
    f.accept("pod-alpha");
    f.accept("pod-alpha-web");
    const adapter = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    await serviceCycle(f.store, adapter, noIssues);
    const result = f.runAdopt([...f.args, "--yes"], { POD_TEST_ACCEPT_AT_TOOL_ADD: "pod-alpha-api" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("pod-alpha-api");
    expect(f.state().proofAtToolAdd).toBeNull();
    const orphan = f.state().bots.find(bot => bot.name === "pod-alpha-api")!;
    await serviceCycle(f.store, adapter, noIssues);
    expect(f.state().runs).toHaveLength(3);
    expect(JSON.parse(f.store.latestProvisioning("alpha")!.resources).lanes.api.bot).toMatchObject({ id: f.bot.id, state: "active" });
    expect(f.json(["project", "status", "alpha"]).lanes).toContainEqual(expect.objectContaining({
      name: "api", state: "active", orphanedBots: [expect.objectContaining({ id: orphan.id })],
    }));
  } finally { f.close(); }
});

test("a failed lane setup reserves the accepted ID until explicit deploy confirms that it is gone", async () => {
  const f = adoptionFixture();
  try {
    const args = ["project", "deploy", "alpha"];
    const env = {
      POD_ORCA_REPO_PATH: join(f.home, "alpha"), ORCA_AGENT_SESSION_ID: "existing-bot-chat",
    };
    f.json(args, env);
    f.accept("pod-alpha-api");
    const old = f.state().bots.find(bot => bot.name === "pod-alpha-api")!;
    const broken = f.adapter();
    broken.provisionProject = async () => { throw new Error("Run setup failed"); };
    await serviceCycle(f.store, broken, noIssues);
    const offerCount = f.state().offers.length;
    f.json(args, env);
    expect(f.state().offers).toHaveLength(offerCount);
    f.save({ ...f.state(), bots: f.state().bots.filter(bot => bot.id === f.bot.id) });
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
    expect(f.state().runs).toEqual([]);
    const before = f.state();
    expect(f.runAdopt([...f.args, "--yes"]).stderr).toMatch(/already has a bot/i);
    expect(f.run(args, { ...env, POD_TEST_ROSTER_UNAVAILABLE: "1" }).stderr).toContain("Bot roster is unavailable");
    expect(f.json(["project", "status", "alpha"]).lanes).toContainEqual(expect.objectContaining({
      name: "api", bot: { id: old.id, name: old.name, state: "accepted" },
    }));
    expect(f.state()).toEqual(before);
    await deployProject(f.store, f.adapter(), "alpha", { repoPath: env.POD_ORCA_REPO_PATH, replaceMissingAccepted: false });
    expect(f.state()).toEqual(before);

    f.json(args, env);
    expect(f.state().offers).toHaveLength(offerCount + 1);
    expect(f.state().offers.at(-1)!.purpose).not.toBe(before.offers.find(offer => offer.name === old.name)!.purpose);
    f.save({ ...f.state(), bots: [...f.state().bots, { ...old, id: "replacement-api", specialty: f.state().offers.at(-1)!.purpose }] });
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
    expect(f.json(["project", "status", "alpha"]).lanes).toContainEqual(expect.objectContaining({
      name: "api", bot: { id: "replacement-api", name: old.name, state: "active" },
    }));
  } finally { f.close(); }
});

test("Atlas deploy replaces a deleted accepted bot only after a successful roster read", async () => {
  const f = adoptionFixture();
  try {
    const args = ["atlas", "deploy"];
    const env = { ORCA_AGENT_SESSION_ID: "existing-bot-chat" };
    f.json(args, env);
    f.accept("Atlas");
    const old = f.state().bots.find(bot => bot.name === "Atlas")!;
    const broken = f.adapter();
    broken.ensureBotTool = async () => { throw new Error("Atlas tool setup failed"); };
    await serviceCycle(f.store, broken, noIssues);
    f.json(args, env);
    expect(f.state().offers).toHaveLength(1);

    f.save({ ...f.state(), bots: f.state().bots.filter(bot => bot.id !== old.id) });
    await serviceCycle(f.store, f.adapter(), noIssues);
    expect(f.run(args, { ...env, POD_TEST_ROSTER_UNAVAILABLE: "1" }).stderr).toContain("Bot roster is unavailable");
    expect(f.store.atlasStatus()?.bot).toMatchObject({ state: "accepted", id: old.id });
    expect(f.state().offers).toHaveLength(1);

    f.json(args, env);
    expect(f.state().offers).toHaveLength(2);
    expect(f.state().offers[1]!.purpose).not.toBe(f.state().offers[0]!.purpose);
    f.save({ ...f.state(), bots: [...f.state().bots, { ...old, id: "replacement-atlas", specialty: f.state().offers[1]!.purpose }] });
    await serviceCycle(f.store, f.adapter(), noIssues);
    expect(f.store.activeAtlas()?.bot.id).toBe("replacement-atlas");
  } finally { f.close(); }
});

test("card reconciliation orphans a bot ID already bound elsewhere, and bot tools reject old duplicate bindings", async () => {
  const f = adoptionFixture();
  try {
    const env = f.register("beta");
    const before = f.json(["project", "deploy", "alpha"], {
      POD_ORCA_REPO_PATH: join(f.home, "alpha"), ORCA_AGENT_SESSION_ID: "existing-bot-chat",
    });
    f.accept("pod-alpha-api");
    const bot = f.state().bots.find(bot => bot.name === "pod-alpha-api")!;
    const active = { bot: { name: bot.name, id: bot.id, state: "active" as const, runId: "beta-run" },
      caller: "beta-caller", repoId: "beta-repo", runId: "beta-run" };
    const { run } = f.store.beginDeployment(f.store.project("beta")!, { path: env.POD_ORCA_REPO_PATH, identity: "beta-checkout" });
    f.store.saveProvisioning(run, active, "active");
    const client = new Client({ name: "duplicate-test", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "bot", "mcp", bot.id, f.db],
      env: { ORCA_CLI_COMMAND: fakeOrca, POD_TEST_ORCA_STATE: join(f.home, "orca.json") } }));
    try {
      const tools = ["pod_get_project", "pod_list_workers"];
      for (const name of tools) expect((await client.callTool({ name })).isError).toBe(true);
      await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
      expect(f.state().runs).toEqual([]);
      expect(f.json(["project", "status", "alpha"]).lanes).toContainEqual(expect.objectContaining({
        name: "api", orphanedBots: [expect.objectContaining({ id: bot.id })],
      }));
      expect((await client.callTool({ name: "pod_get_project" })).isError).toBeUndefined();
      f.store.db.query("UPDATE provisioning_runs SET resources=json_set(resources, '$.lanes.api', json(?)) WHERE id=?")
        .run(JSON.stringify(active), before.provisioningRunId);
      for (const name of tools) expect((await client.callTool({ name })).isError).toBe(true);
    } finally { await client.close(); }
  } finally { f.close(); }
});

test("orphan diagnostics show the conflicting lane only in owner CLI status", async () => {
  const f = adoptionFixture();
  const client = new Client({ name: "orphan-status-test", version: "1" });
  const token = "a".repeat(32), config = join(f.home, "gateway.json");
  writeFileSync(config, JSON.stringify({ principals: [{ id: "alpha", role: "project", projects: ["alpha"], token }] }), { mode: 0o600 });
  const server = startGateway(config, 0, { database: f.db, orca: f.adapter() });
  try {
    const env = f.register("beta");
    f.json(["project", "deploy", "alpha"], {
      POD_ORCA_REPO_PATH: join(f.home, "alpha"), ORCA_AGENT_SESSION_ID: "existing-bot-chat",
    });
    expect(f.runAdopt(["adopt", f.bot.id, "--project", "alpha", "--yes"]).status).toBe(0);
    f.accept("pod-alpha-api");
    const orphan = f.state().bots.find(bot => bot.name === "pod-alpha-api")!;
    renameFakeBot(f, orphan.name);
    const { run } = f.store.beginDeployment(f.store.project("beta")!, { path: env.POD_ORCA_REPO_PATH, identity: "beta-checkout" });
    f.store.saveProvisioning(run, { bot: { name: orphan.name, id: orphan.id, state: "active", runId: "beta-run" },
      caller: "beta-caller", repoId: "beta-repo", runId: "beta-run" }, "active");
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
    const ownerReason = "Orca bot ID is already bound to beta / default";
    const scopedReason = "Orca bot is already bound to another lane";
    const diagnostic = (reason: string) => expect.objectContaining({
      name: "api", error: reason, orphanedBots: [expect.objectContaining({ id: orphan.id, reason })],
    });
    expect(f.json(["project", "status", "alpha"]).lanes).toContainEqual(diagnostic(ownerReason));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "bot", "mcp", f.bot.id, f.db],
      env: { ORCA_CLI_COMMAND: fakeOrca, POD_TEST_ORCA_STATE: join(f.home, "orca.json") } }));
    const result = await client.callTool({ name: "pod_get_project" }) as { content: { text: string }[] };
    const http = await fetch(`http://127.0.0.1:${server.port}/v1/projects/alpha/status`, { headers: { Authorization: `Bearer ${token}` } });
    expect(http.status).toBe(200);
    for (const text of [result.content[0]!.text, await http.text()]) {
      expect(text).not.toContain("beta / default");
      expect(JSON.parse(text).lanes).toContainEqual(diagnostic(scopedReason));
    }
    const redeploy = f.json(["project", "deploy", "alpha"], { ORCA_AGENT_SESSION_ID: "existing-bot-chat" });
    expect(JSON.stringify(redeploy)).not.toContain("beta / default");
    expect(redeploy.resources.lanes.api.orphanedBots[0].reason).toBe(scopedReason);
  } finally { await client.close(); await server.stop(true); f.close(); }
});

test("a confirmed adoption retries a lost Run receipt without duplicating tools, terminals or Runs", () => {
  const f = adoptionFixture();
  try {
    const args = [...f.args, "--yes"];
    const failed = f.runAdopt(args, { POD_TEST_LOST_RUN_RECEIPT: "1" });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/failed without a receipt/);
    const afterFailure = f.state();
    expect(afterFailure.runs).toHaveLength(1);
    expect(afterFailure.terminals).toHaveLength(1);
    expect(afterFailure.tools).toHaveLength(1);
    expect(f.store.project("alpha")?.state).toBe("degraded");
    expect(f.runAdopt(args).status).toBe(0);
    expect(f.state()).toEqual(afterFailure);
    expect(JSON.parse(f.store.latestProvisioning("alpha")!.resources).lanes.api).toMatchObject({
      runId: "run-1", bot: { id: f.bot.id, state: "active", runId: "run-1" },
    });
  } finally { f.close(); }
});

test("registered YAML projects post cards in agent sessions and activate from a headless service", async () => {
  const f = fixture();
  try {
    for (const id of ["alpha", "beta", "gamma"]) {
      const env = f.register(id);
      const args = ["project", "deploy", id];
      const pending = f.json(args, env);
      expect(pending).toMatchObject({ state: "awaiting_owner_acceptance", resources: { bot: { name: `pod-${id}` } } });
      expect(f.json(args, env)).toEqual(pending);
      expect(f.state().runs.map(run => run.objective).some(objective => objective.includes(id))).toBe(false);
      f.accept(pending.resources.bot.name);
      expect(f.json(args, env)).toMatchObject({ state: "awaiting_owner_acceptance", message: expect.stringContaining("background") });
      await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
      const active = f.json(args, env);
      expect(active).toMatchObject({ provisioningRunId: pending.provisioningRunId, state: "active", unchanged: true,
        resources: { bot: { state: "active", runId: active.resources.runId } } });
    }
    const state = f.state();
    for (const items of [state.bots, state.offers, state.repos, state.runs, state.terminals]) expect(items).toHaveLength(3);
  } finally { f.close(); }
});

test("an offer with a lost receipt still activates upon acceptance and a lost Run receipt is reconciled", async () => {
  const f = fixture();
  try {
    const env = f.register("alpha");
    const args = ["project", "deploy", "alpha"];
    expect(f.run(args, { ...env, POD_TEST_LOST_RECEIPT: "1" }).stderr).toContain("failed without a receipt");
    expect(f.state()).toMatchObject({ repos: [], runs: [], terminals: [], offers: [expect.objectContaining({ name: "pod-alpha" })] });
    expect(f.run(args, env).stderr).toContain("offer outcome is unknown");
    f.accept("pod-alpha");
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1", POD_TEST_LOST_RUN_RECEIPT: "1" }), noIssues);
    const interrupted = f.state();
    expect(interrupted.runs).toEqual([expect.objectContaining({ id: "run-1", coordinator_handle: "terminal-1" })]);
    expect(f.store.project("alpha")?.state).toBe("degraded");

    f.save({ ...interrupted, terminalListsWithoutLayouts: 1 });
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
    expect(f.store.project("alpha")?.state).toBe("active");
    expect(f.state()).toMatchObject({ offers: interrupted.offers, terminals: interrupted.terminals, runs: interrupted.runs });
  } finally { f.close(); }
});

test("a changed checkout cannot provision against an earlier card", async () => {
  const f = fixture();
  try {
    const env = f.register("alpha");
    f.json(["project", "deploy", "alpha"], env);
    f.accept("pod-alpha");
    renameSync(env.POD_ORCA_REPO_PATH, join(f.home, "old"));
    prepareCheckout(env.POD_ORCA_REPO_PATH, "fixtures/alpha");
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
    expect(f.store.project("alpha")?.state).toBe("awaiting_owner_acceptance");
    expect(f.state()).toMatchObject({ repos: [], runs: [], terminals: [] });
    expect(f.run(["project", "deploy", "alpha"], env).stderr).toContain("replaced while awaiting acceptance");
  } finally { f.close(); }
});

test("unknown templates, unsupported offers and shell callers cannot provision Orca resources", () => {
  const f = fixture();
  try {
    const path = join(f.home, "unknown-version.yaml");
    writeFileSync(path, readFileSync(join(fixtures, "alpha.yaml"), "utf8").replace("'0.1.0'", "'9.9.9'"));
    expect(f.run(["project", "deploy", "alpha"], f.register("alpha", path)).stderr).toContain("Unknown orchestrator template");
    const env = f.register("beta");
    expect(f.run(["project", "deploy", "beta"], { ...env, POD_TEST_UNSUPPORTED: "1" }).stderr).toContain("does not support ensureBot");
    expect(f.run(["project", "deploy", "beta"], { ...env, ORCA_AGENT_SESSION_ID: "" }).stderr).toContain("Start Pod with pod up");
    expect(f.state()).toEqual({ offers: [], bots: [], repos: [], terminals: [], runs: [] });
  } finally { f.close(); }
});

test("Atlas's installed tool reaches the loopback gateway and proposes the card in its Home Chat", async () => {
  const f = terminalFixture();
  const config = join(f.home, "gateway.json");
  writeFileSync(config, JSON.stringify({ principals: [] }), { mode: 0o600 });
  const server = startGateway(config, 0, { database: f.db, orca: f.adapter() });
  let proxied = 0;
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { proxied++; return new Response(null, { status: 502 }); } });
  const client = new Client({ name: "test-atlas", version: "1" });
  try {
    const mcpUrl = `http://127.0.0.1:${server.port}/mcp`;
    const env = { POD_ATLAS_MCP_URL: mcpUrl, ORCA_AGENT_SESSION_ID: "existing-bot-chat" };
    expect(f.json(["atlas", "deploy"], env)).toMatchObject({ state: "awaiting_owner_acceptance" });
    f.accept("Atlas");
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
    expect(f.store.activeAtlas()?.bot.id).toBe("bot-1");
    const tool = f.state().tools![0];
    expect(tool).toMatchObject({ botId: "bot-1", name: "pod", source: expect.stringContaining("atlas mcp") });
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "atlas", "mcp", f.db],
      env: { HOME: f.home, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: "" } }));
    expect((await client.listTools()).tools.find(tool => tool.name === "pod_propose_project")?.description).toMatch(/one .* card per new lane/i);
    const manifest = Bun.YAML.parse(readFileSync(join(fixtures, "alpha.yaml"), "utf8")) as Record<string, unknown>;
    const repoPath = prepareCheckout(join(f.home, "alpha"), "fixtures/alpha");
    const result = await client.callTool({ name: "pod_propose_project", arguments: { manifest, repoPath } });
    expect(result.isError).toBe(false);
    expect(f.state().offers[1]).toMatchObject({ name: "pod-alpha", chatId: "home-bot-1" });
    expect(f.state().repos).toEqual([]);

    f.accept("pod-alpha");
    await serviceCycle(f.store, f.adapter({ POD_TEST_OWNER_SERVICE: "1" }), noIssues);
    const portfolio = await client.callTool({ name: "pod_get_portfolio_status" });
    expect(JSON.parse((portfolio.content as { text: string }[])[0].text).projects).toEqual([
      { id: "alpha", name: "Alpha", state: "active", bot: { id: "bot-2", state: "active" }, workerStatus: {} },
    ]);
    expect((await client.listTools()).tools.map(tool => tool.name)).not.toContain("pod_remove_project");
    const denied = await client.callTool({ name: "pod_remove_project", arguments: { id: "alpha" } });
    expect(denied.isError).toBe(true);
    const token = readFileSync(`${f.db}.atlas-token`, "utf8");
    const headers = { Authorization: `Bearer ${token}` };
    for (const [method, action] of [["DELETE", "alpha"], ["POST", "alpha/remove"]]) {
      expect((await fetch(`http://127.0.0.1:${server.port}/v1/projects/${action}`, { method, headers })).status).toBe(404);
    }
    expect(f.store.project("alpha")?.state).toBe("active");
    expect(f.runFromTerminal([...removeAlpha, "--yes"], { POD_TEST_NO_ORCA: "1" }).status).toBe(0);
    const after = await client.callTool({ name: "pod_get_portfolio_status" });
    expect(JSON.parse((after.content as { text: string }[])[0].text).projects).toEqual([]);
    expect(f.store.activeAtlas()?.bot.id).toBe("bot-1");
    expect(proxied).toBe(0);
  } finally { await client.close(); await server.stop(true); await proxy.stop(true); f.close(); }
});

test("the Atlas tool refuses a stored endpoint outside the loopback gateway", () => {
  const f = fixture();
  try {
    f.store.beginAtlasDeployment("http://example.invalid:8787/mcp");
    f.store.saveAtlasDeployment({ id: "test-atlas", name: "Atlas", state: "active" }, "active");
    expect(f.run(["atlas", "mcp", f.db]).stderr).toContain("loopback");
  } finally { f.close(); }
});


test("the service CLI keeps its gateway available and reconnects Atlas on an interval", async () => {
  const f = fixture();
  const config = join(f.home, "gateway.json");
  writeFileSync(config, JSON.stringify({ principals: [] }), { mode: 0o600 });
  const child = spawn(process.execPath, [cli, "service", "run", f.db, config, "0"], {
    env: { HOME: f.home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, ORCA_CLI_COMMAND: fakeOrca,
      POD_TEST_ORCA_STATE: join(f.home, "orca.json"), POD_TEST_OWNER_SERVICE: "1" }, stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  try {
    const [value] = await once(child.stdout, "data");
    const origin = value.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    expect(origin).toBeDefined();
    expect(await (await fetch(`${origin}/v1/health`)).json()).toEqual({ ok: true });

    const settings = { ...serviceSettings(f.store.path, { home: f.home }), origin, port: Number(new URL(origin).port) };
    expect(await serviceStatus(settings, async () => ({ ok: true, output: "state = running" }))).toMatchObject({ healthy: true });
    expect(f.store.activeAtlas()).toBeNull();
    f.json(["atlas", "deploy"], { POD_ATLAS_MCP_URL: `${origin}/mcp`, ORCA_AGENT_SESSION_ID: "setup" });
    f.accept("Atlas");
    const deadline = Date.now() + 6500;
    while (!f.store.activeAtlas() && Date.now() < deadline) await Bun.sleep(50);
    expect(f.store.activeAtlas()?.bot.id).toBe("bot-1");
    expect(f.state().tools).toEqual([{ botId: "bot-1", name: "pod", source: expect.stringContaining("atlas mcp") }]);
  } finally {
    child.kill();
    await exited;
    f.close();
  }
}, 8500);
