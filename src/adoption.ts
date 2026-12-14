import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { assertCheckout, validateGitCheckout } from "./checkout";
import { projectLanes, specFor } from "./core";
import { OrcaAdapter, type ProjectResources } from "./orca";
import { listWorkers, planProjectProposal, projectExecutionStatus, requireCapabilities } from "./orchestrator";
import { activeLane, defaultDatabasePath, laneResources, manifestHash, offerWaitMs, processRunning, Store, type DeploymentResources, type Project } from "./store";

const agentMarkers = ["ORCA_AGENT_SESSION_ID", "ORCA_AGENT_SESSION_SPAWN_TOKEN", "ORCA_STRUCTURED_SESSION",
  "ORCA_CHAT_SCRATCH_DIR", "ORCA_TERMINAL_HANDLE"];
type LocalBot = Awaited<ReturnType<OrcaAdapter["localBots"]>>[number];

function assertAvailable(store: Store, bot: LocalBot, runId?: string) {
  const { atlas, lanes } = store.botBindings(bot.id, bot.purpose);
  if (atlas) throw new Error("Atlas cannot be adopted as a project bot");
  if (lanes[0]) throw new Error(`Bot is already bound to ${lanes[0].project.id} / ${lanes[0].lane}`);
  const reuse = runId && store.projectLaneBindings().find(({ binding, run }) => binding.runId === runId ||
    (binding.adoption?.runId === runId && run.state === "provisioning" && processRunning(run.owner)));
  if (reuse) throw new Error(`Run is already bound to ${reuse.project.id} / ${reuse.lane}`);
}

function findBot(bots: LocalBot[], selector: string) {
  const exactIds = bots.filter(bot => bot.id === selector);
  const matches = exactIds.length ? exactIds : bots.filter(bot => bot.name.toLowerCase() === selector.toLowerCase());
  if (!matches.length) throw new Error(`Unknown local Orca bot ${JSON.stringify(selector)}`);
  if (matches.length > 1) throw new Error("More than one local Orca bot matches. Use its ID.");
  return matches[0]!;
}

function selectedRun(runs: Awaited<ReturnType<OrcaAdapter["botRuns"]>>, runId?: string) {
  if (runId === undefined) return;
  const matches = runs.filter(run => run.id === runId);
  if (matches.length !== 1) throw new Error(`Run ${JSON.stringify(runId)} is not coordinated by exactly one chat for this bot`);
  return matches[0]!;
}

async function confirmAdoption() {
  const input = createInterface({ input: process.stdin });
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    input.close();
  }, offerWaitMs);
  try {
    process.stderr.write("Adopt this bot? [y/N] ");
    for await (const answer of input) return /^y(?:es)?$/i.test(answer.trim()) ? "accepted" : "declined";
    return expired ? "expired" : "declined";
  } finally { clearTimeout(timer); input.close(); }
}

export async function adoptFromTerminal(args: string[]) {
  if (agentMarkers.some(name => process.env[name])) {
    throw new Error("Run pod adopt from a plain terminal outside an Orca agent session");
  }
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    project: { type: "string" }, lane: { type: "string", default: "default" }, run: { type: "string" }, yes: { type: "boolean" },
  } });
  if (positionals.length !== 1 || !positionals[0]?.trim() || !values.project || !values.lane) {
    throw new Error("Usage: pod adopt <bot> --project <id> [--lane <name>] [--run <id>] [--yes]");
  }
  if (!values.yes && (!process.stdin.isTTY || !process.stderr.isTTY)) {
    throw new Error("Adoption requires an interactive TTY. Use --yes to confirm from a plain terminal without a prompt.");
  }
  const database = defaultDatabasePath();
  if (!existsSync(database)) throw new Error(`Unknown project: ${values.project}`);
  const store = new Store(database);
  try {
    return await adoptBot(store, new OrcaAdapter(), positionals[0], values.project, values.lane, values.run, !!values.yes);
  } finally { store.close(); }
}

