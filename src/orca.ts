import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { codexCheckoutRoots, validateGitCheckout, type Checkout } from './checkout';
import { maxBotNameLength, orchestratorModel } from './core';
import { matchesBotOffer, offerWaitMs, type LaneResources, type PersistentBot, type WorkerRun } from './store';

const execFileAsync = promisify(execFile);

export type OrcaStatusRunner = () => Promise<string>;
export type OrcaCommandRunner = (args: readonly string[], chatId?: string) => Promise<string>;
export type OrcaOperation = 'provisionProject' | 'ensureBot' | 'invokeBot' | 'ensureTask' | 'dispatchWorker' | 'ensureAutomation' | 'getExecutionStatus' | 'cancelExecution';

export class OrcaAdapterError extends Error {
  constructor(public readonly code: 'unavailable' | 'invalid_response' | 'unsupported' | 'worker_preflight', message: string, public readonly receiptCode?: string) {
    super(message);
    this.name = 'OrcaAdapterError';
  }
}

export interface OrcaHealth {
  appRunning: boolean;
  runtimeState: string;
  reachable: boolean;
  appVersion?: string;
  runtimeCapabilities: string[];
}

async function defaultRunner(): Promise<string> {
  // Do not invoke a shell or accept caller-supplied commands.
  const { stdout } = await execFileAsync(process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca'), ['status', '--environment', 'local', '--json'], { timeout: 10_000, maxBuffer: 1024 * 1024 });
  return stdout;
}

async function defaultCommandRunner(args: readonly string[], chatId?: string): Promise<string> {
  const env = chatId ? { ...process.env, ORCA_AGENT_SESSION_ID: chatId } : process.env;
  const { stdout } = await execFileAsync(process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca'), [...args], { env, timeout: 70_000, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

export interface OrcaNativeConfig {
  /** Existing local run and caller; authorization is enforced by the caller. */
  runId: string;
  caller: string;
  /** An explicit existing worktree selector, never current or a new worktree. */
  worktree: string;
  agent: string;
  model: string;
  executor?: OrcaCommandRunner;
}

export interface OrcaNativeReceipt { ok: true; result: Record<string, unknown> }
export interface OrcaProject { id: string; name: string }
export type ProjectResources = Required<Pick<LaneResources, 'repoId' | 'runId' | 'caller'>>;
type RunCoordinator = { id: string; caller: string };
export type ProvisionInput = Checkout & { projectId: string; repository: string; checkoutKey?: string; lane?: string; existingRun?: RunCoordinator };
type BotOffer = { name: string; purpose: string; does: string; reports: string; model?: string; offerFromBot?: string; replaceMissingAccepted?: boolean };
type BotRoster = Awaited<ReturnType<OrcaAdapter['localBots']>>;
export type WorkerEvidence = { kind: 'worker_done' | 'worker_report' | 'worker_failure'; report: unknown };
type WorkerExecutionStatus = { dispatchId?: string; state: 'succeeded' | 'failed'; evidence: WorkerEvidence }
  | { dispatchId: string; state?: undefined };
export const workerReport = '.pod-worker-result.json';

function required(value: string, name: string, limit = 512, multiline = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.startsWith('-') || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/ : /[\u0000-\u001f]/).test(value)) throw new Error(`Invalid ${name}`);
  return value;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function entity(value: unknown, label: string): Record<string, unknown> {
  if (!record(value)) throw new OrcaAdapterError('invalid_response', `Orca returned no ${label}`);
  return value;
}

function rows(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new OrcaAdapterError('invalid_response', `Orca returned no ${label}`);
  return value.map(row => entity(row, label));
}

function field(value: Record<string, unknown>, key: string): string {
  if (typeof value[key] !== 'string' || !value[key]) throw new OrcaAdapterError('invalid_response', `Orca returned no ${key}`);
  return value[key];
}

function returnedDispatchId(result: Record<string, unknown>) {
  const id = result.dispatchId ?? result.dispatch_id ?? (record(result.dispatch) ? result.dispatch.id : undefined);
  return typeof id === 'string' && id.trim() ? id : undefined;
}

async function commandResult(runner: OrcaCommandRunner, args: string[], chatId?: string): Promise<Record<string, unknown>> {
  let output: string;
  let failureCode: string | number | undefined;
  try { output = await runner([...args, '--environment', 'local', '--json'], chatId); } catch (error) {
    const { stdout, code } = error as { stdout?: unknown; code?: string | number };
    failureCode = code;
    output = typeof stdout === 'string' ? stdout : '';
  }
  if (!output.trim()) {
    const notStarted = typeof failureCode === 'string' && /^(ENOENT|EACCES|ENOTDIR|ENOEXEC|E2BIG|EMFILE|ENFILE|ENOMEM)$/.test(failureCode);
    throw new OrcaAdapterError('unavailable', `Orca ${args.slice(0, 2).join(' ')} failed without a receipt${notStarted ? `; command could not start (${failureCode})` : ''}`, notStarted ? 'command_not_started' : 'command_no_receipt');
  }
  let response: unknown;
  try { response = JSON.parse(output); } catch { throw new OrcaAdapterError('invalid_response', `Orca ${args.slice(0, 2).join(' ')} returned invalid JSON`); }
  if (record(response) && response.ok === true && record(response.result)) return response.result;
  if (record(response) && record(response.error)) {
    const code = typeof response.error.code === 'string' ? response.error.code : undefined;
    const unsupported = code && /unsupported|unknown_command|method_not_found|incompatible_runtime/.test(code);
    throw new OrcaAdapterError(unsupported ? 'unsupported' : 'unavailable', `Orca ${args.slice(0, 2).join(' ')}: ${String(code)} ${String(response.error.message ?? '')}`, code);
  }
  throw new OrcaAdapterError('invalid_response', `Orca ${args.slice(0, 2).join(' ')} returned no result`);
}

function titledTabs(node: unknown, title: string): string[] {
  if (!record(node)) return [];
  if (Array.isArray(node.tabs)) return rows(node.tabs, 'terminal tabs').filter(tab => tab.title === title).map(tab => field(tab, 'tabId'));
  return [...titledTabs(node.first, title), ...titledTabs(node.second, title), ...(Array.isArray(node.children) ? node.children.flatMap(child => titledTabs(child, title)) : [])];
}

export class OrcaAdapter {
  constructor(private readonly runStatus: OrcaStatusRunner = defaultRunner, private readonly native?: OrcaNativeConfig, private readonly runProjectList: OrcaStatusRunner = async () => defaultCommandRunner(['project', 'list', '--environment', 'local', '--json']), private readonly execute: OrcaCommandRunner = defaultCommandRunner) {}

  async health(): Promise<OrcaHealth> {
    let output: string;
    try { output = await this.runStatus(); } catch (error) {
      throw new OrcaAdapterError('unavailable', `Orca status failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    let response: unknown;
    try { response = JSON.parse(output); } catch {
      throw new OrcaAdapterError('invalid_response', 'Orca status returned invalid JSON');
    }
    if (!record(response) || response.ok !== true || !record(response.result) || !record(response.result.app) || !record(response.result.runtime)) {
      throw new OrcaAdapterError('invalid_response', 'Orca status returned an unsuccessful or malformed response');
    }
    const { app, runtime } = response.result;
    if (typeof app.running !== 'boolean' || typeof runtime.state !== 'string' || typeof runtime.reachable !== 'boolean' || !Array.isArray(runtime.capabilities) || !runtime.capabilities.every((item: unknown) => typeof item === 'string')) {
      throw new OrcaAdapterError('invalid_response', 'Orca status is missing required readiness fields');
    }
    return { appRunning: app.running, runtimeState: runtime.state, reachable: runtime.reachable, ...(typeof runtime.appVersion === 'string' ? { appVersion: runtime.appVersion } : {}), runtimeCapabilities: runtime.capabilities as string[] };
  }

  async discoverCapabilities() {
    const health = await this.health();
    const orchestration = health.reachable && health.runtimeCapabilities.includes('orchestration.contract.v1');
    const provisionProject = orchestration && health.runtimeCapabilities.includes('project-host-setup.v1');
    const ensureBot = health.reachable && ['bots.create.v1', 'bots.create-offer-agent.v1'].every(capability => health.runtimeCapabilities.includes(capability));
    const adapter = {
      health: true, discoverCapabilities: true, listProjects: true, provisionProject, ensureBot, invokeBot: false,
      ensureTask: orchestration, dispatchWorker: orchestration && health.runtimeCapabilities.includes('worktree.create-idempotency.v1'),
      ensureAutomation: false, getExecutionStatus: orchestration, cancelExecution: false,
    };
    return { adapter, runtimeCapabilities: health.runtimeCapabilities, appVersion: health.appVersion };
  }

  async listProjects(): Promise<OrcaProject[]> {
    let output: string;
    try { output = await this.runProjectList(); } catch { throw new OrcaAdapterError('unavailable', 'Orca project listing failed'); }
    let response: unknown;
    try { response = JSON.parse(output); } catch { throw new OrcaAdapterError('invalid_response', 'Orca project listing returned invalid JSON'); }
    if (!record(response) || response.ok !== true || !record(response.result) || !Array.isArray(response.result.projects)) throw new OrcaAdapterError('invalid_response', 'Orca project listing returned an unsuccessful or malformed response');
    return response.result.projects.map((project: unknown) => {
      if (!record(project) || typeof project.id !== 'string' || !project.id.trim() || typeof project.displayName !== 'string' || !project.displayName.trim()) throw new OrcaAdapterError('invalid_response', 'Orca project listing contains a malformed project');
      return { id: project.id, name: project.displayName };
    });
  }

  private unsupported(operation: OrcaOperation): never {
    throw new OrcaAdapterError('unsupported', `Orca adapter operation ${operation} is not implemented or verified`);
  }

  private config(): OrcaNativeConfig {
    if (!this.native) throw new OrcaAdapterError('unsupported', 'Native Orca orchestration requires explicit configuration');
    const c = this.native;
    required(c.runId, 'run ID'); required(c.caller, 'caller'); required(c.agent, 'agent'); required(c.model, 'model');
    const match = /^id:([^:]+)::(.+)$/.exec(c.worktree ?? '');
    if (!match || !isAbsolute(match[2])) throw new Error('An exact existing worktree id selector with an absolute path is required');
    required(c.worktree, 'worktree');
    return c;
  }

  private async nativeCall(args: string[]): Promise<OrcaNativeReceipt> {
    const config = this.config();
    let output: string;
    try { output = await (config.executor ?? defaultCommandRunner)(['orchestration', ...args, '--environment', 'local', '--json', '--full']); }
    catch { throw new OrcaAdapterError('unavailable', 'Orca command failed or its outcome is unknown; inspect Orca before retrying'); }
    let response: unknown;
    try { response = JSON.parse(output); } catch { throw new OrcaAdapterError('invalid_response', 'Orca returned invalid JSON; command outcome may be unknown'); }
    if (!record(response) || response.ok !== true || !record(response.result)) throw new OrcaAdapterError('invalid_response', 'Orca returned an unsuccessful or malformed response; command outcome may be unknown');
    return { ok: true, result: response.result };
  }

  /** Creates a task from trusted, approved text. This is not an idempotent ensure operation. */
  async createNativeTask(input: { title: string; spec: string; retryRequest?: string }): Promise<OrcaNativeReceipt> {
    const c = this.config();
    const args = ['task-create', '--task-title', required(input.title, 'title', 200), '--spec', required(input.spec, 'spec', 16384, true), '--run', c.runId, '--from', c.caller];
    if (input.retryRequest) args.push('--retry-request', required(input.retryRequest, 'retry request'));
    return this.nativeCall(args);
  }

  /** Starts an existing task in the configured worktree; never creates a worktree or runs setup. */
  async startNativeWorker(input: { taskId: string; retryRequest?: string }): Promise<OrcaNativeReceipt> {
    const c = this.config();
    const args = ['worker-start', '--task', required(input.taskId, 'task ID'), '--run', c.runId, '--from', c.caller, '--worktree', c.worktree, '--agent', c.agent, '--model', c.model];
    if (input.retryRequest) args.push('--retry-request', required(input.retryRequest, 'retry request'));
    return this.nativeCall(args);
  }

  async getNativeWorker(dispatchId: string): Promise<OrcaNativeReceipt> {
    return this.nativeCall(['worker-show', '--dispatch', required(dispatchId, 'dispatch ID')]);
  }

  async readNativeWorker(dispatchId: string, cursor?: string): Promise<OrcaNativeReceipt> {
    const args = ['worker-read', '--dispatch', required(dispatchId, 'dispatch ID'), '--source', 'auto', '--limit', '100'];
    if (cursor) args.push('--cursor', required(cursor, 'cursor'));
    return this.nativeCall(args);
  }

  private command(...args: string[]) { return commandResult(this.execute, args); }

  async localBots() {
    return rows((await this.command('bot', 'list')).bots, 'bots').filter(bot => bot.server === undefined).map(bot => ({
      id: field(bot, 'id'), name: field(bot, 'name'), purpose: bot.specialty,
      ...(typeof bot.model === 'string' && bot.model && { model: bot.model }),
    }));
  }

  private async runs() {
    const runs = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.command('orchestration', 'run-list', '--full', ...(cursor ? ['--cursor', cursor] : []));
      runs.push(...rows(page.runs, 'runs'));
      cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
      if (cursor) {
        if (cursors.has(cursor)) throw new OrcaAdapterError('invalid_response', 'Orca Run listing repeated a cursor');
        cursors.add(cursor);
      }
    } while (cursor);
    return runs;
  }

  async botRuns(botId: string) {
    const [listing, runs] = await Promise.all([
      this.command('bot', 'chats', '--bot', required(botId, 'bot ID')),
      this.runs(),
    ]);
    const chats = new Set(rows(listing.chats, 'bot chats')
      .filter(chat => !chat.closed && (!chat.home || (chat.homeOf ?? 'owner') === 'owner'))
      .map(chat => field(chat, 'id').replace(/^orca_session_id:/, '')));
    return runs.filter(run =>
      typeof run.coordinator_handle === 'string' && chats.has(run.coordinator_handle.replace(/^orca_session_id:/, '')),
    ).map(run => ({ id: field(run, 'id'), caller: field(run, 'coordinator_handle'), objective: field(run, 'objective') }));
  }

  async findAcceptedBot(previous?: PersistentBot | null, roster?: BotRoster): Promise<Extract<PersistentBot, { state: 'active' }> | undefined> {
    if (!previous || previous.state === 'active' || (previous.state !== 'accepted' && !previous.offer)) return;
    const matches = (roster ?? await this.localBots()).filter(bot =>
      previous.state === 'accepted' ? bot.id === previous.id : matchesBotOffer(bot, previous));
    if (matches.length > 1) throw new Error(`Multiple Orca bots match the ${previous.name} offer`);
    if (matches[0]) return { name: matches[0].name, state: 'active', id: matches[0].id };
  }

  assertBotNameAvailable(name: string, roster: BotRoster) {
    if (roster.some(bot => bot.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`Orca bot name ${name} is already in use. Rename the existing bot in Orca before requesting a new ${name} card.`);
    }
  }

  requestBotOffer(name: string, command: string) {
    return this.command('orchestration', 'send', '--to', `bot:${required(name, 'bot name', maxBotNameLength)}`,
      '--type', 'handoff', '--subject', 'Post the Atlas creation card', '--body',
      `Pod setup requests the Atlas card here. Run \`${command}\` in this chat to propose Atlas. The owner will accept the Orca card.`);
  }

  async ensurePersistentBot(input: BotOffer, previous: PersistentBot | undefined, save: (bot?: PersistentBot) => void): Promise<PersistentBot> {
    if (previous?.state === 'accepted' && !input.replaceMissingAccepted) return previous;
    const { name } = input;
    const roster = await this.localBots();
    if (previous && await this.findAcceptedBot(previous, roster)) return previous;
    if (previous?.state === 'accepted') {
      save();
      previous = undefined;
    }
    this.assertBotNameAvailable(name, roster);
    const offeredAt = Date.now();
    if (previous?.offer && previous.offer.offeredAt > offeredAt - offerWaitMs) {
      if (previous.state === 'requesting') throw new Error(`Orca bot offer outcome is unknown for ${name}. Inspect its chat or retry after five minutes.`);
      return previous;
    }

    const purpose = `${input.purpose} Offer ${crypto.randomUUID()}.`;
    const offer = { purpose, rosterIds: roster.map(bot => bot.id), offeredAt };
    const args = ['bot', 'create', '--offer', '--name', required(name, 'bot name', maxBotNameLength), '--purpose', required(purpose, 'bot purpose'),
      '--agent', 'codex', '--does', input.does, '--reports', input.reports];
    const model = orchestratorModel(input.model);
    if (model !== undefined) args.push('--model', model);
    const chatId = input.offerFromBot ? await this.homeChat(input.offerFromBot) : undefined;
    // Persist the roster and marker before posting. Replacing the proof supersedes the old card.
    save({ name, state: 'requesting', offer });
    let result: Record<string, unknown>;
    try { result = await commandResult(this.execute, args, chatId); } catch (error) {
      if (error instanceof OrcaAdapterError && (error.code === 'unsupported' || error.receiptCode === 'invalid_argument' || error.receiptCode === 'command_not_started' ||
          error.message.endsWith("Run this from a bot's chat.") || error.message.endsWith('Run this from your chat in Orca.'))) save();
      throw error;
    }
    if (result.offered === false) {
      save();
      throw new OrcaAdapterError('unavailable', field(result, 'message'));
    }
    if (result.offered !== true) throw new OrcaAdapterError('invalid_response', 'Orca returned no bot offer outcome');
    return { name, state: 'awaiting_owner_acceptance', receipt: field(result, 'message'), offer };
  }

  private async homeChat(botId: string) {
    const listing = await this.command('bot', 'chats', '--bot', required(botId, 'Atlas bot ID'));
    const homes = rows(listing.chats, 'Atlas chats').filter(chat => chat.home === true && !chat.closed && (chat.homeOf ?? 'owner') === 'owner');
    if (homes.length !== 1) throw new Error('Open Atlas’s Home Chat in Orca before deploying a project');
    return required(field(homes[0]!, 'id'), 'Atlas chat ID');
  }

  async ensureBotTool(botId: string, name: string, argv: string[], beforeMutation = () => {}) {
    const tools = rows((await this.command('bot', 'tools', '--bot', botId)).own, 'bot tools');
    const tool = tools.find(tool => tool.name === name);
    const source = argv.map(arg => /^[A-Za-z0-9_./:-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
    if (tool?.detail === argv.join(' ') || tool?.detail === source) return;
    beforeMutation();
    if (tool) {
      // An existing Atlas tool may point to the Pod checkout used before pod up.
      const legacyPath = typeof tool.detail === 'string' && tool.detail.match(/\/src\/cli\.ts'? atlas mcp (.*)$/);
      const database = argv.at(-1)!;
      if (name !== 'pod' || argv[2] !== 'atlas' || argv[3] !== 'mcp' ||
          !legacyPath || (legacyPath[1] !== database && legacyPath[1] !== `'${database}'`)) {
        throw new Error(`Orca bot tool ${name} already has a different configuration`);
      }
      await this.command('bot', 'tools', 'rm', name, '--bot', botId);
    }
    await this.command('bot', 'tools', 'add', source, '--name', name, '--bot', botId);
  }

  async registeredCheckout(repository: string) {
    const repos = rows((await this.command('repo', 'list')).repos, 'repos');
    const matches = repos.filter(repo => record(repo.gitRemoteIdentity) && repo.gitRemoteIdentity.canonicalKey === `github.com/${repository.toLowerCase()}`);
    if (matches.length > 1) throw new Error(`Multiple Orca checkouts match ${repository}`);
    if (matches[0]) return field(matches[0], 'path');
  }

  async provisionProject(input: ProvisionInput, save: (resources: LaneResources) => void, beforeMutation: () => void): Promise<ProjectResources> {
    const { projectId, repository, path, checkoutKey, lane = 'default', existingRun } = input;
    validateGitCheckout(input, repository);
    const mutate = (...args: string[]) => { beforeMutation(); return this.command(...args); };
    const matches = rows((await this.command('repo', 'list')).repos, 'repos').filter(repo => repo.path === path || (record(repo.gitRemoteIdentity) && repo.gitRemoteIdentity.canonicalKey === `github.com/${repository.toLowerCase()}`));
    if (matches.length > 1 || (matches.length === 1 && matches[0].path !== path)) throw new Error(`Use the checkout already registered in Orca for ${repository}`);
    const repo = matches[0] ?? entity((await mutate('repo', 'add', '--path', path, '--kind', 'git')).repo, 'repo');
    const repoId = field(repo, 'id');
    if (existingRun) return { repoId, caller: existingRun.caller, runId: existingRun.id };
    save({ repoId });
    const worktree = `id:${repoId}::${path}`;
    const suffix = (lane === 'default' ? '' : ` / ${lane}`) + (checkoutKey ? ` [${checkoutKey}]` : '');
    const title = `Pod: ${projectId}${suffix}`;
    const listTerminals = async () => {
      const listing = await this.command('terminal', 'list', '--worktree', worktree, '--include-visual-layouts');
      if (listing.truncated === true) throw new Error('Orca coordinator terminal listing was truncated');
      return { terminals: rows(listing.terminals, 'terminals'), layouts: listing.visualLayouts };
    };
    let { terminals, layouts } = await listTerminals();
    for (let retry = 0; retry < 2 && terminals.length > 0 && layouts === undefined; retry++) {
      await Bun.sleep(100);
      ({ terminals, layouts } = await listTerminals());
    }
    const tabIds = layouts === undefined && terminals.length === 0 ? [] : rows(layouts, 'terminal layouts').flatMap(layout => titledTabs(layout.root, title));
    const coordinators = terminals.filter(item => typeof item.tabId === 'string' && tabIds.includes(item.tabId));
    if (coordinators.length > 1) throw new Error(`Multiple Orca coordinator terminals match ${title}`);
    const terminal = coordinators[0] ?? entity((await mutate('terminal', 'create', '--worktree', worktree, '--title', title)).terminal, 'terminal');
    const caller = field(terminal, 'handle');
    save({ repoId, caller });
    const objective = `Pod project ${projectId} (${repository.toLowerCase()})${suffix}`;
    const runs = (await this.runs()).filter(run => run.objective === objective);
    if (runs.length > 1) throw new Error(`Multiple Orca Runs match ${objective}`);
    const run = runs[0] ?? entity((await mutate('orchestration', 'run-create', '--objective', objective, '--from', caller, '--full')).run, 'run');
    const runId = field(run, 'id');
    if (runs[0] && runs[0].coordinator_handle !== caller) await mutate('orchestration', 'run-use', '--id', runId, '--from', caller, '--full');
    const resources = { repoId, caller, runId };
    save(resources);
    return resources;
  }

  async ensureTask(project: ProjectResources, input: { title: string; spec: string }): Promise<string> {
    const result = await this.command('orchestration', 'task-create', '--task-title', required(input.title, 'title', 200), '--spec', required(input.spec, 'spec', 16384, true), '--run', project.runId, '--from', project.caller, '--full');
    return field(entity(result.task, 'task'), 'id');
  }

  private async codexWorkerCommand(path: string, model?: string) {
    const codex = Bun.which('codex');
    if (!codex) throw new OrcaAdapterError('worker_preflight', 'Codex CLI is not installed');
    const codexArgs = ['--no-daemon', '--sandbox', 'workspace-write', '--ask-for-approval', 'never', '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks', '--disable', 'remote_plugin', '-c', 'check_for_update_on_startup=false', '-c', 'sandbox_workspace_write.network_access=false', '-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'shell_environment_policy.inherit="none"', '-c', 'agents.enabled=false', '-c', 'web_search="disabled"'];
    const servers = async () => {
      const { stdout } = await execFileAsync(codex, [...codexArgs, 'mcp', 'list', '--json'], { cwd: path, timeout: 5000 });
      return rows(JSON.parse(stdout), 'Codex MCP servers');
    };
    try {
      const roots = codexCheckoutRoots(path);
      codexArgs.push('-c', `projects={${roots.map(root => `${JSON.stringify(root)}={trust_level="trusted"}`).join(',')}}`);
      const validatedModel = orchestratorModel(model);
      if (validatedModel !== undefined) codexArgs.push('--model', validatedModel);
      for (const server of await servers()) {
        const serverName = field(server, 'name');
        if (!/^[\w-]+$/.test(serverName)) throw new Error('Unexpected Codex MCP server name');
        codexArgs.push('-c', `mcp_servers.${serverName}.enabled=false`);
      }
      if ((await servers()).some(server => server.enabled !== false)) throw new Error('Codex MCP servers could not be disabled');
      return ['exec', ...[codex, ...codexArgs].map(value => `'${value.replaceAll("'", "'\\''")}'`)].join(' ');
    } catch (error) {
      throw new OrcaAdapterError('worker_preflight', `Codex worker configuration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async dispatchWorker(project: ProjectResources, taskId: string, name: string, model?: string, retryOf?: string,
    beforeStart?: (worktree?: string) => () => void | Promise<void>, verifyRoute?: () => Promise<void>): Promise<{ dispatchId: string; worktree: string }> {
    const repo = `id:${project.repoId}`;
    const listing = await this.command('worktree', 'list', '--repo', repo);
    if (listing.truncated === true) throw new Error('Orca worktree listing was truncated');
    const worktree = rows(listing.worktrees, 'worktrees').find(item => item.branch === `refs/heads/${name}`)
      ?? entity((await this.command('worktree', 'create', '--name', name, '--branch', name, '--repo', repo, '--no-parent', '--setup', 'skip')).worktree, 'worktree');
    const path = field(worktree, 'path');
    if (await lstat(`${path}/${workerReport}`, { throwIfNoEntry: false })) throw new Error('Worker report path already exists in the worktree');
    if (verifyRoute) await verifyRoute();
    const command = await this.codexWorkerCommand(path, model);
    const terminal = entity((await this.command('terminal', 'create', '--worktree', `id:${field(worktree, 'id')}`, '--title', name, '--command', command)).terminal, 'worker terminal');
    const handle = field(terminal, 'handle');
    await this.command('terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', '20000');
    try {
      const confirmation = beforeStart?.(path)();
      if (confirmation) await confirmation;
    } catch (error) {
      if (verifyRoute) await this.command('terminal', 'close', '--terminal', handle).catch(() => undefined);
      throw error;
    }
    const result = await this.command('orchestration', 'worker-start', '--task', taskId, '--run', project.runId, '--from', project.caller, '--terminal', handle, '--timeout-ms', '55000', '--full', ...(retryOf ? ['--retry-of', retryOf] : []));
    const dispatchId = returnedDispatchId(result);
    if (!dispatchId) throw new OrcaAdapterError('unavailable', `Orca worker-start returned no dispatch ID (stage: ${String(result.failedStage ?? result.stage ?? result.state)})`);
    return { dispatchId, worktree: path };
  }

  async getExecutionStatus(worker: WorkerRun): Promise<WorkerExecutionStatus | undefined> {
    if (!worker.taskId) return;
    const result = await this.command('orchestration', 'task-list', '--run', worker.runId, '--full');
    const task = rows(result.tasks, 'tasks').find(task => task.id === worker.taskId);
    if (typeof task?.result === 'string') {
      let report: unknown;
      try { report = JSON.parse(task.result); } catch { report = undefined; }
      if (record(report) && report.provenance === 'worker_report') return { state: report.outcome === 'succeeded' ? 'succeeded' : 'failed', evidence: { kind: 'worker_done', report } };
      if (worker.dispatchId && record(report) && report.provenance === 'pod_worker_report' && report.dispatchId === worker.dispatchId &&
          (report.outcome === 'succeeded' || report.outcome === 'failed')) {
        return { state: report.outcome, evidence: { kind: 'worker_report', report } };
      }
    }
    const dispatchId = worker.dispatchId ?? returnedDispatchId(await this.command('orchestration', 'dispatch-show', '--task', worker.taskId, '--full'));
    if (!dispatchId) throw new OrcaAdapterError('unavailable', `Orca has no Dispatch ID for task ${worker.taskId}`);
    const report = worker.worktree && await readWorkerReport(worker.worktree);
    const status = await this.command('orchestration', 'worker-show', '--dispatch', dispatchId, '--full');
    const projection = entity(status.projection, 'worker projection');
    const stage = entity(projection.stage, 'worker stage');
    const liveness = entity(projection.liveness, 'worker liveness');
    const exact = record(status.observation) && status.observation.exactWorker === true;
    if (report && ((exact && stage.activity === 'done') || liveness.verdict === 'exited')) {
      return { dispatchId, state: report.outcome, evidence: { kind: 'worker_report', report: { provenance: 'pod_worker_report', dispatchId, ...report } } };
    }
    if (liveness.verdict === 'exited') return { dispatchId, state: 'failed', evidence: { kind: 'worker_failure', report: stage.detail ?? 'Worker exited without a report' } };
    if (!worker.dispatchId) return { dispatchId };
  }
  invokeBot(): never { return this.unsupported('invokeBot'); }
  ensureAutomation(): never { return this.unsupported('ensureAutomation'); }
  cancelExecution(): never { return this.unsupported('cancelExecution'); }
}

async function readWorkerReport(path: string): Promise<{ outcome: 'succeeded' | 'failed'; summary: string } | undefined> {
  let file;
  try { file = await open(`${path}/${workerReport}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 8192) throw new Error('Invalid Pod worker report file');
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead === buffer.length) throw new Error('Pod worker report exceeds size limit');
    let report: unknown;
    try { report = JSON.parse(buffer.toString('utf8', 0, bytesRead)); } catch { return; }
    if (!record(report) || (report.outcome !== 'succeeded' && report.outcome !== 'failed') || typeof report.summary !== 'string' || !report.summary.trim()) throw new Error('Invalid Pod worker report');
    return { outcome: report.outcome, summary: report.summary };
  } finally { await file.close(); }
}
