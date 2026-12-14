import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { assertCheckout, validateGitCheckout } from "./checkout";
import { projectLanes, specFor } from "./core";
import { matchesBotOffer, OrcaAdapter, type ProjectResources } from "./orca";
import { listWorkers, planProjectProposal, projectExecutionStatus, requireCapabilities } from "./orchestrator";
import { activeLane, defaultDatabasePath, laneResources, manifestHash, offerWaitMs, processRunning, Store, type DeploymentResources, type Project } from "./store";

const agentMarkers = ["ORCA_AGENT_SESSION_ID", "ORCA_AGENT_SESSION_SPAWN_TOKEN", "ORCA_STRUCTURED_SESSION",
  "ORCA_CHAT_SCRATCH_DIR", "ORCA_TERMINAL_HANDLE"];
type LocalBot = Awaited<ReturnType<OrcaAdapter["localBots"]>>[number];

function recordedLanes(store: Store) {
  return store.projects().flatMap(project => {
    const run = store.latestProvisioning(project.id);
    if (!run || run.manifestHash !== manifestHash(project.manifest)) return [];
    const resources: DeploymentResources = JSON.parse(run.resources);
    return Object.entries({ ...resources.lanes, default: resources }).map(([lane, binding]) => ({ project, run, lane, binding }));
  });
}

function assertAvailable(store: Store, bot: LocalBot, runId?: string) {
  const atlas = store.atlasStatus()?.bot;
  if (bot.name.toLowerCase() === "atlas" || (atlas?.state === "active" && atlas.id === bot.id)) {
    throw new Error("Atlas cannot be adopted as a project bot");
  }
  for (const { binding, project, lane, run } of recordedLanes(store)) {
    if (binding.bot && (binding.bot.state === "active" ? binding.bot.id === bot.id : matchesBotOffer(bot, binding.bot))) {
      throw new Error(`Bot is already bound to ${project.id} / ${lane}`);
    }
    if (runId && binding.runId === runId) throw new Error(`Run is already bound to ${project.id} / ${lane}`);
    if (binding.adoption && (binding.adoption.botId === bot.id || (runId && binding.adoption.runId === runId)) &&
        run.state === "provisioning" && processRunning(run.owner)) {
      throw new Error(`Adoption is already in progress for ${project.id} / ${lane}`);
    }
  }
}

function findBot(bots: LocalBot[], selector: string) {
  const exactIds = bots.filter(bot => bot.id === selector);
  const matches = exactIds.length ? exactIds : bots.filter(bot => bot.name.toLowerCase() === selector.toLowerCase());
  if (!matches.length) throw new Error(`Unknown local Orca bot ${JSON.stringify(selector)}`);
  if (matches.length > 1) throw new Error("More than one local Orca bot matches. Use its ID.");
  return matches[0]!;
}

function runRepository(objective: string, repository: string) {
  const text = objective.toLowerCase().replace(/(?:https?:\/\/|git@)github\.com[/:]/g, "");
  return text.match(/(?<![\w./-])[a-z0-9-]+\/[a-z0-9_.-]+/g)?.includes(repository);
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
    project: { type: "string" }, lane: { type: "string", default: "default" }, yes: { type: "boolean" },
  } });
  if (positionals.length !== 1 || !positionals[0]?.trim() || !values.project || !values.lane) {
    throw new Error("Usage: pod adopt <bot> --project <id> [--lane <name>] [--yes]");
  }
  if (!values.yes && (!process.stdin.isTTY || !process.stderr.isTTY)) {
    throw new Error("Adoption requires an interactive TTY. Use --yes to confirm from a plain terminal without a prompt.");
  }
  const database = defaultDatabasePath();
  if (!existsSync(database)) throw new Error(`Unknown project: ${values.project}`);
  const store = new Store(database);
  try {
    return await adoptBot(store, new OrcaAdapter(), positionals[0], values.project, values.lane, !!values.yes);
  } finally { store.close(); }
}

async function adoptBot(store: Store, orca: OrcaAdapter, selector: string, projectId: string, lane: string, yes: boolean) {
  const project = store.project(projectId);
  if (!project) throw new Error(`Unknown project: ${projectId}`);
  if (project.state === "paused" || project.state === "archived") throw new Error(`Cannot adopt into ${project.state} project ${projectId}`);
  const lanes = projectLanes(projectId, specFor(project));
  if (!lanes.some(configured => configured.name === lane)) throw new Error(`Unknown lane ${lane} for project ${projectId}`);
  const previous = store.latestProvisioning(projectId);
  const previousResources: DeploymentResources = previous ? JSON.parse(previous.resources) : {};
  const original = previous?.manifestHash === manifestHash(project.manifest) ? laneResources(previousResources, lane) : {};
  const offered = original.bot;
  const assertLaneVacant = (roster: LocalBot[]) => {
    if (original.runId || offered?.state === "active" || (offered && roster.some(bot => matchesBotOffer(bot, offered)))) {
      throw new Error(`Lane ${projectId} / ${lane} already has a bot or a Run`);
    }
  };
  const roster = await orca.localBots();
  const bot = findBot(roster, selector);
  assertAvailable(store, bot);
  assertLaneVacant(roster);
  const { checkout, plan: { repository } } = planProjectProposal(project, process.env.POD_ORCA_REPO_PATH ?? previousResources.repoPath);
  if ((previousResources.repoPath && previousResources.repoPath !== checkout.path) ||
      (previousResources.checkoutIdentity && previousResources.checkoutIdentity !== checkout.identity)) {
    throw new Error("The project checkout changed. Repair its deployment before adopting a bot.");
  }
  await requireCapabilities(orca, "provisionProject");
  const runs = await orca.botRuns(bot.id);
  const matching = runs.filter(run => runRepository(run.objective, repository));
  if (matching.length > 1) throw new Error(`Multiple Runs for ${repository}: ${matching.map(run => run.id).join(", ")}`);
  const existingRun = matching[0];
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
  const currentRoster = await orca.localBots();
  const current = findBot(currentRoster, bot.id);
  const currentRuns = (await orca.botRuns(bot.id)).filter(run => runRepository(run.objective, repository));
  if (current.id !== bot.id || current.name !== bot.name || current.model !== bot.model ||
      JSON.stringify(currentRuns) !== JSON.stringify(matching)) {
    throw new Error("The bot or its matching Run changed. Review the adoption again.");
  }
  assertLaneVacant(currentRoster);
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
  const read = (select: (store: Store, project: Project, lane: string) => unknown) => {
    if (existsSync(database)) {
      const store = new Store(database);
      try {
        const binding = recordedLanes(store).find(({ project, binding }) =>
          project.state !== "archived" && activeLane(binding) && binding.bot?.state === "active" && binding.bot.id === botId);
        if (binding) return { content: [{ type: "text" as const, text: JSON.stringify(select(store, binding.project, binding.lane)) }] };
      } finally { store.close(); }
    }
    return { isError: true, content: [{ type: "text" as const, text: "This bot has no active Pod lane binding" }] };
  };
  server.registerTool("pod_get_project", { description: "Read this bot's Pod project status", inputSchema: {} },
    () => read((store, project, lane) => ({ id: project.id, name: project.name, state: project.state, lane,
      ...projectExecutionStatus(store, project) })));
  server.registerTool("pod_list_workers", { description: "Read worker runs for this bot's Pod lane", inputSchema: {} },
    () => read((store, project, lane) => listWorkers(store, project.id).filter(worker => worker.lane === lane)));
  await server.connect(new StdioServerTransport());
}
