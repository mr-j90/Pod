import { expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startGateway } from "../src/gateway";
import { OrcaAdapter } from "../src/orca";
import { serviceCycle, serviceSettings, serviceStatus } from "../src/service";
import { Store } from "../src/store";
import { parseManifest } from "../src/core";
import { dispatchIssues } from "../src/orchestrator";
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

test("lane manifests validate optional caps and reject overlapping matches and duplicate names", () => {
  expect(parseManifest(laneManifest([apiLane, webLane])).id).toBe("alpha");
  expect(() => parseManifest(laneManifest([apiLane, { ...webLane, name: "api" }]))).toThrow(/duplicate.*api/i);
  expect(() => parseManifest(laneManifest([apiLane, { name: "other", match: { labels: ["API"] } }]))).toThrow(/overlap.*label.*api/i);
  expect(() => parseManifest(laneManifest([webLane, { name: "other", match: { titlePrefix: "[web] docs" } }]))).toThrow(/overlap.*titlePrefix/i);
  expect(() => parseManifest(laneManifest([{ name: "empty", match: {} }]))).toThrow(/match/);
  expect(() => parseManifest(laneManifest([{ ...apiLane, maxConcurrentWorkers: 0 }]))).toThrow(/api.*maxConcurrentWorkers/);
  expect(() => parseManifest(laneManifest([apiLane], { limit: 0 }))).toThrow(/execution.maxConcurrentWorkers/);
});

test("each lane requires its own card proof and uses its own Run", async () => {
  const f = fixture();
  try {
    const path = join(f.home, "lanes.yaml");
    writeFileSync(path, JSON.stringify(laneManifest([apiLane, webLane])));
    expect(f.json(["project", "plan", path])).toMatchObject({ valid: true, actions: ["register draft", "post Orca bot cards"] });
    const env = f.register("alpha", path);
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
      { id: "wrong-marker", name: "pod-alpha", specialty: apiProof },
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
    const env = f.register("alpha");
    const deploy = ["project", "deploy", "alpha"];
    f.json(deploy, env);
    f.accept("pod-alpha");
    const orca = f.adapter({ POD_TEST_OWNER_SERVICE: "1" });
    let finished = false;
    orca.ensureTask = async (_, task) => task.title;
    orca.dispatchWorker = async (_, taskId) => ({ dispatchId: taskId, worktree: join(f.home, "worker") });
    orca.getExecutionStatus = async worker => finished ? { state: "succeeded", evidence: { kind: "worker_report", report: worker.runId } } : undefined;
    const cycle = () => serviceCycle(f.store, orca, noIssues);
    await cycle();
    const original = f.state();
    const path = join(f.home, "lanes.yaml");
    const update = (lanes: unknown[]) => {
      writeFileSync(path, JSON.stringify(laneManifest(lanes)));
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
    update([]);
    ingest(3, "After removal", ["api"]);
    finished = true;
    await cycle();
    expect(f.store.workers("alpha").map(({ sourceId, lane, state }) => [sourceId, lane, state])).toEqual([
      ["1", "default", "succeeded"], ["2", "api", "succeeded"], ["3", "default", "running"],
    ]);
    f.json(deploy, env);
    expect(f.state()).toEqual(withApi);
  } finally { await server.stop(true); f.close(); }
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
    ingest(5, "[web] Multiple matches", ["api"]);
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
    const starting = f.store.workers("alpha").find(worker => worker.sourceId === "2")!;
    f.store.db.query("UPDATE worker_runs SET state='starting', starting_at=0 WHERE id=?").run(starting.id);
    f.store.expireStartingWorkers(new Date());
    await dispatch();
    expect(started).toContainEqual(["4", "run-1", "base-model"]);
    expect(f.store.workers("alpha").map(({ sourceId, lane, state }) => [sourceId, lane, state])).toEqual([
      ["1", "api", "succeeded"], ["3", "web", "running"], ["2", "api", "failed"], ["4", "default", "running"],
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
      { number: 1, title: "API", labels: ["api"] }, { number: 2, title: "[web] Page" }, { number: 3, title: "No match" },
    ].map(issue => ({ ...issue, sourceId: String(issue.number), state: "open", updatedAt }));
    f.store.ingestIssues("alpha", "github:fixtures/alpha", issues, undefined);
    const workers = await dispatchIssues(f.store, orca, "alpha");
    expect(workers.map(({ sourceId, lane }) => [sourceId, lane])).toEqual([["1", "api"], ["2", "web"]]);
  } finally { f.close(); }
});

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
    const offer = orca.offers.find(offer => offer.name === name);
    if (!offer) throw new Error(`No offer for ${name}`);
    orca.bots.push({ id: `bot-${orca.bots.length + 1}`, name, specialty: offer.purpose });
    save(orca);
  };
  const register = (id: string, manifest = join(fixtures, `${id}.yaml`)) => {
    const repoPath = prepareCheckout(join(home, id), `fixtures/${id}`);
    expect(json(["project", "register", manifest])).toMatchObject({ id, state: "draft" });
    return { POD_ORCA_REPO_PATH: repoPath, ORCA_AGENT_SESSION_ID: "existing-bot-chat" };
  };
  return { home, db, store, run, json, state, save, adapter, accept, register, close() { store.close(); rmSync(home, { force: true, recursive: true }); } };
}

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
  const f = fixture();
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

    const settings = { ...serviceSettings(f.store, { home: f.home }), origin, port: Number(new URL(origin).port) };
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
