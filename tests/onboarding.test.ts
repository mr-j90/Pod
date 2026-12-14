import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { OrcaAdapter } from "../src/orca";
import { startGateway } from "../src/gateway";
import { Store } from "../src/store";
import { serviceCycle, up, down, serviceStatus, serviceSettings } from "../src/service";
import { readAtlasToken } from "../src/atlas";
import { prepareCheckout } from "./fixtures/provisioning/checkout";

const fixtureOrca = resolve("tests/fixtures/provisioning/orca.ts");
const response = (result: object) => JSON.stringify({ ok: true, result });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "pod-onboarding-"));
  const store = new Store(join(home, ".pod", "pod.sqlite"));
  const calls: string[][] = [];
  const bots: { name: string; id: string; specialty?: string }[] = [];
  const offers = new Map<string, string>();
  const status = async () => response({ app: { running: true }, runtime: { state: "ready", reachable: true, capabilities: [
    "orchestration.contract.v1", "project-host-setup.v1", "bots.create.v1", "bots.create-offer-agent.v1", "worktree.create-idempotency.v1",
  ] } });
  const orca = new OrcaAdapter(status, undefined, undefined, async (args, chat) => {
    calls.push([...args]);
    const flag = (key: string) => args[args.indexOf(key) + 1]!;
    const verb = args.slice(0, 2).join(" ");
    switch (verb) {
      case "bot list": return response({ bots });
      case "orchestration send":
        expect(flag("--to")).toBe("bot:pod-pod");
        expect(flag("--type")).toBe("handoff");
        expect(flag("--body")).toContain("atlas deploy");
        return response({ message: "handoff sent" });
      case "bot chats": return response({ chats: [{ id: "atlas-home", home: true, homeOf: "owner" }] });
      case "bot create":
        expect(args).toContain("--offer");
        expect(chat).toBe("atlas-home");
        offers.set(flag("--name"), flag("--purpose"));
        return response({ offered: true, message: "Owner card posted" });
      case "repo list": return response({ repos: [] });
      case "repo add": return response({ repo: { id: "repo" } });
      case "terminal list": return response({ terminals: [] });
      case "terminal create": return response({ terminal: { handle: "coordinator" } });
      case "orchestration run-list": return response({ runs: [] });
      case "orchestration run-create":
        expect(chat).toBeUndefined();
        expect(flag("--from")).toBe("coordinator");
        return response({ run: { id: "run-new" } });
      case "orchestration task-create":
        expect(flag("--run")).toMatch(/^run_(ee00963046ab)$|^run-new$/);
        expect(flag("--task-title")).toBe("GitHub mr-j90/pod-live-test-a#7");
        return response({ task: { id: "task-7" } });
      default: throw new Error(`Unexpected fake Orca command ${verb}`);
    }
  });
  const mutations = () => calls.map(args => args.slice(0, 2).join(" ")).filter(verb =>
    ["bot create", "repo add", "terminal create", "orchestration run-create", "orchestration send"].includes(verb));
  return { home, store, calls, bots, offers, mutations, orca, close() { store.close(); rmSync(home, { force: true, recursive: true }); } };
}

