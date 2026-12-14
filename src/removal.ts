import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { projectLanes, specFor } from "./core";
import { assertProjectRemovable, defaultDatabasePath, Store, type DeploymentResources, type LaneResources } from "./store";
import { assertPlainTerminal, confirmInTerminal, requireConfirmationTTY } from "./terminal";

function removalPreview({ project, deployments, workers, inFlightWorkers, operations }: ReturnType<Store["projectRemovalSnapshot"]>) {
  const lanes = new Map<string, { bots: Set<string>; runs: Set<string>; pendingOffers: Set<string> }>();
  const checkouts = new Set<string>();
  const lane = (name: string) => {
    if (!lanes.has(name)) lanes.set(name, { bots: new Set(), runs: new Set(), pendingOffers: new Set() });
    return lanes.get(name)!;
  };
  const addBinding = (name: string, binding: LaneResources, latest: boolean) => {
    const { bots, runs, pendingOffers } = lane(name);
    const { bot } = binding;
    if (bot && "id" in bot) bots.add(bot.name);
    if (binding.runId) runs.add(binding.runId);
    if (bot?.runId) runs.add(bot.runId);
    if (latest && bot?.offer && !("id" in bot)) pendingOffers.add(bot.name);
    if (latest) for (const offer of binding.retiredOffers ?? []) pendingOffers.add(offer.name);
  };
  for (const { name } of projectLanes(project.id, specFor(project))) lane(name);
  for (const [index, deployment] of deployments.entries()) {
    const { repoPath, lanes: named, ...fallback }: DeploymentResources = JSON.parse(deployment.resources);
    if (repoPath) checkouts.add(repoPath);
    if (fallback.bot || fallback.runId || fallback.retiredOffers?.length) addBinding("default", fallback, index === 0);
    for (const [name, binding] of Object.entries(named ?? {})) addBinding(name, binding, index === 0);
  }
  for (const worker of workers) lane(worker.lane).runs.add(worker.runId);
  return {
    project: { id: project.id, name: project.name, state: project.state },
    action: "Permanently delete Pod's records for this project",
    lanes: [...lanes].map(([name, { bots, runs, pendingOffers }]) =>
      ({ name, bots: [...bots], runs: [...runs], pendingOffers: [...pendingOffers] })),
    inFlightWorkers: inFlightWorkers.map(({ id, state, lane, runId, taskId, dispatchId }) =>
      ({ id, state, lane, runId, taskId, dispatchId })),
    ...(operations.length && { operations }),
    kept: ["Orca bots, Runs and worktrees", "Local checkouts", "Everything on GitHub"],
    recordedCheckouts: [...checkouts],
  };
}

export async function removeFromTerminal(args: string[]) {
  assertPlainTerminal("pod project remove");
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { yes: { type: "boolean" } } });
  if (positionals.length !== 1 || !positionals[0]?.trim()) throw new Error("Usage: pod project remove <id> [--yes]");
  const projectId = positionals[0];
  requireConfirmationTTY("Project removal", values.yes);
  const database = defaultDatabasePath();
  if (!existsSync(database)) throw new Error(`Unknown project: ${projectId}`);
  const store = new Store(database);
  try {
    const { snapshot, auditPosition } = store.db.transaction(() =>
      ({ snapshot: store.projectRemovalSnapshot(projectId), auditPosition: store.auditPosition() }))();
    process.stderr.write(JSON.stringify(removalPreview(snapshot), null, 2).replace(/[\u007f-\u009f]/g, "") + "\n");
    assertProjectRemovable(snapshot);
    const decision = values.yes ? "accepted" : await confirmInTerminal("Remove this project?");
    if (decision !== "accepted") return { projectId, state: decision };
    store.removeProject(snapshot, auditPosition);
    return { projectId, state: "removed" };
  } finally { store.close(); }
}
