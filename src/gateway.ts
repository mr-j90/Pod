import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { readFileSync, statSync } from 'node:fs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { dirname, isAbsolute } from 'node:path';
import { readAtlasToken } from './atlas';
import { canUpdateLanes, defaultProject, githubRepository, parseManifest, projectLanes, specFor } from './core';
import { findOrCloneCheckout, type cloneRepository } from './checkout';
import { OrcaAdapter } from './orca';
import { deployProject, planProjectProposal, projectExecutionStatus } from './orchestrator';
import { activeLane, assertDatabaseReady, defaultDatabasePath, laneResources, manifestHash, Store, type DeploymentResources, type Project, type ProjectBot, type ProjectManifest, type WorkerRun } from './store';

type Principal = { id: string; token: string; role: 'project' | 'atlas'; projects: string[]; discoverProjects: boolean };
type Config = { principals: Principal[] };
type ProjectSummary = Pick<Project, 'id' | 'name' | 'state'> & { bot?: Pick<Extract<ProjectBot, { state: 'active' }>, 'id' | 'state'> };
const dependencyInput = z.strictObject({ dependsOn: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), description: z.string().min(1) });
const repositoryInput = z.strictObject({ repository: z.string().refine(githubRepository, 'Expected a GitHub owner/repo') });
const manifestInput = z.strictObject({
  manifest: z.record(z.string(), z.unknown()),
  repoPath: z.string().max(4096).refine(path => isAbsolute(path) && !path.includes('\0'), 'Expected an absolute checkout path').optional(),
});

function loadConfig(path: string): Config {
  const info = statSync(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && info.uid !== process.getuid())) throw new Error('Gateway config must be an owner-only file owned by the current user');
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object' || !('principals' in value) || !Array.isArray(value.principals)) throw new Error('Gateway config requires a principals array');
  const ids = new Set<string>(), tokens = new Set<string>();
  const principals: Principal[] = value.principals.map((item: unknown) => {
    if (!item || typeof item !== 'object' || !('id' in item) || !('token' in item) || !('role' in item) || !('projects' in item) || typeof item.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id) || typeof item.token !== 'string' || !/^[A-Za-z0-9_-]{32,}$/.test(item.token) || (item.role !== 'project' && item.role !== 'atlas') || !Array.isArray(item.projects) || !item.projects.every((x: unknown) => typeof x === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(x))) throw new Error('Invalid gateway principal');
    const discoverProjects = 'discoverProjects' in item ? item.discoverProjects : false;
    if (typeof discoverProjects !== 'boolean' || (discoverProjects && item.role !== 'atlas')) throw new Error('Invalid Atlas project discovery grant');
    if (!discoverProjects && item.projects.length === 0) throw new Error('Invalid gateway principal');
    if (ids.has(item.id) || tokens.has(item.token)) throw new Error('Duplicate gateway principal or token');
    if (item.role === 'project' && (item.projects.length !== 1 || item.projects[0] !== item.id)) throw new Error('Project principal ID must match its sole project scope');
    ids.add(item.id); tokens.add(item.token);
    return { id: item.id, token: item.token, role: item.role, projects: item.projects, discoverProjects };
  });
  return { principals };
}

function projectSummary({ id, name, state }: Project) { return { id, name, state }; }

function projectInScope(project: ProjectManifest, principal: Principal) {
  return principal.discoverProjects ? JSON.parse(project.manifest)?.spec?.reportsTo === principal.id : principal.projects.includes(project.id);
}

function projectInventory(store: Store, principal: Principal): ProjectSummary[] {
  if (!principal.discoverProjects) return store.projects().filter(project => projectInScope(project, principal)).map(projectSummary);

  return store.db.transaction(() => store.projects().flatMap(project => {
    if (!projectInScope(project, principal)) return [];
    const deployment = store.latestProvisioning(project.id);
    if (deployment?.manifestHash !== manifestHash(project.manifest)) return [];
    const resources: DeploymentResources = JSON.parse(deployment.resources);
    const primary = projectLanes(project.id, specFor(project)).map(({ name }) => laneResources(resources, name)).find(activeLane);
    const bot = primary?.bot;
    return bot?.state === 'active' ? [{ ...projectSummary(project), bot: { id: bot.id, state: bot.state } }] : [];
  }))();
}

function projectBotSummary(store: Store, project: ProjectSummary) {
  if (project.bot) return project.bot;
  const latest = store.latestProvisioning(project.id);
  const { bot }: DeploymentResources = latest ? JSON.parse(latest.resources) : {};
  if (!bot) return null;
  if (bot.state === 'active') return { id: bot.id, state: bot.state };
  return { name: bot.name, state: bot.state };
}

