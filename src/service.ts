import { execFile } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { atlasMcpUrl, ensureAtlasToken, readAtlasToken, reconcileAtlas, requestAtlas } from "./atlas";
import { startGateway, gatewayHealthProof } from "./gateway";
import { pollGithubIssues } from "./beat";
import { OrcaAdapter } from "./orca";
import { deployProject, dispatchIssues, syncWorkers } from "./orchestrator";
import { tick } from "./scheduler";
import { inspectDatabase, processRunning, Store, type DeploymentResources } from "./store";
import type { TriageOptions } from "./triage";

const execFileAsync = promisify(execFile);
const label = "com.pod.service";
const cli = resolve(import.meta.dir, "cli.ts");
const wrapper = resolve(import.meta.dir, "../pod");

export function serviceSettings(databasePath: string, {
  home = homedir(), path = process.env.PATH ?? "", orcaCommand = process.env.ORCA_CLI_COMMAND || "orca",
} = {}) {
  const database = resolve(databasePath);
  const bin = join(home === homedir() ? process.env.BUN_INSTALL || join(home, ".bun") : join(home, ".bun"), "bin");
  const domain = `gui/${process.getuid?.()}`;
  const origin = new URL(atlasMcpUrl(inspectDatabase(database).atlasMcpUrl)).origin;
  return {
    home, database, bin, path, orca: Bun.which(orcaCommand, { PATH: path }) ?? orcaCommand, origin, port: Number(new URL(origin).port || 80),
    config: `${database}.gateway.json`, log: `${database}.service.log`,
    plist: join(home, "Library", "LaunchAgents", `${label}.plist`), domain, target: `${domain}/${label}`,
  };
}

type Settings = ReturnType<typeof serviceSettings>;
type Launchctl = (args: string[]) => Promise<{ ok: boolean; output: string }>;

const launchctl: Launchctl = async args => {
  if (process.platform !== "darwin") throw new Error("The Pod background service requires macOS");
  try { return { ok: true, output: (await execFileAsync("/bin/launchctl", args, { timeout: 10_000 })).stdout }; }
  catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message: string };
    return { ok: false, output: failure.stderr?.trim() || failure.stdout?.trim() || failure.message };
  }
};

async function launchState(settings: Settings, run: Launchctl) {
  const result = await run(["print", settings.target]);
  if (!result.ok && !/could not find service|no such process/i.test(result.output)) throw new Error(result.output);
  const pid = result.ok ? /^\s*pid = ([1-9]\d*)\s*$/m.exec(result.output)?.[1] : undefined;
  return { loaded: result.ok, running: result.ok && /^\s*state = running\s*$/m.test(result.output), pid: pid === undefined ? undefined : Number(pid) };
}

function portConflict(port: number) {
  return `Pod gateway port ${port} is in use by another listener. Stop that listener and run pod up again.`;
}

