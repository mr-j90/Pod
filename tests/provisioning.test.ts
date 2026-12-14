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
import type { OrcaFixture } from "./fixtures/provisioning/orca";
import { prepareCheckout } from "./fixtures/provisioning/checkout";

const fixtures = resolve(import.meta.dir, "fixtures/provisioning");
const cli = resolve(import.meta.dir, "../src/cli.ts");
const fakeOrca = join(fixtures, "orca.ts");
const noIssues = { poll: async () => ({ issues: [] }) };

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