function projectLaneDetails(store: Store, project: Project) {
  const { lanes, ...execution } = projectExecutionStatus(store, project);
  return specFor(project).orchestrators === undefined && !lanes.some(lane => lane.orphanedBots?.length)
    ? execution : { ...execution, lanes };
}

function portfolioStatus(store: Store, principal: Principal) {
  return store.db.transaction(() => {
    const inventory = projectInventory(store, principal);
    const visible = new Set(inventory.map(project => project.id));
    const projects = inventory.map(project => {
      const workerStatus: Partial<Record<WorkerRun['state'], number>> = {};
      for (const { state } of store.workers(project.id)) workerStatus[state] = (workerStatus[state] ?? 0) + 1;
      return { ...project, bot: projectBotSummary(store, project), workerStatus, ...projectLaneDetails(store, store.project(project.id)!) };
    });
    const openDependencies = store.dependencies().filter(({ state, projectId, dependsOn }) =>
      state === 'open' && visible.has(projectId) && visible.has(dependsOn));
    return { projects, openDependencies };
  })();
}

export function gatewayHealthProof(token: string, challenge: string) {
  return createHmac('sha256', token).update(challenge).digest('hex');
}

export function startGateway(configPath: string, port = 0, options: {
  database?: string;
  service?: boolean;
  orca?: Parameters<typeof deployProject>[1] & Pick<OrcaAdapter, 'registeredCheckout'>;
  clone?: typeof cloneRepository;
} = {}) {
  const config = loadConfig(configPath);
  const database = options.database ?? defaultDatabasePath();
  assertDatabaseReady(database);
  const openStore = () => new Store(database);
  const orca = options.orca ?? new OrcaAdapter();
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  const server = Bun.serve({ hostname: '127.0.0.1', port, maxRequestBodySize: 65536, idleTimeout: 120, async fetch(request) {
    const url = new URL(request.url);
    const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
    const host = `127.0.0.1:${server.port}`;
    if (request.headers.get('host') !== host) return reply({ error: 'Invalid host' }, 403);
    const origin = request.headers.get('origin');
    if (origin && origin !== `http://${host}`) return reply({ error: 'Invalid origin' }, 403);
    if (request.method === 'GET' && url.pathname === '/v1/health') return reply({ ok: true });
    if (request.method === 'GET' && url.pathname === '/v1/service/health' && options.service && options.database) {
      const challenge = url.searchParams.get('challenge');
      if (!challenge || !/^[a-f0-9-]{36}$/.test(challenge)) return reply({ error: 'Invalid challenge' }, 400);
      try {
        const token = readAtlasToken(options.database);
        if (token) return reply({ proof: gatewayHealthProof(token, challenge) });
      } catch { /* A service with an unreadable token cannot prove its identity. */ }
      return reply({ error: 'Service token unavailable' }, 503);
    }
    const authorization = request.headers.get('authorization') ?? '';
    const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const candidate = Buffer.from(supplied);
    const matchesToken = (token: string) => { const expected = Buffer.from(token); return candidate.length === expected.length && timingSafeEqual(candidate, expected); };
    let principal = config.principals.find(p => matchesToken(p.token));
    if (!principal && /^[A-Za-z0-9_-]{43}$/.test(supplied)) {
      const store = openStore();
      try {
        const token = store.activeAtlas() ? readAtlasToken(store.path) : undefined;
        if (token && matchesToken(token)) principal = { id: 'atlas', role: 'atlas', discoverProjects: true, projects: [], token };
      } catch { return reply({ error: 'Unauthorized' }, 401); }
      finally { store.close(); }
    }
    if (!principal) return reply({ error: 'Unauthorized' }, 401);
    if (request.method === 'GET' && url.pathname === '/v1/atlas/health') return principal.role === 'atlas' ? reply({ ok: true }) : reply({ error: 'Forbidden' }, 403);
    if (url.pathname === '/mcp') {
      const mcp = new McpServer({ name: 'pod', version: '0.1.0' }, { instructions:
        'To add a repository, Atlas calls pod_add_project once and directs the owner to the card in Atlas’s Home Chat. Pod activates the project after the owner accepts in Orca.',
      });
      // Tool calls return through the same authenticated HTTP handler as direct clients.
      const call = async (path: string, method = 'GET', body?: unknown) => {
        const result = await fetch(`http://${host}${path}`, { method, redirect: 'error', proxy: false, headers: { Authorization: authorization, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { content: [{ type: 'text' as const, text: await result.text() }], isError: !result.ok };
      };
      for (const prefix of ['pod', 'fleet']) {
        mcp.registerTool(`${prefix}_list_projects`, { description: 'List projects available to this identity', inputSchema: {} }, () => call('/v1/projects'));
        mcp.registerTool(`${prefix}_get_project`, { description: 'Get a scoped project', inputSchema: { id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/) } }, ({ id }) => call(`/v1/projects/${id}`));
        if (principal.role === 'project') {
          mcp.registerTool(`${prefix}_get_inbox`, { description: 'Read your project inbox', inputSchema: {} }, () => call(`/v1/agents/${principal.id}/inbox`));
          mcp.registerTool(`${prefix}_send_message`, { description: 'Send a message from your project', inputSchema: { to: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), subject: z.string().min(1).max(4096), body: z.string().min(1).max(60000) } }, data => call('/v1/messages', 'POST', data));
          mcp.registerTool(`${prefix}_ack_message`, { description: 'Acknowledge a message received by your project', inputSchema: { id: z.string().uuid() } }, ({ id }) => call(`/v1/messages/${id}/ack`, 'POST'));
          mcp.registerTool(`${prefix}_create_dependency`, { description: 'Create a dependency from your project', inputSchema: dependencyInput }, data => call('/v1/dependencies', 'POST', data));
          mcp.registerTool(`${prefix}_resolve_dependency`, { description: 'Resolve a dependency on your project', inputSchema: { id: z.string().uuid() } }, ({ id }) => call(`/v1/dependencies/${id}/resolve`, 'POST'));
        }
      }
      if (principal.role === 'atlas') {
        mcp.registerTool('pod_get_portfolio_status', { description: 'Brief Atlas on visible projects and their open dependencies', inputSchema: {} }, () => call('/v1/portfolio/status'));
        mcp.registerTool('pod_add_project', { description: 'Add a GitHub owner/repo with defaults and post an owner card in Atlas’s Home Chat. Pod completes setup after the owner accepts.', inputSchema: repositoryInput }, data => call('/v1/projects/propose', 'POST', data));
        mcp.registerTool('pod_propose_project', { description: 'Apply a custom project manifest and post one Orca bot card per new lane in Atlas’s Home Chat. Pod activates each lane after the owner accepts its card.', inputSchema: manifestInput }, data => call('/v1/projects/propose', 'POST', data));
      }
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      return transport.handleRequest(request);
    }
    if (request.method === 'POST' && url.pathname === '/v1/projects/propose') {
      if (principal.role !== 'atlas') return reply({ error: 'Forbidden' }, 403);
      const input = z.union([repositoryInput, manifestInput]).safeParse(await request.json().catch(() => undefined));
      if (!input.success) return reply({ error: 'Expected a GitHub owner/repo or Project manifest' }, 400);
      const store = openStore();
      try {
        const auditPosition = store.auditPosition();
        const data = input.data;
        let project: ProjectManifest, repository: string | undefined;
        try {
          if ('repository' in data) {
            repository = data.repository.toLowerCase();
            project = defaultProject(repository);
            const usesRepository = (record: Project) => {
              const first: unknown = JSON.parse(record.manifest)?.spec?.integrations?.github?.repositories?.[0];
              return typeof first === 'string' && first.toLowerCase() === repository;
            };
            const existing = store.projects().find(record => projectInScope(record, principal) && usesRepository(record));
            if (existing) project = existing;
            else if (store.project(project.id)) project = defaultProject(repository, `${project.id}-${manifestHash(repository).slice(0, 8)}`);
          } else project = parseManifest(data.manifest);
        } catch (error) { return reply({ error: error instanceof Error ? error.message : 'Invalid manifest' }, 400); }
        const original = store.project(project.id);
        const allowed = (existing: Project | null) => {
          return (existing ? projectInScope(existing, principal) : principal.discoverProjects) && projectInScope(project, principal);
        };
        if (!allowed(original)) return reply({ error: 'Forbidden' }, 403);
        const atlas = store.activeAtlas();
        if (!atlas) return reply({ error: 'Run pod up and connect Atlas before adding a project' }, 409);
        const previous = store.latestProvisioning(project.id);
        const savedPath: string | undefined = previous && JSON.parse(previous.resources).repoPath;
        const repoPath = 'manifest' in data ? data.repoPath ?? savedPath : savedPath ??
          await findOrCloneCheckout(repository!, dirname(store.path), await orca.registeredCheckout(repository!), options.clone);
        let checkout: ReturnType<typeof planProjectProposal>['checkout'];
        try { ({ checkout } = planProjectProposal(project, repoPath)); }
        catch (error) { return reply({ error: error instanceof Error ? error.message : 'Invalid deployment plan' }, 400); }
        const registered = store.db.transaction(() => {
          if (store.projectRemovedSince(project.id, auditPosition)) throw new Error(`Project ${project.id} was removed while preparing the proposal`);
          const old = store.project(project.id);
          if (original && old?.registrationId !== original.registrationId) throw new Error(`Project ${project.id} registration changed while preparing the proposal`);
          if (!allowed(old)) return null;
          if (old && old.manifest !== project.manifest && old.state !== 'draft' &&
              (!['active', 'awaiting_owner_acceptance', 'degraded'].includes(old.state) || !canUpdateLanes(old, project))) {
            throw new Error(`Project ${project.id} is already ${old.state}`);
          }
          return !old || old.manifest !== project.manifest ? store.register(project) : old;
        }).immediate();
        if (!registered) return reply({ error: 'Forbidden' }, 403);
        return reply(await deployProject(store, orca, registered, {
          repoPath: checkout.path, offerFromBot: atlas.bot.id, replaceMissingAccepted: false,
        }), previous ? 200 : 201);
      } catch (error) { return reply({ error: error instanceof Error ? error.message : 'Project setup failed' }, 409); }
      finally { store.close(); }
    }
    if (request.method === 'POST' && url.pathname === '/v1/messages') {
      if (principal.role !== 'project') return reply({ error: 'Forbidden' }, 403);
      if (Number(request.headers.get('content-length') ?? '0') > 65536) return reply({ error: 'Request too large' }, 413);
      let data: unknown;
      try { const body = await request.text(); if (body.length > 65536) return reply({ error: 'Request too large' }, 413); data = JSON.parse(body); } catch { return reply({ error: 'Invalid request' }, 400); }
      if (!data || typeof data !== 'object' || !('to' in data) || !('subject' in data) || !('body' in data) || typeof data.to !== 'string' || typeof data.subject !== 'string' || typeof data.body !== 'string' || !data.to || !data.subject || !data.body || 'from' in data) return reply({ error: 'Invalid request' }, 400);
      const store = openStore();
      try { return reply({ id: store.send(principal.id, data.to, data.subject, data.body) }, 201); }
      catch { return reply({ error: 'Message rejected' }, 403); }
      finally { store.close(); }
    }
    const ack = /^\/v1\/messages\/([a-f0-9-]+)\/ack$/.exec(url.pathname);
    if (request.method === 'POST' && ack) {
      if (principal.role !== 'project') return reply({ error: 'Forbidden' }, 403);
      const store = openStore();
      try { store.ack(ack[1]!, principal.id); return reply({ acknowledged: ack[1] }); }
      catch { return reply({ error: 'Message not found' }, 404); }
      finally { store.close(); }
    }
    if (request.method === 'POST' && url.pathname === '/v1/dependencies') {
      if (principal.role !== 'project') return reply({ error: 'Forbidden' }, 403);
      const input = dependencyInput.safeParse(await request.json().catch(() => undefined));
      if (!input.success) return reply({ error: 'Invalid request' }, 400);
      const store = openStore();
      try {
        const { id, created } = store.dependency(principal.id, input.data.dependsOn, input.data.description);
        return reply({ id }, created ? 201 : 200);
      } catch { return reply({ error: 'Dependency rejected' }, 403); }
      finally { store.close(); }
    }
    const resolve = /^\/v1\/dependencies\/([a-f0-9-]+)\/resolve$/.exec(url.pathname);
    if (request.method === 'POST' && resolve) {
      if (principal.role !== 'project') return reply({ error: 'Forbidden' }, 403);
      const id = resolve[1]!;
      const store = openStore();
      try { store.resolveDependency(id, principal.id); return reply({ resolved: id }); }
      catch { return reply({ error: 'Dependency not found' }, 404); }
      finally { store.close(); }
    }
    if (request.method !== 'GET') return reply({ error: 'Not found' }, 404);
    const store = openStore();
    try {
      if (url.pathname === '/v1/portfolio/status') {
        return principal.role === 'atlas' ? reply(portfolioStatus(store, principal)) : reply({ error: 'Forbidden' }, 403);
      }
      if (url.pathname === '/v1/projects') return reply(projectInventory(store, principal));
      const project = /^\/v1\/projects\/([a-z0-9-]+)(?:\/status)?$/.exec(url.pathname);
      if (project) {
        const id = project[1]!;
        const item = store.project(id);
        if (principal.discoverProjects) {
          const summary = projectInventory(store, principal).find(item => item.id === id);
          return summary && item ? reply({ ...summary, ...projectLaneDetails(store, item) }) : reply({ error: 'Forbidden' }, 403);
        }
        if (!principal.projects.includes(id)) return reply({ error: 'Forbidden' }, 403);
        return item ? reply({ ...projectSummary(item), ...projectLaneDetails(store, item) }) : reply({ error: 'Not found' }, 404);
      }
      const inbox = /^\/v1\/agents\/([a-z0-9-]+)\/inbox$/.exec(url.pathname);
      if (inbox) {
        if (principal.role !== 'project' || inbox[1] !== principal.id) return reply({ error: 'Forbidden' }, 403);
        return reply(store.messages(principal.id).filter(m => m.to === principal.id && (m.state === 'pending' || m.state === 'delivered')));
      }
      return reply({ error: 'Not found' }, 404);
    } finally { store.close(); }
  } });
  return server;
}