async function probeGateway(settings: Settings) {
  const challenge = crypto.randomUUID();
  try {
    const response = await fetch(`${settings.origin}/v1/service/health?challenge=${challenge}`, {
      proxy: false, redirect: 'manual', signal: AbortSignal.timeout(1000),
    });
    const token = readAtlasToken(settings.database);
    if (token && response.ok && (await response.json())?.proof === gatewayHealthProof(token, challenge)) return { healthy: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') return { healthy: false };
  }
  return { healthy: false, error: portConflict(settings.port) };
}

export async function serviceStatus(settings: Settings, run: Launchctl = launchctl) {
  const state = await launchState(settings, run);
  const gateway = await probeGateway(settings);
  return { ...state, ...gateway, healthy: state.running && gateway.healthy, url: settings.origin, log: settings.log };
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function installCommand(settings: Settings) {
  const path = join(settings.bin, "pod");
  mkdirSync(settings.bin, { recursive: true });
  const existing = lstatSync(path, { throwIfNoEntry: false });
  const target = existing?.isSymbolicLink() ? resolve(settings.bin, readlinkSync(path)) : undefined;
  if (target !== wrapper) {
    if (existing) {
      const installedRoot = target && (target.endsWith("/src/cli.ts") ? dirname(dirname(target)) : dirname(target));
      const pkg = installedRoot && join(installedRoot, "package.json");
      if (!pkg || !existsSync(pkg) || JSON.parse(readFileSync(pkg, "utf8")).bin?.pod !== "./src/cli.ts") {
        throw new Error(`Cannot install pod over ${path}. Move that command aside and retry.`);
      }
    }
    const temporary = `${path}.${crypto.randomUUID()}`;
    symlinkSync(wrapper, temporary);
    try { renameSync(temporary, path); } finally { rmSync(temporary, { force: true }); }
  }
  if (settings.path.split(":").includes(settings.bin)) return { command: path };
  const profiles = (process.env.SHELL?.endsWith("/bash") ? [".bash_profile", ".bash_login", ".profile"] : [".zprofile"])
    .map(file => join(settings.home, file));
  const profile = profiles.find(existsSync) ?? profiles[0];
  const exportPath = `export PATH=${shellQuote(settings.bin)}:"$PATH"`;
  const active = existsSync(profile) && readFileSync(profile, "utf8").split("\n").some(line => {
    const content = line.trimStart();
    const suffix = content.slice(exportPath.length);
    return content.startsWith(exportPath) && (!suffix.trim() || /^\s+#/.test(suffix));
  });
  if (!active) appendFileSync(profile, `\n${exportPath}\n`);
  return { command: path, pathUpdate: `Open a new login shell to use pod on PATH (${profile}).` };
}

function installPlist(settings: Settings) {
  const xml = (value: string) => `<string>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>`;
  const argv = [process.execPath, cli, "service", "run", settings.database, settings.config, String(settings.port)];
  const path = [...new Set([settings.bin, ...settings.path.split(":").filter(part => part.startsWith("/")), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
  const source = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
<key>Label</key>${xml(label)}
<key>ProgramArguments</key><array>${argv.map(xml).join("")}</array>
<key>WorkingDirectory</key>${xml(dirname(dirname(cli)))}
<key>EnvironmentVariables</key><dict><key>PATH</key>${xml(path)}<key>ORCA_CLI_COMMAND</key>${xml(settings.orca)}</dict>
<key>KeepAlive</key><true/>
<key>StandardOutPath</key>${xml(settings.log)}
<key>StandardErrorPath</key>${xml(settings.log)}
</dict>
</plist>
`;
  if (existsSync(settings.plist) && readFileSync(settings.plist, "utf8") === source) return false;
  mkdirSync(dirname(settings.plist), { recursive: true });
  const temporary = `${settings.plist}.${crypto.randomUUID()}`;
  try {
    writeFileSync(temporary, source, { mode: 0o600, flag: "wx" });
    renameSync(temporary, settings.plist);
  } finally { rmSync(temporary, { force: true }); }
  return true;
}

export async function up(database: string, orca: OrcaAdapter, settings = serviceSettings(database), run: Launchctl = launchctl) {
  if (database === ":memory:") throw new Error("pod up requires a persistent Pod database");
  if (run === launchctl && process.platform !== "darwin") throw new Error("pod up requires macOS");
  const { needsUpgrade } = inspectDatabase(database);
  let state = await launchState(settings, run);
  if (needsUpgrade && state.loaded) {
    if (state.running && !state.pid) throw new Error("Could not identify the previous Pod service process. Run pod down before upgrading.");
    await stopLoadedService(settings, run, state.pid);
    state = { loaded: false, running: false, pid: undefined };
  }
  const port = await probeGateway(settings);
  if (port.error) throw new Error(port.error);
  if (needsUpgrade && port.healthy) throw new Error("Stop the running Pod service and run pod up again to upgrade the database");
  const store = new Store(database, { migrate: needsUpgrade });
  try {
    const command = installCommand(settings);
    ensureAtlasToken(store.path);
    try { writeFileSync(settings.config, '{"principals":[]}\n', { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const changed = installPlist(settings);
    if (changed && state.loaded) {
      await stopLoadedService(settings, run, state.pid);
      state = { loaded: false, running: false, pid: undefined };
    }
    if (!state.running) {
      const result = await run(state.loaded ? ["kickstart", settings.target] : ["bootstrap", settings.domain, settings.plist]);
      if (!result.ok && !(await launchState(settings, run)).running) throw new Error(result.output);
    }
    const readiness = await probeGateway(settings);
    if (readiness.error) throw new Error(readiness.error);
    let next: string;
    try { next = await requestAtlas(store, orca); }
    catch (error) { next = `Open the Orca app and run pod up again to request the Atlas card. ${error instanceof Error ? error.message : String(error)}`; }
    return { ...command, service: state.running ? "already running" : "started", healthy: readiness.healthy, config: settings.config, url: settings.origin, next };
  } finally { store.close(); }
}

async function stopLoadedService(settings: Settings, run: Launchctl, pid?: number) {
  const result = await run(["bootout", settings.target]);
  const deadline = Date.now() + 10_000;
  while (pid && processRunning(pid)) {
    if (Date.now() >= deadline) throw new Error(`Pod service process ${pid} is still running. Run pod up again after it exits.`);
    await Bun.sleep(50);
  }
  if ((await launchState(settings, run)).loaded) throw new Error(result.ok ? "The Pod service is still loaded" : result.output);
}

export async function down(settings: Settings, run: Launchctl = launchctl) {
  const state = await launchState(settings, run);
  if (state.loaded) await stopLoadedService(settings, run, state.pid);
  return { service: "stopped" };
}

export async function serviceCycle(store: Store, orca: OrcaAdapter, options: Parameters<typeof tick>[1] & { triage?: TriageOptions } = {}, refreshAtlasTool = false) {
  const auditPosition = store.auditPosition();
  const run = async (operation: string, work: () => Promise<unknown>, projectId?: string) => {
    const removed = () => projectId !== undefined && store.projectRemovedSince(projectId, auditPosition);
    if (removed()) return true;
    try { await work(); return true; }
    catch (error) {
      if (removed()) return true;
      console.error(`${operation}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  store.expireStartingWorkers(options.now ?? new Date());
  const atlasReady = await run("Atlas", () => reconcileAtlas(store, orca, refreshAtlasTool));
  for (const project of store.projects()) {
    const deployment = store.latestProvisioning(project.id);
    if (!deployment || !["active", "awaiting_owner_acceptance", "provisioning", "degraded"].includes(project.state)) continue;
    await run(project.id, async () => {
      const { lanes, ...fallback }: DeploymentResources = JSON.parse(deployment.resources);
      if (deployment.state !== "active" || [fallback, ...Object.values(lanes ?? {})].some(lane => lane.retiredOffers?.length)) {
        await deployProject(store, orca, project, { reconcile: true });
      }
    }, project.id);
  }
  const projects = store.projects();
  await run("Beat", async () => {
    let token = options.token ?? process.env.GITHUB_TOKEN;
    const poll: typeof pollGithubIssues = options.poll ?? (async params => {
      token ??= (await execFileAsync("gh", ["auth", "token", "--hostname", "github.com"], { timeout: 5000 })).stdout.trim();
      return pollGithubIssues({ ...params, token });
    });
    for (const result of await tick(store, { now: options.now, poll })) {
      if (result.status === "failed") console.error(`Beat ${result.projectId}: ${result.error}`);
    }
  });
  for (const project of projects) {
    await run(project.id, () => project.state === "active" ? dispatchIssues(store, orca, project.id, { triage: options.triage }) : syncWorkers(store, orca, project.id), project.id);
  }
  return atlasReady;
}

export async function runService(store: Store, config: string, port: number) {
  const orca = new OrcaAdapter();
  ensureAtlasToken(store.path);
  let gateway: ReturnType<typeof startGateway>;
  try { gateway = startGateway(config, port, { database: store.path, orca, service: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Error(portConflict(port));
    throw error;
  }
  console.log(`Pod gateway listening at http://127.0.0.1:${gateway.port}`);
  let refreshAtlasTool = true;
  for (;;) {
    const atlasReady = await serviceCycle(store, orca, {}, refreshAtlasTool);
    refreshAtlasTool &&= !atlasReady;
    await Bun.sleep(5000);
  }
}
