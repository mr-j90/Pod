import { expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { OrcaAdapter } from "../src/orca";
import { startGateway } from "../src/gateway";
import { deployProject } from "../src/orchestrator";
import { readManifest } from "../src/core";
import { Store } from "../src/store";
import { serviceCycle, up, down, serviceStatus, serviceSettings } from "../src/service";
import { deployAtlas, requestAtlas, readAtlasToken } from "../src/atlas";
import { prepareCheckout } from "./fixtures/provisioning/checkout";

const fixtureOrca = resolve("tests/fixtures/provisioning/orca.ts");
const response = (result: object) => JSON.stringify({ ok: true, result });
const noIssues = { poll: async () => ({ issues: [] }) };
const missing = { ok: false, output: "Could not find service" };
const running = { ok: true, output: "state = running" };
const ephemeral = () => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true }) });
async function unusedSettings(store: Store, home: string, path = "/usr/bin") {
  const listener = ephemeral();
  const { port } = listener;
  await listener.stop(true);
  return { ...serviceSettings(store.path, { home, path, orcaCommand: fixtureOrca }), origin: `http://127.0.0.1:${port}`, port };
}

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
        if (flag("--name") !== "Atlas") expect([undefined, "atlas-home"]).toContain(chat);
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
  const settings = await unusedSettings(f.store, f.home, path);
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
    const start = () => up(f.store.path, f.orca, settings, launchctl);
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

test("only up upgrades an old service database after its in-flight dispatcher exits", async () => {
  const f = fixture();
  const settings = await unusedSettings(f.store, f.home);
  await up(f.store.path, f.orca, settings, async ([verb]) => verb === "print" ? missing : running);
  const plist = readFileSync(settings.plist, "utf8");
  const project = { ...readManifest(resolve("tests/fixtures/provisioning/alpha.yaml")), state: "active" as const };
  f.store.register(project);
  const { run } = f.store.beginDeployment(project);
  const resources = { runId: "existing-run", caller: "coordinator", repoId: "repo",
    bot: { name: "pod-alpha", id: "existing-bot", state: "active" as const, runId: "existing-run" } };
  f.store.saveProvisioning(run, resources, "active");
  f.store.ingestIssues("alpha", "github:fixtures/alpha", [
    { sourceId: "1", number: 1, title: "Old reservation", state: "open", updatedAt: "2026-01-01T00:00:00Z" },
    { sourceId: "2", number: 2, title: "Next issue", state: "open", updatedAt: "2026-01-01T00:00:00Z" },
  ], undefined);
  f.store.db.exec(`DROP TABLE worker_runs;
    DROP TABLE task_refs;
    CREATE TABLE task_refs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, event_id TEXT NOT NULL, source TEXT NOT NULL,
      source_id TEXT NOT NULL, task_id TEXT UNIQUE, UNIQUE(project_id, source, source_id));
    CREATE TABLE worker_runs (id TEXT PRIMARY KEY, task_ref_id TEXT UNIQUE REFERENCES task_refs(id), run_id TEXT NOT NULL,
      dispatch_id TEXT UNIQUE, state TEXT NOT NULL, worktree TEXT, evidence TEXT, starting_at INTEGER);
    PRAGMA user_version=0;`);
  const retired = join(f.home, "old-worker-exited");
  const old = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    import { writeFileSync } from "node:fs";
    const db = new Database(process.argv.at(-2));
    db.exec(\`INSERT INTO task_refs (id, project_id, event_id, source, source_id)
      SELECT 'old-ref', project_id, id, source, source_id FROM events WHERE source_id='1'
      ON CONFLICT(project_id, source, source_id) DO NOTHING;
      INSERT INTO worker_runs VALUES ('old-worker', 'old-ref', 'existing-run', NULL, 'starting', NULL, NULL, 0);\`);
    process.on("SIGTERM", () => setTimeout(() => {
      writeFileSync(process.argv.at(-1), JSON.stringify(db.query("PRAGMA user_version").get()));
      db.close();
      process.exit(0);
    }, 150));
    console.log("reserved");
    setInterval(() => {}, 1000);
  `, f.store.path, retired], { stdout: "pipe" });
  try {
    const output = await old.stdout.getReader().read();
    expect(new TextDecoder().decode(output.value)).toContain("reserved");
    const ordinary = spawnSync(process.execPath, [resolve("src/cli.ts"), "projects", "list"], {
      env: { ...process.env, POD_DB: f.store.path }, encoding: "utf8",
    });
    expect(ordinary.status).toBe(1);
    expect(ordinary.stderr).toMatch(/run pod up/i);
    writeFileSync(settings.config, '{"principals":[]}\n', { mode: 0o600 });
    let gateway: ReturnType<typeof startGateway> | undefined;
    try {
      expect(() => { gateway = startGateway(settings.config, 0, { database: f.store.path, orca: f.orca }); }).toThrow(/run pod up/i);
    } finally { await gateway?.stop(true); }
    const readVersion = () => {
      const db = new Database(f.store.path, { readonly: true });
      try { return db.query("PRAGMA user_version").get(); } finally { db.close(); }
    };
    const commands: string[] = [];
    let loaded = true;
    const launch = async ([verb]: string[]) => {
      if (verb === "print") return loaded ? { ok: true, output: `state = running\npid = ${old.pid}` } : missing;
      commands.push(verb);
      if (verb === "bootout") {
        expect(readVersion()).toEqual({ user_version: 0 });
        loaded = false;
        old.kill("SIGTERM");
      }
      if (verb === "bootstrap") {
        expect(JSON.parse(readFileSync(retired, "utf8"))).toEqual({ user_version: 0 });
        expect(readVersion()).not.toEqual({ user_version: 0 });
      }
      return { ok: true, output: "" };
    };
    expect(await up(f.store.path, f.orca, settings, launch)).toMatchObject({ service: "started" });
    expect(commands).toEqual(["bootout", "bootstrap"]);
    expect(readFileSync(settings.plist, "utf8")).toBe(plist);
    expect(f.store.latestProvisioning("alpha")).toMatchObject({ id: run.id, resources: JSON.stringify(resources) });
    const dispatched: string[] = [];
    f.orca.ensureTask = async (_, { title }) => title;
    f.orca.dispatchWorker = async ({ runId }, taskId) => {
      dispatched.push(runId);
      return { dispatchId: taskId, worktree: f.home };
    };
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.workers("alpha").map(({ sourceId, state }) => [sourceId, state])).toEqual([["1", "failed"], ["2", "running"]]);
    expect(dispatched).toEqual(["existing-run"]);
  } finally {
    if (old.exitCode === null) old.kill("SIGKILL");
    await old.exited;
    f.close();
  }
});

