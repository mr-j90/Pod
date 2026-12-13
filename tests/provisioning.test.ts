import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { pollGithubIssues } from "../src/beat";
import { tick } from "../src/scheduler";
import { Store } from "../src/store";
import type { OrcaFixture } from "./fixtures/provisioning/orca";
import { testSigner } from "./fixtures/approval-signer";
import { prepareCheckout } from "./fixtures/provisioning/checkout";

const fixtures = resolve(import.meta.dir, "fixtures/provisioning");
const testCli = resolve(import.meta.dir, "fixtures/pod-with-test-signer.ts");
const template = { name: "project-orchestrator", version: "0.1.0" };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pod-provisioning-"));
  const db = join(dir, "pod.sqlite"), stateFile = join(dir, "orca.json"), orca = join(fixtures, "orca.ts");
  const saveOrca = (state: OrcaFixture) => writeFileSync(stateFile, JSON.stringify(state));
  const orcaState = (): OrcaFixture => JSON.parse(readFileSync(stateFile, "utf8"));
  saveOrca({ repos: [], terminals: [], runs: [], offers: [], bots: [] });
  const cliEnv = (env: Record<string, string> = {}) => ({
    ...process.env, POD_DB: db, ORCA_CLI_COMMAND: orca, POD_ORCA_REPO_PATH: undefined, ...env,
  });
  function cli(args: string[], env: Record<string, string> = {}, cwd?: string) {
    const result = spawnSync(process.execPath, [testCli, ...args], {
      encoding: "utf8",
      env: cliEnv(env), cwd,
    });
    if (result.error) throw result.error;
    return result;
  }
  function json(args: string[], env?: Record<string, string>, cwd?: string) {
    const result = cli(args, env, cwd);
    if (result.status !== 0) throw new Error(result.stderr || `pod exited with ${result.status}`);
    return JSON.parse(result.stdout);
  }
  function prepareRepo(id: string) {
    return prepareCheckout(join(dir, id), `fixtures/${id}`);
  }
  function registerAndApprove(id: string, manifest = join(fixtures, `${id}.yaml`)) {
    const repoPath = prepareRepo(id);
    expect(json(["project", "register", manifest])).toMatchObject({ id, state: "draft" });
    const { id: approval } = json(["approvals", "request", id, "deploy"], { POD_ORCA_REPO_PATH: repoPath });
    json(["approvals", "resolve", approval, "approved"]);
  }
  const deploymentArgs = (id: string) => ["project", "deploy", id];
  const deploymentEnv = (id: string, extra: Record<string, string> = {}) => ({ POD_ORCA_REPO_PATH: join(dir, id), ...extra });
  function accept(name: string) {
    const state = orcaState();
    const offer = state.offers.find(offer => offer.name === name);
    if (!offer) throw new Error(`No offer for ${name}`);
    state.bots.push({ id: `bot-${state.bots.length + 1}`, name, specialty: offer.purpose });
    saveOrca(state);
  }
  return { dir, db, cliEnv, prepareRepo, registerAndApprove, cli, json, deploymentArgs, deploymentEnv, accept, orcaState, saveOrca };
}

