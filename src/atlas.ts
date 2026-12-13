import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { ApprovalSigner } from './approvals';
import type { OrcaAdapter } from './orca';
import { requireCapabilities } from './orchestrator';
import { Store } from './store';

const atlas = {
  name: 'Atlas',
  purpose: 'Coordinate the Pod project portfolio.',
  does: 'Use the Pod tools to brief the owner and propose new projects. Show the owner the plan and approval ID. After CLI approval, use pod_deploy_project from your Home Chat. Ask the owner to accept the card, then repeat the deploy.',
  reports: 'Report portfolio status and approval requests to the owner.',
};

export function readAtlasToken(database: string) {
  let fd: number;
  try { fd = openSync(`${database}.atlas-token`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== 43 || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) throw new Error('Atlas token must be an owner-only file owned by the current user');
    const token = readFileSync(fd, 'utf8');
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid Atlas token');
    return token;
  } finally { closeSync(fd); }
}

function ensureAtlasToken(database: string) {
  if (readAtlasToken(database)) return;
  const tokenFile = `${database}.atlas-token`;
  const temporary = `${tokenFile}.${crypto.randomUUID()}`;
  writeFileSync(temporary, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
  try { linkSync(temporary, tokenFile); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !readAtlasToken(database)) throw error; }
  finally { rmSync(temporary, { force: true }); }
}

function loopbackMcpUrl(mcpUrl: string) {
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/mcp$/.test(mcpUrl)) throw new Error('POD_ATLAS_MCP_URL must be a loopback Pod MCP endpoint');
  const url = new URL(mcpUrl);
  if (url.port === '0') throw new Error('POD_ATLAS_MCP_URL must use a listening port');
  return mcpUrl;
}

export async function atlasStatus(store: Store) {
  const recorded = store.atlasStatus();
  if (recorded?.state !== 'active') return recorded;
  const degraded = (error: string) => ({ ...recorded, state: 'degraded' as const, error });
  try {
    const active = store.activeAtlas();
    if (!active) return degraded('Atlas deployment could not be verified');
    const token = readAtlasToken(store.path);
    if (!token) return degraded('Atlas gateway token is missing');
    const url = new URL('/v1/atlas/health', loopbackMcpUrl(active.mcpUrl));
    const response = await fetch(url, { proxy: false, redirect: 'error', signal: AbortSignal.timeout(1000), headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) return degraded(`Atlas gateway health check failed (HTTP ${response.status})`);
    return (await response.json())?.ok === true ? active : degraded('Atlas gateway returned an invalid health response');
  } catch { return degraded('Atlas gateway is unreachable or its configuration could not be verified'); }
}

export async function deployAtlas(store: Store, orca: Pick<OrcaAdapter, 'discoverCapabilities' | 'ensurePersistentBot' | 'ensureBotTool'>, dryRun: boolean) {
  const mcpUrl = loopbackMcpUrl(process.env.POD_ATLAS_MCP_URL ?? store.atlasStatus()?.mcpUrl ?? 'http://127.0.0.1:8787/mcp');
  if (dryRun) return { name: atlas.name, mcpUrl, actions: ['request deployment approval', 'reconcile persistent bot and owner acceptance', 'configure Pod MCP tool'], dryRun: true };
  if (store.path === ':memory:') throw new Error('Atlas requires a persistent Pod database');
  const deployment = store.beginAtlasDeployment(mcpUrl);
  if (deployment.state === 'active') {
    ensureAtlasToken(store.path);
    return atlasStatus(store);
  }
  if (deployment.state !== 'provisioning') return deployment;
  let bot = deployment.bot ?? undefined;
  try {
    await requireCapabilities(orca, 'ensureBot');
    bot = await orca.ensurePersistentBot(atlas, bot, progress => { bot = progress; store.saveAtlasDeployment(bot); });
    if (bot.state === 'active') {
      const accepted = bot;
      store.saveAtlasDeployment(accepted);
      ensureAtlasToken(store.path);
      await orca.ensureBotTool(accepted.id, 'pod', [process.execPath, resolve(import.meta.dir, 'cli.ts'), 'atlas', 'mcp', resolve(store.path)], () => store.saveAtlasDeployment(accepted));
    }
    const saved = store.saveAtlasDeployment(bot, bot.state);
    return saved.state === 'active' ? atlasStatus(store) : saved;
  } catch (error) {
    store.saveAtlasDeployment(bot, 'degraded', error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export async function runAtlasMcp(database: string, approvalSigner?: ApprovalSigner) {
  const store = new Store(database, approvalSigner);
  let atlas: ReturnType<Store['activeAtlas']>;
  try { atlas = store.activeAtlas(); }
  finally { store.close(); }
  if (!atlas) throw new Error('Deploy Atlas before starting its Pod MCP tool');
  const mcpUrl = loopbackMcpUrl(atlas.mcpUrl);
  if (!readAtlasToken(database)) throw new Error('Atlas token is missing');
  const transport = new StdioServerTransport();
  transport.onmessage = async message => {
    try {
      const token = readAtlasToken(database);
      if (!token) throw new Error('Atlas token is missing');
      const response = await fetch(mcpUrl, {
        method: 'POST', redirect: 'error', proxy: false, headers: { Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(message),
      });
      if (!response.ok) throw new Error(`Pod gateway returned HTTP ${response.status}`);
      if (response.status !== 202) await transport.send(await response.json() as JSONRPCMessage);
    } catch (error) {
      if ('id' in message) await transport.send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : 'Pod gateway request failed' } });
    }
  };
  await transport.start();
}