test("with no existing bot, up explains how to post an Atlas card from a setup bot", async () => {
  const f = fixture();
  const settings = await unusedSettings(f.store, f.home);
  const launchctl = async ([verb]: string[]) => verb === "print" ? missing : running;
  const attached: string[] = [];
  f.orca.ensureBotTool = async id => { attached.push(id); };
  try {
    expect(await up(f.store.path, f.orca, settings, launchctl)).toMatchObject({ next: expect.stringMatching(/create.*Pod Setup.*Orca.*atlas deploy/i) });
    expect(f.mutations()).toEqual([]);
    f.bots.push({ name: "Pod Setup", id: "setup" });
    await deployAtlas(f.store, f.orca, false);
    await serviceCycle(f.store, f.orca, noIssues);
    expect(attached).toEqual([]);
    f.bots.push({ name: "Atlas", id: "owner-atlas", specialty: f.offers.get("Atlas") });
    await serviceCycle(f.store, f.orca, noIssues);
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.activeAtlas()?.bot.id).toBe("owner-atlas");
    expect(attached).toEqual(["owner-atlas"]);
  } finally { f.close(); }
});

test("an unrelated Atlas name collision reports what to do and cannot attach the Pod tool", async () => {
  const f = fixture();
  const tools: string[] = [];
  f.orca.ensureBotTool = async id => { tools.push(id); };
  try {
    f.bots.push({ name: "Atlas", id: "unrelated", specialty: "Unrelated purpose" });
    await expect(deployAtlas(f.store, f.orca, false)).rejects.toThrow(/rename.*Atlas/i);
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.activeAtlas()).toBeNull();
    expect(tools).toEqual([]);
    expect(f.mutations()).toEqual([]);
  } finally { f.close(); }
});

test("Atlas ignores matching markers on bots whose IDs predate the offer", async () => {
  const f = fixture();
  const tools: string[] = [];
  f.orca.ensureBotTool = async id => { tools.push(id); };
  try {
    f.bots.push({ name: "Existing", id: "preexisting" });
    await deployAtlas(f.store, f.orca, false);
    const specialty = f.offers.get("Atlas")!;
    f.bots.splice(0, 1, { id: "preexisting", name: "Atlas", specialty });
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.activeAtlas()).toBeNull();
    expect(tools).toEqual([]);
    f.bots[0].id = "accepted";
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.activeAtlas()?.bot.id).toBe("accepted");
    expect(tools).toEqual(["accepted"]);
  } finally { f.close(); }
});

