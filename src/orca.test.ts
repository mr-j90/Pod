import { describe, expect, test } from 'bun:test';
import { OrcaAdapter, OrcaAdapterError } from './orca';

const status = JSON.stringify({ ok: true, result: { app: { running: true }, runtime: { state: 'ready', reachable: true, appVersion: '1.4.308', capabilities: ['bots.create.v1'] } } });

describe('Orca adapter', () => {
  test('keeps proof from a receiptless offer so the service can identify its accepted bot', async () => {
    const calls: string[] = [];
    const input = { name: 'Atlas', purpose: 'Portfolio', does: 'Coordinate', reports: 'Report' };
    let previous: Parameters<OrcaAdapter['ensurePersistentBot']>[1];
    let purpose: string | undefined;
    const adapter = new OrcaAdapter(async () => status, undefined, undefined, async args => {
      const command = args.slice(0, 2).join(' ');
      calls.push(command);
      if (command === 'bot create') {
        purpose = args[args.indexOf('--purpose') + 1];
        throw Object.assign(new Error('offer exited'), { code: 1, stdout: '' });
      }
      const bots = purpose ? [{ id: 'atlas-id', name: input.name, specialty: purpose }] : [];
      return JSON.stringify({ ok: true, result: { bots } });
    });
    await expect(adapter.ensurePersistentBot(input, undefined, bot => { previous = bot; })).rejects.toThrow('failed without a receipt');
    expect(previous).toMatchObject({ name: 'Atlas', state: 'requesting', offer: { purpose, rosterIds: [] } });
    expect(await adapter.findAcceptedBot(previous)).toEqual({ id: 'atlas-id', name: 'Atlas', state: 'active' });
    expect(calls).toEqual(['bot list', 'bot create', 'bot list']);
  });
  test('a bot offer whose command could not start can be retried without a receipt', async () => {
    const calls: string[] = [];
    const adapter = new OrcaAdapter(async () => status, undefined, undefined, async args => {
      const command = args.slice(0, 2).join(' ');
      calls.push(command);
      if (command === 'bot list') return JSON.stringify({ ok: true, result: { bots: [] } });
      if (calls.length === 2) throw Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
      return JSON.stringify({ ok: true, result: { offered: true, message: 'card posted' } });
    });
    const input = { name: 'Atlas', purpose: 'Portfolio', does: 'Coordinate', reports: 'Report' };
    let previous: Parameters<typeof adapter.ensurePersistentBot>[1];
    const deploy = () => adapter.ensurePersistentBot(input, previous, bot => { previous = bot; });
    await expect(deploy()).rejects.toThrow();
    await expect(deploy()).resolves.toMatchObject({ state: 'awaiting_owner_acceptance' });
    expect(calls).toEqual(['bot list', 'bot create', 'bot list', 'bot create']);
  });
  test('reports readiness and separates runtime capabilities from supported adapter operations', async () => {
    const adapter = new OrcaAdapter(async () => status);
    expect(await adapter.health()).toEqual({ appRunning: true, runtimeState: 'ready', reachable: true, appVersion: '1.4.308', runtimeCapabilities: ['bots.create.v1'] });
    const capabilities = await adapter.discoverCapabilities();
    expect(capabilities.runtimeCapabilities).toEqual(['bots.create.v1']);
    expect(capabilities.adapter.ensureBot).toBe(false);
    expect(() => adapter.invokeBot()).toThrow(OrcaAdapterError);
  });

  test('reports unavailable and malformed responses explicitly', async () => {
    await expect(new OrcaAdapter(async () => { throw new Error('missing'); }).health()).rejects.toMatchObject({ code: 'unavailable' });
    await expect(new OrcaAdapter(async () => '{}').health()).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(new OrcaAdapter(async () => 'bad json').health()).rejects.toMatchObject({ code: 'invalid_response' });
  });

  test('native orchestration requires explicit configuration and emits bounded argument vectors', async () => {
    await expect(new OrcaAdapter(async () => status).createNativeTask({ title: 'task', spec: 'spec' })).rejects.toMatchObject({ code: 'unsupported' });
    const calls: readonly string[][] = [];
    const captured: string[][] = calls as string[][];
    const adapter = new OrcaAdapter(async () => status, { runId: 'run_1', caller: 'orca_session_id:1', worktree: 'id:repo::/tmp/work', agent: 'codex', model: 'model', executor: async args => { captured.push([...args]); return JSON.stringify({ ok: true, result: { outcome: 'unknown' } }); } });
    const receipt = await adapter.createNativeTask({ title: 'task', spec: 'line one\nline two' });
    expect(receipt.result.outcome).toBe('unknown');
    await adapter.startNativeWorker({ taskId: 'task_1', retryRequest: 'req_1' });
    await adapter.readNativeWorker('dispatch_1');
    expect(calls[0]).toContain('--spec');
    expect(calls[1]).toContain('id:repo::/tmp/work');
    expect(calls[1]).toContain('--retry-request');
    expect(calls[2]).toContain('--limit');
    expect(calls.every(args => args.includes('local'))).toBe(true);
  });

  test('rejects malformed worktree selectors before invoking Orca', async () => {
    let invoked = false;
    for (const worktree of ['id:::', 'id:repo::relative', 'current']) {
      const adapter = new OrcaAdapter(async () => status, { runId: 'run_1', caller: 'caller', worktree, agent: 'codex', model: 'model', executor: async () => { invoked = true; return '{}'; } });
      await expect(adapter.startNativeWorker({ taskId: 'task_1' })).rejects.toThrow('worktree');
    }
    expect(invoked).toBe(false);
  });

  test('lists only validated durable Orca project identities', async () => {
    const adapter = new OrcaAdapter(async () => status, undefined, async () => JSON.stringify({ ok: true, result: { projects: [{ id: 'project-example', displayName: 'Example', sourceRepoIds: ['repo-example'] }] } }));
    expect(await adapter.listProjects()).toEqual([{ id: 'project-example', name: 'Example' }]);
    const malformed = new OrcaAdapter(async () => status, undefined, async () => JSON.stringify({ ok: true, result: { projects: [{ id: '', displayName: 'Example' }] } }));
    await expect(malformed.listProjects()).rejects.toMatchObject({ code: 'invalid_response' });
    const unavailable = new OrcaAdapter(async () => status, undefined, async () => { throw new Error('offline'); });
    await expect(unavailable.listProjects()).rejects.toMatchObject({ code: 'unavailable' });
  });
});