test("CLI deploy approvals show and bind the original checkout across working directories", () => {
  const f = fixture();
  try {
    const checkout = f.prepareRepo("alpha");
    const other = prepareCheckout(join(f.dir, "other"), "fixtures/alpha");
    f.json(["project", "register", join(fixtures, "alpha.yaml")]);
    const request = f.json(["approvals", "request", "alpha", "deploy"], {}, checkout);
    expect(request.repoPath).toBe(checkout);
    f.json(["approvals", "resolve", request.id, "approved"]);
    const shell = { POD_TEST_SHELL: "1" };
    expect(f.cli(f.deploymentArgs("alpha"), { ...shell, POD_ORCA_REPO_PATH: other }).stderr).toContain("differs from the approved");
    expect(f.orcaState().repos).toEqual([]);
    expect(f.cli(f.deploymentArgs("alpha"), shell, other).stderr).toContain("Run this from a bot's chat.");
    expect(f.orcaState().repos).toEqual([{ id: "repo-alpha", path: checkout }]);

    renameSync(checkout, join(f.dir, "moved"));
    prepareCheckout(checkout, "fixtures/alpha");
    expect(f.cli(f.deploymentArgs("alpha")).stderr).toContain("checkout differs from the approved");
    expect(f.orcaState().offers).toEqual([]);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a signed replacement at the same checkout path activates with its own Orca Run", () => {
  const f = fixture();
  try {
    f.registerAndApprove("alpha");
    const args = f.deploymentArgs("alpha");
    const fromShell = f.deploymentEnv("alpha", { POD_TEST_SHELL: "1" });
    const deploy = () => f.json(args, f.deploymentEnv("alpha"));
    expect(f.cli(args, fromShell).stderr).toContain("Run this from a bot's chat.");
    const first = deploy();
    f.accept(first.resources.bot.name);
    expect(deploy()).toMatchObject({ state: "active", resources: { runId: "run-1" } });

    renameSync(join(f.dir, "alpha"), join(f.dir, "old-alpha"));
    const newCheckout = f.prepareRepo("alpha");
    const { id } = f.json(["approvals", "request", "alpha", "deploy"], { POD_ORCA_REPO_PATH: newCheckout });
    f.json(["approvals", "resolve", id, "approved"]);
    expect(f.cli(args, fromShell).stderr).toContain("Run this from a bot's chat.");
    const waiting = deploy();
    expect(waiting).toMatchObject({ state: "awaiting_owner_acceptance", resources: { runId: "run-2", caller: "terminal-2" } });
    expect(waiting.resources.bot.name).not.toBe(first.resources.bot.name);
    expect(deploy()).toEqual(waiting);
    f.accept(waiting.resources.bot.name);
    const updated = deploy();
    expect(updated).toMatchObject({ state: "active", resources: { runId: "run-2", bot: { state: "active", runId: "run-2" } } });
    expect(deploy()).toEqual({ ...updated, unchanged: true });
    expect(f.orcaState().runs.map(run => run.id)).toEqual(["run-1", "run-2"]);
    expect(f.orcaState().offers).toHaveLength(2);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("the fake signer CLI requires an explicit temporary database and the fake Orca executable", () => {
  const f = fixture();
  try {
    for (const env of [{ POD_DB: "" }, { ORCA_CLI_COMMAND: "orca" }, { POD_DB: join(f.dir, "..", "pod.sqlite") }]) {
      const result = f.cli(["--help"], env);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/test.*(database|Orca)/i);
    }
    const result = f.cli(["atlas", "mcp", join(f.dir, "other.sqlite")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("test database");
    expect(f.cli(["--help"]).status).toBe(0);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("Atlas deploy and status report an unreachable gateway and retain the deployed bot", async () => {
  const f = fixture();
  try {
    const args = ["atlas", "deploy"];
    const offline = { POD_TEST_NO_ORCA: "1" };
    expect(f.json([...args, "--dry-run"], offline)).toMatchObject({ dryRun: true, mcpUrl: "http://127.0.0.1:8787/mcp" });
    expect(f.json(["approvals", "list"])).toEqual([]);
    expect(f.json(["status"]).atlas).toBeNull();
    const pending = f.json(args, offline);
    expect(pending.state).toBe("awaiting_approval");
    expect(typeof pending.approvalId).toBe("string");
    expect(f.json(args, offline)).toEqual(pending);
    expect(f.json(["approvals", "list"])).toEqual([expect.objectContaining({ id: pending.approvalId, projectId: null, action: "deploy", state: "pending" })]);
    expect(f.orcaState().offers).toEqual([]);
    expect(existsSync(`${f.db}.atlas-token`)).toBe(false);
    f.json(["approvals", "resolve", pending.approvalId, "rejected"]);
    const temporary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const mcpUrl = `http://127.0.0.1:${temporary.port}/mcp`;
    await temporary.stop(true);
    const renewed = f.json(args, { POD_ATLAS_MCP_URL: mcpUrl });
    expect(renewed.approvalId).not.toBe(pending.approvalId);
    expect(renewed.mcpUrl).toBe(mcpUrl);
    expect(f.orcaState().offers).toEqual([]);
    f.json(["approvals", "resolve", renewed.approvalId, "approved"]);

    expect(f.cli(args, { POD_TEST_SHELL: "1" }).stderr).toContain("Run this from a bot's chat.");
    const waiting = f.json(args);
    expect(waiting).toMatchObject({ approvalId: renewed.approvalId, state: "awaiting_owner_acceptance", bot: { name: "Atlas", state: "awaiting_owner_acceptance" } });
    expect(f.json(args)).toEqual(waiting);
    expect(f.json(["status"]).atlas).toEqual(waiting);
    expect(f.orcaState().offers).toHaveLength(1);
    f.accept("Atlas");
    const offlineAtlas = f.json(args);
    expect(offlineAtlas).toMatchObject({ state: "degraded", error: expect.stringContaining("gateway"), bot: { id: "bot-1", name: "Atlas", state: "active" } });
    const tokenFile = `${f.db}.atlas-token`;
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    const token = readFileSync(tokenFile, "utf8");
    expect(f.json(args)).toEqual(offlineAtlas);
    expect(readFileSync(tokenFile, "utf8")).toBe(token);
    rmSync(tokenFile);
    expect(f.json(args, offline)).toEqual(offlineAtlas);
    expect(readFileSync(tokenFile, "utf8")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(f.json(["status"])).toMatchObject({ atlas: offlineAtlas, projects: [] });
    expect(offlineAtlas).not.toHaveProperty("token");
    expect(f.orcaState()).toMatchObject({ bots: [expect.objectContaining({ id: "bot-1" })], repos: [], runs: [], terminals: [],
      tools: [{ botId: "bot-1", name: "pod", source: expect.stringContaining("atlas mcp") }] });
    expect(f.orcaState().offers).toHaveLength(1);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("the installed Atlas tool reaches the gateway and posts the project offer in Atlas's Home Chat", async () => {
  const f = fixture();
  const config = join(f.dir, "gateway.json");
  writeFileSync(config, JSON.stringify({ principals: [] }), { mode: 0o600 });
  let proxied = 0;
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { proxied++; return new Response("Unexpected proxy request", { status: 502 }); } });
  const proxyUrl = `http://127.0.0.1:${proxy.port}`;
  const proxyEnv = { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl, NO_PROXY: "", no_proxy: "" };
  const env = f.cliEnv({ ...proxyEnv, POD_TEST_SHELL: "1", POD_TEST_ATLAS_GATEWAY: "1" });
  delete env.ORCA_AGENT_SESSION_ID;
  const gateway = Bun.spawn([process.execPath, testCli, "gateway", "serve", config, "0"], { env, stdout: "pipe", stderr: "inherit" });
  const client = new Client({ name: "test-atlas", version: "1" });
  try {
    const reader = gateway.stdout.getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    const { listening } = JSON.parse(new TextDecoder().decode(value));
    expect((await fetch(`${listening}/v1/atlas/health`, { proxy: false })).status).toBe(401);
    const args = ["atlas", "deploy"];
    const { approvalId } = f.json(args, { POD_ATLAS_MCP_URL: `${listening}/mcp` });
    f.json(["approvals", "resolve", approvalId, "approved"]);
    f.json(args);
    f.accept("Atlas");
    expect(f.json(args)).toMatchObject({ state: "active" });
    expect(f.json(["status"])).toMatchObject({ atlas: { state: "active" } });

    await client.connect(new StdioClientTransport({ command: process.execPath, args: [testCli, "atlas", "mcp", f.db], env: { ...proxyEnv, TMPDIR: tmpdir(), POD_DB: f.db, ORCA_CLI_COMMAND: join(fixtures, "orca.ts") } }));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(false);
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    };
    const manifest = Bun.YAML.parse(readFileSync(join(fixtures, "alpha.yaml"), "utf8"));
    const repoPath = f.prepareRepo("alpha");
    const proposed = await call("pod_propose_project", { manifest, repoPath });
    f.json(["approvals", "resolve", proposed.approvalId, "approved"]);
    const input = { id: "alpha" };
    expect((await call("pod_deploy_project", input)).state).toBe("awaiting_owner_acceptance");
    expect(f.orcaState().offers[1]).toMatchObject({ name: "pod-alpha", chatId: "home-bot-1" });
    f.accept("pod-alpha");
    expect((await call("pod_deploy_project", input)).state).toBe("active");
    expect((await call("pod_get_portfolio_status")).projects).toEqual([
      { id: "alpha", name: "Alpha", state: "active", bot: { id: "bot-2", state: "active" }, workerStatus: {} },
    ]);
    rmSync(`${f.db}.atlas-token`);
    expect(f.json(args)).toMatchObject({ state: "active" });
    expect((await call("pod_get_portfolio_status")).projects[0]).toMatchObject({ id: "alpha", state: "active" });
  } finally {
    await client.close();
    gateway.kill();
    await gateway.exited;
    await proxy.stop(true);
    rmSync(f.dir, { recursive: true, force: true });
    expect(proxied).toBe(0);
  }
});

test("the Atlas tool refuses a stored endpoint outside the loopback gateway", () => {
  const f = fixture();
  try {
    const url = "http://example.invalid:8787/mcp";
    const store = new Store(f.db, testSigner());
    try {
      store.resolveApproval(store.beginAtlasDeployment(url).approvalId, "approved");
      store.beginAtlasDeployment(url);
      store.saveAtlasDeployment({ id: "test-atlas", name: "Atlas", state: "active" }, "active");
    } finally { store.close(); }
    writeFileSync(`${f.db}.atlas-token`, "x".repeat(43), { mode: 0o600 });
    const result = f.cli(["atlas", "mcp", f.db]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("loopback");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("deploys and reapplies an Orca workspace with no terminals or visual layouts", () => {
  const f = fixture();
  try {
    f.registerAndApprove("alpha");
    const args = [...f.deploymentArgs("alpha"), "--json"];
    const shell = f.deploymentEnv("alpha", { POD_TEST_SHELL: "1" });
    const interrupted = f.cli(args, { ...shell, POD_TEST_LOST_RUN_RECEIPT: "1" });
    expect(interrupted.stderr).toContain("Orca orchestration run-create failed without a receipt");
    const provisioned = f.orcaState();
    expect(provisioned.terminals).toEqual([expect.objectContaining({ handle: "terminal-1", title: "Pod: alpha" })]);
    expect(provisioned.runs).toEqual([expect.objectContaining({ id: "run-1", coordinator_handle: "terminal-1" })]);

    f.saveOrca({ ...provisioned, terminalListsWithoutLayouts: 10 });
    expect(f.cli(args, shell).stderr).toContain("Orca returned no terminal layouts");
    expect(f.orcaState()).toMatchObject({ terminals: provisioned.terminals, runs: provisioned.runs });

    f.saveOrca({ ...provisioned, terminalListsWithoutLayouts: 1 });
    expect(f.cli(args, shell).stderr).toContain("Run this from a bot's chat.");
    const deploy = () => f.json(args, f.deploymentEnv("alpha"));
    const pending = deploy();
    expect(pending).toMatchObject({ state: "awaiting_owner_acceptance", resources: { caller: "terminal-1", runId: "run-1" } });
    f.accept(pending.resources.bot.name);
    const active = deploy();
    expect(active).toMatchObject({
      provisioningRunId: pending.provisioningRunId, state: "active",
      resources: { caller: "terminal-1", runId: "run-1", bot: { id: "bot-1", state: "active", runId: "run-1" } },
    });
    expect(deploy()).toEqual({ ...active, unchanged: true });
    expect(f.orcaState()).toMatchObject({ terminals: provisioned.terminals, runs: provisioned.runs });
    expect(f.orcaState().offers).toHaveLength(1);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("three approved manifests share a template and retain independent Orca and Beat resources", async () => {
  const f = fixture();
  const deploy = (id: string) => f.json(f.deploymentArgs(id), f.deploymentEnv(id));
  const status = (id: string) => f.json(["project", "status", id]);
  const cursorByRepo = {
    alpha: "2026-12-13T11:30:00.000Z",
    beta: "2026-12-13T11:35:00.000Z",
    gamma: "2026-12-13T11:40:00.000Z",
  };
  const requests: { repo: string; cursor?: string }[] = [];
  const poll: typeof pollGithubIssues = options => pollGithubIssues({
    ...options,
    fetch: async url => {
      const [, , owner, repo] = url.pathname.split("/");
      const updated_at = cursorByRepo[repo as keyof typeof cursorByRepo];
      if (owner !== "fixtures" || !updated_at) throw new Error(`Unknown fixture source ${url.pathname}`);
      requests.push({ repo, cursor: options.cursor });
      return Response.json([{ id: 1, number: 1, title: repo, state: "open", html_url: `https://github.com/fixtures/${repo}/issues/1`, updated_at }]);
    },
  });
  const runBeat = async (time: string) => {
    const store = new Store(f.db);
    try {
      return (await tick(store, { now: new Date(time), poll })).map(({ projectId, source, status }) => [projectId, source, status]);
    } finally { store.close(); }
  };
  function prepare(id: string) {
    f.registerAndApprove(id);
    const fromShell = f.cli(f.deploymentArgs(id), f.deploymentEnv(id, { POD_TEST_SHELL: "1" }));
    expect(fromShell.status).toBe(1);
    expect(fromShell.stderr).toContain("Run this from a bot's chat.");
  }
  function activate(id: string, pending = deploy(id)) {
    expect(pending).toMatchObject({ state: "awaiting_owner_acceptance", template, message: "awaiting owner acceptance" });
    expect(status(id)).toMatchObject({
      state: "awaiting_owner_acceptance",
      provisioning: [{ id: pending.provisioningRunId, state: pending.state, resources: pending.resources }],
    });
    f.accept(pending.resources.bot.name);
    const active = deploy(id);
    expect(active).toMatchObject({
      provisioningRunId: pending.provisioningRunId, state: "active", template,
      resources: { runId: pending.resources.runId, bot: { state: "active", runId: pending.resources.runId } },
    });
    expect(status(id)).toMatchObject({ state: "active", provisioning: [{ resources: active.resources }] });
    expect(deploy(id)).toEqual({ ...active, unchanged: true });
    return active;
  }
  try {
    prepare("alpha");
    expect(f.orcaState().offers).toEqual([]);
    const pending = deploy("alpha");
    expect(pending).toMatchObject({
      state: "awaiting_owner_acceptance",
      resources: { repoId: "repo-alpha", caller: "terminal-1", runId: "run-1", bot: { state: "awaiting_owner_acceptance", runId: "run-1" } },
    });
    expect(await runBeat("2026-12-13T12:00:00Z")).toEqual([]);
    expect(deploy("alpha")).toEqual(pending);
    expect(f.orcaState().offers).toHaveLength(1);
    const alpha = activate("alpha", pending);
    prepare("beta");
    const beta = activate("beta");
    expect(await runBeat("2026-12-13T12:00:00Z")).toEqual([
      ["alpha", "github:fixtures/alpha", "polled"],
      ["beta", "github:fixtures/beta", "polled"],
    ]);

    prepare("gamma");
    const gamma = activate("gamma");
    expect(status("alpha").provisioning[0].resources).toEqual(alpha.resources);
    expect(status("beta").provisioning[0].resources).toEqual(beta.resources);
    expect(await runBeat("2026-12-13T12:00:30Z")).toEqual([["gamma", "github:fixtures/gamma", "polled"]]);
    expect(await runBeat("2026-12-13T12:01:00Z")).toEqual([["alpha", "github:fixtures/alpha", "polled"]]);
    expect(await runBeat("2026-12-13T12:05:00Z")).toEqual([
      ["alpha", "github:fixtures/alpha", "polled"],
      ["beta", "github:fixtures/beta", "polled"],
    ]);
    expect(await runBeat("2026-12-13T12:10:30Z")).toEqual([
      ["alpha", "github:fixtures/alpha", "polled"],
      ["beta", "github:fixtures/beta", "polled"],
      ["gamma", "github:fixtures/gamma", "polled"],
    ]);
    expect(requests).toEqual([
      { repo: "alpha", cursor: undefined }, { repo: "beta", cursor: undefined }, { repo: "gamma", cursor: undefined },
      { repo: "alpha", cursor: cursorByRepo.alpha }, { repo: "alpha", cursor: cursorByRepo.alpha }, { repo: "beta", cursor: cursorByRepo.beta },
      { repo: "alpha", cursor: cursorByRepo.alpha }, { repo: "beta", cursor: cursorByRepo.beta }, { repo: "gamma", cursor: cursorByRepo.gamma },
    ]);
    const { bots, offers, repos, runs, terminals } = f.orcaState();
    for (const resources of [bots, offers, repos, runs, terminals]) expect(resources).toHaveLength(3);
    expect([alpha, beta, gamma].map(result => [result.resources.bot.id, result.resources.bot.runId])).toEqual([
      ["bot-1", "run-1"], ["bot-2", "run-2"], ["bot-3", "run-3"],
    ]);
    for (const [index, offer] of offers.entries()) {
      expect(offer.purpose).toContain(runs[index].id);
      expect(runs[index].objective).toContain(["alpha", "beta", "gamma"][index]);
    }
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("unknown template versions and unsupported offers fail before provisioning Orca resources", () => {
  const f = fixture();
  try {
    const path = join(f.dir, "unknown-version.yaml");
    writeFileSync(path, readFileSync(join(fixtures, "alpha.yaml"), "utf8").replace("'0.1.0'", "'9.9.9'"));
    f.registerAndApprove("alpha", path);
    f.registerAndApprove("beta");
    const unknown = f.cli(f.deploymentArgs("alpha"), f.deploymentEnv("alpha", { POD_TEST_SHELL: "1" }));
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("Unknown orchestrator template project-orchestrator@9.9.9");
    const unsupported = f.cli(f.deploymentArgs("beta"), f.deploymentEnv("beta", { POD_TEST_SHELL: "1", POD_TEST_UNSUPPORTED: "1" }));
    expect(unsupported.status).toBe(1);
    expect(unsupported.stderr).toContain("Orca runtime does not support ensureBot");
    const { offers, bots, repos, runs } = f.orcaState();
    expect({ offers, bots, repos, runs }).toEqual({ offers: [], bots: [], repos: [], runs: [] });
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a receiptless offer can be retried or reconciled if the bot is already accepted", () => {
  const f = fixture();
  try {
    f.registerAndApprove("alpha");
    const args = f.deploymentArgs("alpha");
    expect(f.cli(args, f.deploymentEnv("alpha", { POD_TEST_SHELL: "1" })).stderr).toContain("Run this from a bot's chat.");
    for (const exitCode of ["1", "0"]) {
      expect(f.cli(args, f.deploymentEnv("alpha", { POD_TEST_RECEIPTLESS_EXIT: exitCode })).stderr).toContain("failed without a receipt");
      expect(f.orcaState().offers).toEqual([]);
    }
    expect(f.cli(args, f.deploymentEnv("alpha", { POD_TEST_LOST_RECEIPT: "1" })).stderr).toContain("failed without a receipt");
    const [offer] = f.orcaState().offers;
    expect(offer.name).toBeTruthy();
    f.accept(offer.name);
    expect(f.json(args, f.deploymentEnv("alpha"))).toMatchObject({
      state: "active", resources: { runId: "run-1", bot: { id: "bot-1", state: "active", runId: "run-1" } },
    });
    expect(f.orcaState().offers).toEqual([offer]);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