test("an Atlas recipient can post the card while pod up is sending its handoff", async () => {
  const f = fixture();
  try {
    f.bots.push({ name: "pod-pod", id: "recipient" });
    let handoffs = 0;
    f.orca.requestBotOffer = async () => {
      handoffs++;
      await deployAtlas(f.store, f.orca, false);
      return {};
    };
    await requestAtlas(f.store, f.orca);
    expect(f.mutations()).toEqual(["bot create"]);
    expect(f.store.atlasStatus()?.bot?.state).toBe("awaiting_owner_acceptance");
    await requestAtlas(f.store, f.orca);
    expect(handoffs).toBe(1);
  } finally { f.close(); }
});

test("pod up retries a handoff after the waiting window if the recipient never posted a card", async () => {
  const f = fixture();
  try {
    setSystemTime(new Date("2026-12-14T00:00:00Z"));
    f.bots.push({ name: "pod-pod", id: "recipient" });
    await requestAtlas(f.store, f.orca);
    await requestAtlas(f.store, f.orca);
    expect(f.mutations()).toEqual(["orchestration send"]);
    setSystemTime(new Date("2026-12-14T00:06:00Z"));
    await requestAtlas(f.store, f.orca);
    expect(f.mutations()).toEqual(["orchestration send", "orchestration send"]);
  } finally { setSystemTime(); f.close(); }
});

test("a later pod up can re-offer Atlas after the first card is declined", async () => {
  const f = fixture();
  const attached: string[] = [];
  f.orca.ensureBotTool = async id => { attached.push(id); };
  try {
    setSystemTime(new Date("2026-12-14T00:00:00Z"));
    f.bots.push({ name: "pod-pod", id: "recipient" });
    f.orca.requestBotOffer = async () => {
      await deployAtlas(f.store, f.orca, false);
      return {};
    };
    await requestAtlas(f.store, f.orca);
    const stale = f.offers.get("Atlas");
    f.offers.delete("Atlas");
    setSystemTime(new Date("2026-12-14T00:06:00Z"));
    await requestAtlas(f.store, f.orca);
    expect(f.mutations()).toEqual(["bot create", "bot create"]);
    const current = f.offers.get("Atlas");
    expect(current).toBeDefined();
    expect(current).not.toBe(stale);
    f.bots.push({ name: "Atlas", id: "stale-acceptance", specialty: stale });
    await serviceCycle(f.store, f.orca, noIssues);
    expect(attached).toEqual([]);
    expect(f.store.activeAtlas()).toBeNull();

    f.bots.splice(1, 1, { name: "Atlas", id: "current-acceptance", specialty: current });
    await serviceCycle(f.store, f.orca, noIssues);
    expect(attached).toEqual(["current-acceptance"]);
    expect(f.store.activeAtlas()?.bot.id).toBe("current-acceptance");
  } finally { setSystemTime(); f.close(); }
});

test("a project bot ID from before the offer cannot provision even with the matching purpose", async () => {
  const f = fixture();
  try {
    f.store.register(readManifest(resolve("tests/fixtures/provisioning/alpha.yaml")));
    const repoPath = prepareCheckout(join(f.home, "alpha"), "fixtures/alpha");
    f.bots.push({ id: "preexisting", name: "Existing" });
    await deployProject(f.store, f.orca, "alpha", { repoPath });
    f.bots.splice(0, 1, { id: "preexisting", name: "pod-alpha", specialty: f.offers.get("pod-alpha") });
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.project("alpha")?.state).toBe("awaiting_owner_acceptance");
    expect(f.mutations()).toEqual(["bot create"]);
    f.bots[0].id = "accepted";
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.project("alpha")?.state).toBe("active");
  } finally { f.close(); }
});

test("duplicate offer markers are ambiguous even when only one bot has the offered name", async () => {
  const f = fixture();
  try {
    for (const id of ["alpha", "beta"]) {
      f.store.register(readManifest(resolve(`tests/fixtures/provisioning/${id}.yaml`)));
      const repoPath = prepareCheckout(join(f.home, id), `fixtures/${id}`);
      await deployProject(f.store, f.orca, id, { repoPath });
    }
    const alpha = f.offers.get("pod-alpha");
    const beta = f.offers.get("pod-beta");
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();
    expect(alpha).not.toBe(beta);

    f.bots.push({ id: "accepted-alpha", name: "pod-alpha", specialty: alpha },
      { id: "wrong-beta", name: "pod-beta", specialty: alpha });
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.project("alpha")?.state).toBe("awaiting_owner_acceptance");
    expect(f.store.project("beta")?.state).toBe("awaiting_owner_acceptance");
    expect(f.mutations()).toEqual(["bot create", "bot create"]);

    f.bots.splice(1, 1, { id: "accepted-beta", name: "pod-beta", specialty: beta });
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.project("alpha")?.state).toBe("active");
    expect(f.store.project("beta")?.state).toBe("active");
  } finally { f.close(); }
});