test("up installs one private login service, repairs it and requests the Atlas card once", async () => {
  const f = fixture();
  const path = `${join(f.home, ".bun/bin")}:/usr/bin`;
  const settings = serviceSettings(f.store, { home: f.home, path, orcaCommand: fixtureOrca });
  let state: "missing" | "running" | "stopped" = "missing";
  const calls: string[] = [];
  const launchctl = async (args: string[]) => {
    calls.push(args[0]);
    if (args[0] === "print") return state === "missing" ? { ok: false, output: "Could not find service" } : { ok: true, output: `state = ${state === "running" ? "running" : "not running"}` };
    if (args[0] === "bootstrap" || args[0] === "kickstart") state = "running";
    if (args[0] === "bootout") state = "missing";
    return { ok: true, output: "" };
  };
  try {
    f.bots.push({ id: "existing", name: "pod-pod" });
    const start = () => up(f.store, f.orca, settings, launchctl);
    expect(await start()).toMatchObject({ next: expect.stringContaining("pod-pod") });
    expect(await start()).toMatchObject({ next: expect.stringContaining("pod-pod") });
    const tokenPath = `${f.store.path}.atlas-token`;
    const token = readAtlasToken(f.store.path);
    expect(token).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(statSync(settings.config).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(settings.config, "utf8"))).toEqual({ principals: [] });
    const plist = readFileSync(settings.plist, "utf8");
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain(f.store.path);
    expect(plist).toContain(settings.config);
    expect(plist).not.toContain(token!);
    expect(statSync(join(f.home, ".bun/bin/pod")).isFile()).toBe(true);
    expect(calls.filter(call => call === "bootstrap")).toEqual(["bootstrap"]);
    expect(f.mutations()).toEqual(["orchestration send"]);

    state = "stopped";
    expect(await serviceStatus(settings, launchctl)).toMatchObject({ running: false, healthy: false });
    await start();
    expect(calls.filter(call => call === "kickstart")).toEqual(["kickstart"]);
    expect(readAtlasToken(f.store.path)).toBe(token);
    await down(settings, launchctl);
    await down(settings, launchctl);
    expect(calls.filter(call => call === "bootout")).toEqual(["bootout"]);
    expect(await serviceStatus(settings, launchctl)).toMatchObject({ running: false, healthy: false });
    await start();
    expect(calls.filter(call => call === "bootstrap")).toEqual(["bootstrap", "bootstrap"]);
    expect(f.mutations()).toEqual(["orchestration send"]);
  } finally { f.close(); }
});

test("with no existing bot, up gives a single Orca UI step and the service binds Atlas after creation", async () => {
  const f = fixture();
  const settings = serviceSettings(f.store, { home: f.home, path: "/usr/bin", orcaCommand: fixtureOrca });
  const launchctl = async ([verb]: string[]) => verb === "print" ? { ok: false, output: "Could not find service" } : { ok: true, output: "" };
  const attached: string[] = [];
  f.orca.ensureBotTool = async id => { attached.push(id); };
  try {
    expect(await up(f.store, f.orca, settings, launchctl)).toMatchObject({ next: expect.stringMatching(/create.*Atlas.*Orca/i) });
    expect(readFileSync(join(f.home, process.env.SHELL?.endsWith("/bash") ? ".bash_profile" : ".zprofile"), "utf8")).toContain(".bun/bin");
    expect(f.mutations()).toEqual([]);
    await serviceCycle(f.store, f.orca);
    expect(attached).toEqual([]);
    f.bots.push({ name: "Atlas", id: "owner-atlas" });
    await serviceCycle(f.store, f.orca);
    await serviceCycle(f.store, f.orca);
    expect(f.store.activeAtlas()?.bot.id).toBe("owner-atlas");
    expect(attached).toEqual(["owner-atlas"]);
  } finally { f.close(); }
});