async function adoptBot(store: Store, orca: OrcaAdapter, selector: string, projectId: string, lane: string, runId: string | undefined, yes: boolean) {
  const project = store.project(projectId);
  if (!project) throw new Error(`Unknown project: ${projectId}`);
  if (project.state === "paused" || project.state === "archived") throw new Error(`Cannot adopt into ${project.state} project ${projectId}`);
  const lanes = projectLanes(projectId, specFor(project));
  if (!lanes.some(configured => configured.name === lane)) throw new Error(`Unknown lane ${lane} for project ${projectId}`);
  const previous = store.latestProvisioning(projectId);
  const previousResources: DeploymentResources = previous ? JSON.parse(previous.resources) : {};
  const original = previous?.manifestHash === manifestHash(project.manifest) ? laneResources(previousResources, lane) : {};
  const offered = original.bot;
  if (original.runId || (offered && "id" in offered)) throw new Error(`Lane ${projectId} / ${lane} already has a bot or a Run`);
  const bot = findBot(await orca.localBots(), selector);
  const { checkout, plan: { repository } } = planProjectProposal(project, process.env.POD_ORCA_REPO_PATH ?? previousResources.repoPath);
  if ((previousResources.repoPath && previousResources.repoPath !== checkout.path) ||
      (previousResources.checkoutIdentity && previousResources.checkoutIdentity !== checkout.identity)) {
    throw new Error("The project checkout changed. Repair its deployment before adopting a bot.");
  }
  await requireCapabilities(orca, "provisionProject");
  const runs = await orca.botRuns(bot.id);
  const existingRun = selectedRun(runs, runId);
  assertAvailable(store, bot, existingRun?.id);
  const preview = {
    bot: { name: bot.name, id: bot.id, model: bot.model ?? "Orca did not report a model" },
    project: { id: projectId, repository }, lane, runs,
    run: existingRun?.id ?? "Create a Pod Run",
    ...(offered && { supersedesOffer: offered.name }),
  };
  process.stderr.write(JSON.stringify(preview, null, 2).replace(/[\u007f-\u009f]/g, "") + "\n");
  const decision = yes ? "accepted" : await confirmAdoption();
  if (decision !== "accepted") return { projectId, lane, state: decision };
  const current = findBot(await orca.localBots(), bot.id);
  const currentRun = existingRun && selectedRun(await orca.botRuns(bot.id), runId);
  if (current.id !== bot.id || current.name !== bot.name || current.model !== bot.model ||
      JSON.stringify(currentRun) !== JSON.stringify(existingRun)) {
    throw new Error("The bot or its selected Run changed. Review the adoption again.");
  }
  validateGitCheckout(checkout, repository);
  const { run, resources, binding } = store.db.transaction(() => {
    const latest = store.latestProvisioning(projectId);
    if (latest?.id !== previous?.id || latest?.resources !== previous?.resources || latest?.state !== previous?.state) {
      throw new Error("The project deployment changed. Review the adoption again.");
    }
    assertAvailable(store, current, existingRun?.id);
    const { run } = store.beginDeployment(project, checkout, previous ?? undefined);
    const resources: DeploymentResources = JSON.parse(run.resources);
    const binding = lane === "default" ? resources : { ...laneResources(resources, lane) };
    if (lane !== "default") (resources.lanes ??= {})[lane] = binding;
    if (binding.bot?.offer) (binding.retiredOffers ??= []).push(binding.bot);
    delete binding.bot;
    binding.adoption = { botId: bot.id, runId: existingRun?.id };
    store.saveProvisioning(run, resources);
    return { run, resources, binding };
  }).immediate();

  const beforeMutation = () => assertCheckout(checkout);
  const readyLanes = () => lanes.filter(({ name }) => activeLane(laneResources(resources, name))).length;
  let provisioned: ProjectResources;
  try {
    await orca.ensureBotTool(bot.id, "pod", [process.execPath, resolve(import.meta.dir, "cli.ts"), "bot", "mcp",
      bot.id, resolve(store.path)], beforeMutation);
    provisioned = await orca.provisionProject({ ...checkout, projectId, repository, lane, existingRun,
      checkoutKey: run.id.slice(0, 16) }, () => {}, beforeMutation);
    beforeMutation();
  } catch (error) {
    delete binding.adoption;
    store.saveProvisioning(run, resources, "degraded", error instanceof Error ? error.message : String(error), readyLanes() > 0);
    throw error;
  }
  Object.assign(binding, { ...provisioned, bot: { id: bot.id, name: bot.name, state: "active", runId: provisioned.runId } });
  delete binding.adoption;
  delete binding.error;
  store.saveProvisioning(run, resources, readyLanes() === lanes.length ? "active" : "awaiting_owner_acceptance", undefined, true);
  return { projectId, lane, botId: bot.id, runId: provisioned.runId, state: "active" };
}

export async function runBotMcp(botId: string, database: string) {
  const server = new McpServer({ name: "pod", version: "0.1.0" });
  const orca = new OrcaAdapter();
  const read = async (select: (store: Store, project: Project, lane: string) => unknown) => {
    if (existsSync(database)) {
      const bot = (await orca.localBots()).find(bot => bot.id === botId);
      const store = new Store(database);
      try {
        const result = store.db.transaction(() => {
          const { atlas, lanes } = store.botBindings(botId, bot?.purpose);
          const slot = lanes[0];
          if (!atlas && lanes.length === 1 && slot && slot.project.state !== "archived" && activeLane(slot.binding)) {
            return JSON.stringify(select(store, slot.project, slot.lane));
          }
        })();
        if (result !== undefined) return { content: [{ type: "text" as const, text: result }] };
      } finally { store.close(); }
    }
    return { isError: true, content: [{ type: "text" as const, text: "This bot does not have exactly one active Pod lane binding" }] };
  };
  server.registerTool("pod_get_project", { description: "Read this bot's Pod project status", inputSchema: {} },
    () => read((store, project, lane) => ({ id: project.id, name: project.name, state: project.state, lane,
      ...projectExecutionStatus(store, project) })));
  server.registerTool("pod_list_workers", { description: "Read worker runs for this bot's Pod lane", inputSchema: {} },
    () => read((store, project, lane) => listWorkers(store, project.id).filter(worker => worker.lane === lane)));
  await server.connect(new StdioServerTransport());
}