test("repeating a declined project proposal after the waiting window replaces its marker", async () => {
  const f = fixture();
  try {
    setSystemTime(new Date("2026-12-14T00:00:00Z"));
    f.store.register(readManifest(resolve("tests/fixtures/provisioning/alpha.yaml")));
    const repoPath = prepareCheckout(join(f.home, "alpha"), "fixtures/alpha");
    const propose = () => deployProject(f.store, f.orca, "alpha", { repoPath });
    await propose();
    const stale = f.offers.get("pod-alpha");
    await propose();
    expect(f.mutations()).toEqual(["bot create"]);

    setSystemTime(new Date("2026-12-14T00:06:00Z"));
    await propose();
    const current = f.offers.get("pod-alpha");
    expect(current).not.toBe(stale);
    expect(f.mutations()).toEqual(["bot create", "bot create"]);
    f.bots.push({ id: "stale", name: "pod-alpha", specialty: stale });
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.project("alpha")?.state).toBe("awaiting_owner_acceptance");
    expect(f.mutations()).toEqual(["bot create", "bot create"]);
    f.bots.splice(0, 1, { id: "fresh", name: "pod-alpha", specialty: current });
    await serviceCycle(f.store, f.orca, noIssues);
    expect(f.store.project("alpha")?.state).toBe("active");
  } finally { setSystemTime(); f.close(); }
});

test("gateway readiness rejects an unrelated listener that returns HTTP 200 and ok true", async () => {
  const f = fixture();
  const other = ephemeral();
  try {
    const settings = { ...serviceSettings(f.store.path, { home: f.home }), origin: `http://127.0.0.1:${other.port}`, port: other.port! };
    const launchctl = async () => running;
    expect(await serviceStatus(settings, launchctl)).toMatchObject({ running: true, healthy: false, error: expect.stringMatching(/port.*in use/i) });
    await expect(up(f.store.path, f.orca, settings, launchctl)).rejects.toThrow(/port.*in use/i);
    expect(f.mutations()).toEqual([]);
  } finally { await other.stop(true); f.close(); }
});

test("pod up appends an active PATH export when the login profile has only a commented one", async () => {
  const f = fixture();
  const settings = await unusedSettings(f.store, f.home);
  const profile = join(f.home, process.env.SHELL?.endsWith("/bash") ? ".bash_profile" : ".zprofile");
  const exportPath = `export PATH='${settings.bin}':"$PATH"`;
  try {
    writeFileSync(profile, `# ${exportPath}\n`);
    const launchctl = async ([verb]: string[]) => verb === "print" ? missing : running;
    await up(f.store.path, f.orca, settings, launchctl);
    await up(f.store.path, f.orca, settings, launchctl);
    expect(readFileSync(profile, "utf8").split("\n").filter(line => line === exportPath)).toEqual([exportPath]);
  } finally { f.close(); }
});

test("the service frees a timed-out starting slot after reopening the database", async () => {
  const f = fixture();
  const now = new Date("2026-12-14T00:00:00Z");
  try {
    setSystemTime(now);
    const project = { ...readManifest(resolve("tests/fixtures/provisioning/alpha.yaml")), state: "active" as const };
    f.store.register(project);
    const { run } = f.store.beginDeployment(project);
    f.store.saveProvisioning(run, { runId: "run-new", caller: "coordinator", repoId: "repo" }, "active");
    f.store.ingestIssues("alpha", "github:fixtures/alpha", [
      { sourceId: "1", number: 1, title: "First", state: "open", updatedAt: now.toISOString() },
      { sourceId: "2", number: 2, title: "Second", state: "open", updatedAt: now.toISOString() },
    ], undefined);
    expect(f.store.reserveWorker(project, f.store.events("alpha")[0], "run-new", 1)).toBeDefined();
    const store = new Store(f.store.path);
    try {
      let dispatched = 0;
      f.orca.ensureTask = async (_, task) => task.title;
      f.orca.dispatchWorker = async (_, taskId) => { dispatched++; return { dispatchId: taskId, worktree: join(f.home, "worker") }; };
      f.orca.getExecutionStatus = async () => undefined;
      await serviceCycle(store, f.orca, { ...noIssues, now });
      expect(store.workers("alpha").map(row => row.state)).toEqual(["starting"]);
      expect(dispatched).toBe(0);
      await serviceCycle(store, f.orca, { ...noIssues, now: new Date("2026-12-14T00:20:00Z") });
      expect(store.workers("alpha").map(row => [row.sourceId, row.state])).toEqual([["1", "failed"], ["2", "running"]]);
      expect(dispatched).toBe(1);
    } finally { store.close(); }
  } finally { setSystemTime(); f.close(); }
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
