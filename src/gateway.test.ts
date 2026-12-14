import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startGateway } from './gateway';
import { Store } from './store';
import { OrcaAdapter } from './orca';
import { prepareCheckout } from '../tests/fixtures/provisioning/checkout';

test('only in-scope Atlas identities can propose a YAML project and its Orca card', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pod-proposals-')));
  const repoPath = prepareCheckout(join(dir, 'alpha'), 'fixtures/alpha');
  const store = new Store(join(dir, 'pod.sqlite'));
  const config = join(dir, 'config.json');
  const manifest = Bun.YAML.parse(readFileSync(resolve('tests/fixtures/provisioning/alpha.yaml'), 'utf8'));
  const principals = [
    { id: 'alpha', token: 'p'.repeat(32), role: 'project', projects: ['alpha'] },
    { id: 'atlas', token: 'a'.repeat(32), role: 'atlas', projects: [], discoverProjects: true },
    { id: 'scoped', token: 's'.repeat(32), role: 'atlas', projects: ['alpha'] },
    { id: 'other-atlas', token: 'o'.repeat(32), role: 'atlas', projects: [], discoverProjects: true },
  ];
  writeFileSync(config, JSON.stringify({ principals }), { mode: 0o600 });
  const orca = new OrcaAdapter(async () => JSON.stringify({ ok: true, result: { app: { running: true },
    runtime: { state: 'ready', reachable: true, capabilities: ['orchestration.contract.v1', 'project-host-setup.v1', 'bots.create.v1', 'bots.create-offer-agent.v1'] } } }));
  const offers: string[] = [];
  orca.ensurePersistentBot = async ({ name, offerFromBot }, previous) => {
    expect(offerFromBot).toBe('atlas-bot');
    if (previous?.state === 'awaiting_owner_acceptance') return previous;
    offers.push(name);
    return { name, state: 'awaiting_owner_acceptance', receipt: 'alpha-offer' };
  };
  const server = startGateway(config, 0, { orca, database: store.path });
  try {
    store.beginAtlasDeployment('http://127.0.0.1:8787/mcp');
    store.saveAtlasDeployment({ name: 'Atlas', id: 'atlas-bot', state: 'active' }, 'active');
    const post = (token: string, body: object) => fetch(`http://127.0.0.1:${server.port}/v1/projects/propose`, {
      method: 'POST', proxy: false, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    for (const { token } of [principals[0], principals[2], principals[3]]) {
      expect((await post(token, { manifest, repoPath })).status).toBe(403);
    }
    expect(store.projects()).toEqual([]);
    expect(offers).toEqual([]);

    const response = await post(principals[1].token, { manifest, repoPath });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ state: 'awaiting_owner_acceptance', resources: { repoPath } });
    expect((await post(principals[2].token, { manifest, repoPath })).status).toBe(200);
    expect(store.project('alpha')?.state).toBe('awaiting_owner_acceptance');
    expect(offers).toEqual(['pod-alpha']);
  } finally { await server.stop(true); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Atlas discovers newly provisioned projects through the gateway', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pod-discovery-'));
  const previous = process.env.POD_DB;
  const database = join(dir, 'pod.sqlite');
  process.env.POD_DB = database;
  const config = join(dir, 'config.json');
  const alpha = 'a'.repeat(32), atlas = 'b'.repeat(32), narrow = 'c'.repeat(32);
  const store = new Store(database);
  const register = (id: string, name: string, reportsTo = 'atlas') => store.register({ id, name, state: 'draft', manifest: JSON.stringify({
    spec: {
      reportsTo,
      lifecycle: { desiredState: 'active' },
      orchestrator: { template: 'project-orchestrator', version: '0.1.0', provider: 'codex' },
      integrations: { github: { repositories: [`example/${id}`] } },
      execution: { maxConcurrentWorkers: 1 },
    },
  }) });
  const deploy = (id: string, accepted: boolean) => {
    const { run } = store.beginDeployment(store.project(id)!);
    const runId = `run-${id}`;
    const name = `pod-${id}`;
    store.saveProvisioning(run, {
      runId, bot: accepted ? { name, runId, id: `bot-${name}`, state: 'active' } : { name, receipt: 'pending', state: 'awaiting_owner_acceptance' },
    }, accepted ? 'active' : 'awaiting_owner_acceptance');
  };
  let server: ReturnType<typeof startGateway> | undefined;
  try {
    writeFileSync(config, JSON.stringify({ principals: [
      { id: 'alpha', token: alpha, role: 'project', projects: ['alpha'] },
      { id: 'atlas', token: atlas, role: 'atlas', projects: [], discoverProjects: true },
      { id: 'narrow-atlas', token: narrow, role: 'atlas', projects: ['alpha'] },
    ] }), { mode: 0o600 });
    server = startGateway(config);
    const base = `http://127.0.0.1:${server.port}`;
    const get = (path: string, token = atlas) => fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const callTool = async (token: string, name: string, args: object = {}) => {
      const response = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).result;
    };
    const list = async (token: string) => {
      const result = await callTool(token, 'pod_list_projects');
      expect(result.isError).toBe(false);
      return JSON.parse(result.content[0].text);
    };

    register('alpha', 'Alpha');
    register('beta', 'Beta');
    register('draft', 'Draft');
    register('elsewhere', 'Elsewhere', 'another-atlas');
    deploy('alpha', true);
    deploy('elsewhere', true);
    const first = { id: 'alpha', name: 'Alpha', state: 'active', bot: { id: 'bot-pod-alpha', state: 'active' } };
    expect(await list(atlas)).toEqual([first]);
    deploy('beta', false);
    expect(await list(atlas)).toEqual([first]);
    expect((await get('/v1/projects/beta')).status).toBe(403);

    deploy('beta', true);
    const second = { id: 'beta', name: 'Beta', state: 'active', bot: { id: 'bot-pod-beta', state: 'active' } };
    expect(await list(atlas)).toEqual([first, second]);
    for (const path of ['/v1/projects/beta', '/v1/projects/beta/status']) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(second);
    }
    const detail = await callTool(atlas, 'pod_get_project', { id: 'beta' });
    expect(detail.isError).toBe(false);
    expect(JSON.parse(detail.content[0].text)).toEqual(second);
    for (const id of ['draft', 'elsewhere']) {
      expect((await get(`/v1/projects/${id}`)).status).toBe(403);
      expect((await get(`/v1/projects/${id}/status`)).status).toBe(403);
      expect((await callTool(atlas, 'pod_get_project', { id })).isError).toBe(true);
    }
    expect(await list(alpha)).toEqual([{ id: 'alpha', name: 'Alpha', state: 'active' }]);
    expect(await list(narrow)).toEqual([{ id: 'alpha', name: 'Alpha', state: 'active' }]);
    expect((await get('/v1/projects/beta', alpha)).status).toBe(403);
    expect((await get('/v1/projects/beta', narrow)).status).toBe(403);

    store.setState('alpha', 'paused');
    const pausedInventory = [{ ...first, state: 'paused' }, second];
    expect(await list(atlas)).toEqual(pausedInventory);
    const response = await get('/v1/projects');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(pausedInventory);
  } finally {
    await server?.stop(true);
    store.close();
    if (previous === undefined) delete process.env.POD_DB; else process.env.POD_DB = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Atlas receives a consolidated portfolio briefing for its visible projects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pod-portfolio-'));
  const previous = process.env.POD_DB;
  const database = join(dir, 'pod.sqlite');
  process.env.POD_DB = database;
  const config = join(dir, 'config.json');
  const atlas = 'a'.repeat(32), scoped = 's'.repeat(32), beta = 'b'.repeat(32);
  const path = '/v1/portfolio/status';
  const toolName = 'pod_get_portfolio_status';
  const store = new Store(database);
  let server: ReturnType<typeof startGateway> | undefined;
  try {
    writeFileSync(config, JSON.stringify({ principals: [
      { id: 'atlas', token: atlas, role: 'atlas', projects: [], discoverProjects: true },
      { id: 'scoped-atlas', token: scoped, role: 'atlas', projects: ['alpha', 'pending'] },
      { id: 'beta', token: beta, role: 'project', projects: ['beta'] },
    ] }), { mode: 0o600 });

    for (const [id, name, reportsTo] of [
      ['gamma', 'Gamma', 'another-atlas'], ['beta', 'Beta', 'atlas'], ['alpha', 'Alpha', 'atlas'], ['pending', 'Pending', 'atlas'],
    ]) {
      const manifest = JSON.stringify({ spec: { reportsTo, policies: { allowCrossProjectAccess: true } } });
      store.register({ id, name, manifest, state: 'draft' });
      const { run } = store.beginDeployment(store.project(id)!);
      const runId = `run-${id}`;
      const botName = `pod-${id}`;
      if (id === 'pending') {
        store.saveProvisioning(run, { runId, bot: { name: botName, runId, state: 'awaiting_owner_acceptance', receipt: 'pending-offer' } }, 'awaiting_owner_acceptance');
      } else {
        store.saveProvisioning(run, { runId, bot: { name: botName, runId, id: `bot-${id}`, state: 'active' } }, 'active');
        const issue = { sourceId: '1', number: 1, title: 'Test issue', state: 'open', url: `https://example.com/${id}/issues/1`, updatedAt: '2026-12-13T12:00:00Z' };
        store.ingestIssues(id, `github:example/${id}`, [issue], undefined);
        const worker = store.reserveWorker(store.project(id)!, store.events(id)[0]!, runId, 1)!;
        store.startWorker(worker.id, `dispatch-${id}`, null);
        if (id === 'beta') store.settleWorker(worker.id, 'succeeded', { summary: 'Done' });
        if (id === 'gamma') store.settleWorker(worker.id, 'failed', { summary: 'Failed' });
      }
    }
    store.setState('beta', 'paused');
    const blocker = { projectId: 'alpha', dependsOn: 'beta', description: 'Publish the schema', state: 'open' };
    const { id } = store.dependency(blocker.projectId, blocker.dependsOn, blocker.description);
    store.resolveDependency(store.dependency('beta', 'alpha', 'Review the change').id);
    store.dependency('alpha', 'gamma', 'Wait for an out-of-scope provider');
    store.dependency('gamma', 'beta', 'Out-of-scope requester');

    server = startGateway(config);
    const base = `http://127.0.0.1:${server.port}`;
    const request = (path: string, token?: string, method = 'GET') => fetch(`${base}${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const rpc = async (token: string, method: string, params: object = {}) => {
      const response = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).result;
    };

    const response = await request(path, atlas);
    expect(response.status).toBe(200);
    const alphaSummary = { id: 'alpha', name: 'Alpha', state: 'active', bot: { id: 'bot-alpha', state: 'active' }, workerStatus: { running: 1 } };
    const expected = {
      projects: [alphaSummary, { id: 'beta', name: 'Beta', state: 'paused', bot: { id: 'bot-beta', state: 'active' }, workerStatus: { succeeded: 1 } }],
      openDependencies: [{ id, ...blocker }],
    };
    expect(await response.json()).toEqual(expected);

    const call = { name: toolName, arguments: {} };
    const result = await rpc(atlas, 'tools/call', call);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toEqual(expected);
    expect(await (await request(path, scoped)).json()).toEqual({
      projects: [alphaSummary, { id: 'pending', name: 'Pending', state: 'awaiting_owner_acceptance', bot: { name: 'pod-pending', state: 'awaiting_owner_acceptance' }, workerStatus: {} }],
      openDependencies: [],
    });

    expect((await request(path)).status).toBe(401);
    expect((await request(path, beta)).status).toBe(403);
    expect((await rpc(beta, 'tools/list')).tools.map((tool: { name: string }) => tool.name)).not.toContain(toolName);
    expect((await rpc(beta, 'tools/call', call)).isError).toBe(true);
    expect((await request(`/v1/dependencies/${id}/resolve`, beta, 'POST')).status).toBe(200);
    expect(await (await request(path, atlas)).json()).toEqual({ ...expected, openDependencies: [] });
  } finally {
    await server?.stop(true);
    store.close();
    if (previous === undefined) delete process.env.POD_DB; else process.env.POD_DB = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway authenticates and confines project and inbox reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pod-gateway-'));
  const previous = process.env.POD_DB;
  process.env.POD_DB = join(dir, 'pod.sqlite');
  const config = join(dir, 'config.json');
  const alpha = 'a'.repeat(32), beta = 'b'.repeat(32), atlas = 'c'.repeat(32);
  writeFileSync(config, JSON.stringify({ principals: [
    { id: 'alpha', token: alpha, role: 'project', projects: ['alpha'] },
    { id: 'beta', token: beta, role: 'project', projects: ['beta'] },
    { id: 'atlas', token: atlas, role: 'atlas', projects: ['alpha'] },
  ] }), { mode: 0o600 });
  const store = new Store();
  const manifest = JSON.stringify({ spec: { policies: { allowCrossProjectAccess: true } } });
  store.register({ id: 'alpha', name: 'Alpha', manifest, state: 'draft' });
  store.register({ id: 'beta', name: 'Beta', manifest, state: 'draft' });
  store.send('alpha', 'beta', 'subject', 'body');
  store.close();
  const server = startGateway(config);
  try {
    const get = (path: string, token?: string) => fetch(`http://127.0.0.1:${server.port}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    expect((await get('/v1/health')).status).toBe(200);
    const rpc = (token: string, method: string, params: object = {}, extra: Record<string, string> = {}) => fetch(`http://127.0.0.1:${server.port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26', ...extra }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    expect((await rpc(alpha, 'tools/list', {}, { Origin: 'http://evil.example' })).status).toBe(403);
    expect((await rpc('x'.repeat(32), 'tools/list')).status).toBe(401);
    const listed = await (await rpc(alpha, 'tools/list')).json();
    expect(listed.result.tools.map((tool: {name: string}) => tool.name)).toContain('pod_list_projects');
    expect(listed.result.tools.map((tool: {name: string}) => tool.name)).toContain('fleet_list_projects');
    const legacy = await (await rpc(alpha, 'tools/call', { name: 'fleet_list_projects', arguments: {} })).json();
    expect(JSON.parse(legacy.result.content[0].text)).toHaveLength(1);
    const scoped = await (await rpc(alpha, 'tools/call', { name: 'pod_get_project', arguments: { id: 'beta' } })).json();
    expect(scoped.result.isError).toBe(true);
    const inbox = await (await rpc(beta, 'tools/call', { name: 'pod_get_inbox', arguments: {} })).json();
    expect(JSON.parse(inbox.result.content[0].text).length).toBe(1);
    const atlasTools = await (await rpc(atlas, 'tools/list')).json();
    expect(atlasTools.result.tools.map((tool: {name: string}) => tool.name).sort()).toEqual([
      'fleet_get_project', 'fleet_list_projects', 'pod_add_project', 'pod_get_portfolio_status',
      'pod_get_project', 'pod_list_projects', 'pod_propose_project',
    ]);
    expect(listed.result.tools.map((tool: {name: string}) => tool.name).sort()).toEqual(
      ['fleet', 'pod'].flatMap(prefix =>
        ['ack_message', 'create_dependency', 'get_inbox', 'get_project', 'list_projects', 'resolve_dependency', 'send_message']
          .map(name => `${prefix}_${name}`)),
    );
    const adopt = { bot: 'existing-bot', project: 'alpha', lane: 'default', yes: true };
    expect((await (await rpc(atlas, 'tools/call', { name: 'pod_adopt_bot', arguments: adopt })).json()).result.isError).toBe(true);
    expect((await fetch(`http://127.0.0.1:${server.port}/v1/projects/alpha/adopt`, {
      method: 'POST', headers: { Authorization: `Bearer ${atlas}`, 'Content-Type': 'application/json' }, body: JSON.stringify(adopt),
    })).status).toBe(404);

    expect((await get('/v1/projects')).status).toBe(401);
    expect((await get('/v1/projects', 'x'.repeat(32))).status).toBe(401);
    expect(await (await get('/v1/projects', alpha)).json()).toEqual([{ id: 'alpha', name: 'Alpha', state: 'draft' }]);
    expect((await get('/v1/projects/beta', alpha)).status).toBe(403);
    expect((await get('/v1/agents/beta/inbox', alpha)).status).toBe(403);
    expect((await get('/v1/agents/alpha/inbox', atlas)).status).toBe(403);
    expect(await (await get('/v1/agents/alpha/inbox', alpha)).json()).toEqual([]);
    expect((await (await get('/v1/agents/beta/inbox', beta)).json()).length).toBe(1);
    expect((await fetch(`http://127.0.0.1:${server.port}/v1/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alpha}` } })).status).toBe(404);
    const post = (path: string, token: string, body?: unknown) => fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    expect((await post('/v1/messages', alpha, { from: 'beta', to: 'alpha', subject: 'x', body: 'x' })).status).toBe(400);
    expect((await post('/v1/messages', atlas, { to: 'beta', subject: 'x', body: 'x' })).status).toBe(403);
    const created = await post('/v1/messages', alpha, { to: 'beta', subject: 'new', body: 'hello' });
    expect(created.status).toBe(201);
    const message = await created.json();
    expect((await post(`/v1/messages/${message.id}/ack`, alpha)).status).toBe(404);
    expect((await post(`/v1/messages/${message.id}/ack`, beta)).status).toBe(200);
    expect((await (await get('/v1/agents/beta/inbox', beta)).json()).length).toBe(1);
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.POD_DB; else process.env.POD_DB = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('projects exchange durable messages and resolve a dependency under scoped identities', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pod-dependency-'));
  const previous = process.env.POD_DB;
  const database = join(dir, 'pod.sqlite');
  process.env.POD_DB = database;
  const config = join(dir, 'config.json');
  const alpha = 'a'.repeat(32), beta = 'b'.repeat(32), gamma = 'g'.repeat(32), closed = 'c'.repeat(32), atlas = 't'.repeat(32);
  let server: ReturnType<typeof startGateway> | undefined;
  try {
    writeFileSync(config, JSON.stringify({ principals: [
      { id: 'alpha', token: alpha, role: 'project', projects: ['alpha'] },
      { id: 'beta', token: beta, role: 'project', projects: ['beta'] },
      { id: 'gamma', token: gamma, role: 'project', projects: ['gamma'] },
      { id: 'closed', token: closed, role: 'project', projects: ['closed'] },
      { id: 'atlas', token: atlas, role: 'atlas', projects: ['alpha', 'beta'] },
    ] }), { mode: 0o600 });
    const register = (id: string, allowCrossProjectAccess: boolean) => {
      const store = new Store(database);
      try {
        const manifest = JSON.stringify({ spec: { policies: { allowCrossProjectAccess } } });
        store.register({ id, name: id, manifest, state: 'draft' });
      } finally { store.close(); }
    };
    for (const id of ['alpha', 'beta', 'gamma']) register(id, true);
    register('closed', false);

    server = startGateway(config);
    const request = (path: string, token: string, options: RequestInit = {}) => {
      const headers = new Headers(options.headers);
      headers.set('Authorization', `Bearer ${token}`);
      return fetch(`http://127.0.0.1:${server!.port}${path}`, { ...options, headers });
    };
    const post = (path: string, token: string, body?: unknown) => request(path, token, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
    const tool = async (token: string, name: string, args: object) => {
      const response = await request('/mcp', token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      return (await response.json()).result;
    };

    const dependency = { dependsOn: 'beta', description: 'Publish the schema' };
    const created = await post('/v1/dependencies', alpha, dependency);
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect(id).toEqual(expect.any(String));
    const retried = await tool(alpha, 'pod_create_dependency', dependency);
    expect(retried.isError).toBe(false);
    expect(JSON.parse(retried.content[0].text)).toEqual({ id });

    const requestMessage = { subject: `Dependency ${id}`, body: dependency.description };
    const sent = await post('/v1/messages', alpha, { to: 'beta', ...requestMessage });
    expect(sent.status).toBe(201);
    const sentMessage = await sent.json();
    await server.stop(true);
    server = startGateway(config);

    const inbox = await request('/v1/agents/beta/inbox', beta);
    expect(await inbox.json()).toEqual([expect.objectContaining({ id: sentMessage.id, from: 'alpha', to: 'beta', state: 'pending', ...requestMessage })]);
    expect((await post(`/v1/messages/${sentMessage.id}/ack`, beta)).status).toBe(200);
    const replyMessage = { subject: requestMessage.subject, body: 'Schema published' };
    const replied = await post('/v1/messages', beta, { to: 'alpha', ...replyMessage });
    expect(replied.status).toBe(201);
    const reply = await replied.json();

    const resolve = `/v1/dependencies/${id}/resolve`;
    expect((await post(resolve, gamma)).status).toBe(404);
    expect((await post(resolve, alpha)).status).toBe(404);
    expect((await post(resolve, atlas)).status).toBe(403);
    expect((await post('/v1/dependencies', atlas, dependency)).status).toBe(403);
    expect((await post('/v1/dependencies', gamma, { projectId: 'alpha', ...dependency })).status).toBe(400);
    expect((await post('/v1/dependencies', alpha, { ...dependency, dependsOn: 'closed' })).status).toBe(403);
    expect((await post('/v1/dependencies', closed, dependency)).status).toBe(403);
    register('alpha', false);
    expect((await post(resolve, beta)).status).toBe(404);
    register('alpha', true);

    const resolved = await tool(beta, 'pod_resolve_dependency', { id });
    expect(resolved.isError).toBe(false);
    expect(JSON.parse(resolved.content[0].text)).toEqual({ resolved: id });
    const alphaInbox = await request('/v1/agents/alpha/inbox', alpha);
    expect(await alphaInbox.json()).toEqual([expect.objectContaining({ id: reply.id, from: 'beta', to: 'alpha', state: 'pending', ...replyMessage })]);

    const persisted = new Store(database);
    try {
      expect(persisted.dependencies()).toEqual([{ id, projectId: 'alpha', state: 'resolved', ...dependency }]);
      expect(persisted.messages('alpha')).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: sentMessage.id, state: 'acknowledged' }),
        expect.objectContaining({ id: reply.id, state: 'pending', ...replyMessage }),
      ]));
    } finally { persisted.close(); }
  } finally {
    await server?.stop(true);
    if (previous === undefined) delete process.env.POD_DB; else process.env.POD_DB = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway refuses unsafe and ambiguous principal configuration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pod-config-'));
  const path = join(dir, 'config.json');
  try {
    writeFileSync(path, JSON.stringify({ principals: [{ id: 'alpha', role: 'project', projects: ['beta'], token: 'a'.repeat(32) }] }), { mode: 0o600 });
    expect(() => startGateway(path)).toThrow();
    chmodSync(path, 0o644);
    expect(() => startGateway(path)).toThrow('owner-only');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