test("Atlas asks for one card, and only the service provisions its accepted bot and dispatches on schedule", async () => {
  const f = fixture();
  const config = join(f.home, "gateway.json");
  writeFileSync(config, JSON.stringify({ principals: [
    { id: "atlas", role: "atlas", projects: [], discoverProjects: true, token: "a".repeat(32) },
    { id: "project", role: "project", projects: ["project"], token: "p".repeat(32) },
  ] }), { mode: 0o600 });
  const clones: string[] = [];
  const server = startGateway(config, 0, { orca: f.orca, database: f.store.path, clone: async (repository, path) => { clones.push(repository); prepareCheckout(path, repository); } });
  let workerDone = false;
  f.orca.dispatchWorker = async (_, taskId) => ({ dispatchId: `dispatch-${taskId}`, worktree: join(f.home, "worker") });
  f.orca.getExecutionStatus = async () => workerDone ? { state: "succeeded", evidence: { kind: "worker_report", report: "complete" } } : undefined;
  const pollCalls: string[] = [];
  const cycle = (seconds: number) => serviceCycle(f.store, f.orca, {
    now: new Date(Date.UTC(2026, 11, 14, 0, 0, seconds)),
    poll: async ({ owner, repo }) => {
      pollCalls.push(`${owner}/${repo}`);
      return { issues: [
        { sourceId: "6", number: 6, title: "Ignore me", state: "open", updatedAt: "2026-12-14T00:00:00.000Z", url: "https://github.com/unused" },
        { sourceId: "7", number: 7, title: "[pod-e2e] Issue", state: "open", updatedAt: "2026-12-14T00:00:00.000Z", url: "https://github.com/unused" },
      ] };
    },
  });
  const request = (path: string, body: object, token = "a".repeat(32)) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify(body),
  });
  const repository = "mr-j90/pod-live-test-a";
  try {
    f.store.beginAtlasDeployment(`http://127.0.0.1:${server.port}/mcp`);
    f.store.saveAtlasDeployment({ name: "Atlas", state: "active", id: "atlas" }, "active");
    expect((await request("/v1/projects/propose", { repository }, "p".repeat(32))).status).toBe(403);
    expect((await request("/v1/projects/propose", { repository: "../bad" })).status).toBe(400);
    expect((await request("/v1/projects/propose", { repository, accepted: true })).status).toBe(400);
    expect(f.mutations()).toEqual([]);

    const rpc = (name: string, args: object) => request("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const result = await (await rpc("pod_add_project", { repository })).json();
    const pending = JSON.parse(result.result.content[0].text);
    expect(pending).toMatchObject({ state: "awaiting_owner_acceptance", resources: { bot: { name: "pod-pod-live-test-a" } } });
    expect(pending.resources).not.toHaveProperty("runId");
    expect(JSON.parse(f.store.project("pod-live-test-a")!.manifest).spec).toMatchObject({
      beat: { enabled: true, pollingInterval: "1m" }, execution: { maxConcurrentWorkers: 1 },
      integrations: { github: { repositories: [repository], issueTitlePrefix: "[pod-e2e]" } },
    });
    expect(clones).toEqual([repository]);
    expect(f.mutations()).toEqual(["bot create"]);

    const name = pending.resources.bot.name;
    const purpose = f.offers.get(name)!;
    f.offers.delete(name); // The owner declines. Orca's roster stays unchanged.
    await cycle(0);
    expect(f.mutations()).toEqual(["bot create"]);
    expect(pollCalls).toEqual([]);
    expect(f.store.workers()).toEqual([]);
    expect((await request("/v1/projects/pod-live-test-a/deploy", { accepted: true })).status).toBe(404);
    expect((await (await rpc("pod_deploy_project", { id: "pod-live-test-a", accepted: true })).json()).result.isError).toBe(true);
    f.bots.push({ name, id: "other-bot", specialty: "Same name, unrelated purpose" });
    await cycle(5);
    expect(f.mutations()).toEqual(["bot create"]);

    f.bots.splice(0, 1, { name, id: "owner-accepted", specialty: purpose });
    await cycle(10);
    expect(f.mutations()).toEqual(["bot create", "repo add", "terminal create", "orchestration run-create"]);
    expect(f.store.provisioningRuns("pod-live-test-a")[0]).toMatchObject({ state: "active", resources: expect.stringContaining("owner-accepted") });
    expect(f.store.workers("pod-live-test-a")).toEqual([expect.objectContaining({ state: "running", sourceId: "7", runId: "run-new" })]);
    workerDone = true;
    await cycle(15);
    expect(f.store.workers("pod-live-test-a")).toEqual([expect.objectContaining({ state: "succeeded", evidence: expect.stringContaining("complete") })]);
    expect(pollCalls).toEqual([repository]);
    await cycle(70);
    expect(pollCalls).toEqual([repository, repository]);
    expect(f.mutations()).toHaveLength(4);
  } finally { await server.stop(true); f.close(); }
});
