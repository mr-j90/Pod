import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { OrcaAdapter } from './orca';
import { requireCapabilities } from './orchestrator';
import { Store, offerWaitMs } from './store';

const atlas = {
  name: 'Atlas',
  purpose: 'Coordinate the Pod project portfolio.',
  does: 'When the owner says add owner/repo, call pod_add_project with that repository. Ask them to accept the project bot card here. Pod activates it in the background. Use the Pod tools to brief the owner on the portfolio.',
  reports: 'Report portfolio status to the owner.',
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

export function ensureAtlasToken(database: string) {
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
  if (!url.port || url.port === '0') throw new Error('POD_ATLAS_MCP_URL must use a non-default listening port');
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

export function atlasMcpUrl(recorded?: string) {
  return loopbackMcpUrl(recorded ?? process.env.POD_ATLAS_MCP_URL ?? 'http://127.0.0.1:8787/mcp');
}

const atlasNext = 'Open Atlas in Orca and tell it “add owner/repo”.';

export async function requestAtlas(store: Store, orca: Pick<OrcaAdapter, 'localBots' | 'assertBotNameAvailable' | 'findAcceptedBot' | 'requestBotOffer'>) {
  const current = store.atlasStatus();
  if (current?.state === 'active') return atlasNext;
  const now = Date.now();
  if (current?.chat && (current.handoffAt ?? -Infinity) > now - offerWaitMs) return atlasCardNext(current.chat);
  const roster = await orca.localBots();
  if (await orca.findAcceptedBot(current?.bot, roster)) return `Pod is connecting Atlas. ${atlasNext}`;
  orca.assertBotNameAvailable(atlas.name, roster);
  if ((current?.bot?.offer?.offeredAt ?? -Infinity) > now - offerWaitMs) {
    return current?.chat ? atlasCardNext(current.chat) : 'Accept the Atlas card in the Orca chat where it was posted.';
  }

  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const command = `POD_DB=${quote(resolve(store.path))} ${quote(process.execPath)} ${quote(resolve(import.meta.dir, 'cli.ts'))} atlas deploy`;
  const recipient = (roster.find(bot => bot.name === 'pod-pod') ?? roster[0])?.name;
  if (!recipient) return `Create a Codex bot named Pod Setup in Orca and ask it to run ${command}. Accept the Atlas card in that chat.`;
  if (!store.claimAtlasHandoff(atlasMcpUrl(current?.mcpUrl), recipient, now)) return atlasCardNext(store.atlasStatus()?.chat ?? recipient);
  try { await orca.requestBotOffer(recipient, command); }
  catch {
    return `Open the ${recipient} chat in Orca and ask it to run ${command}. Accept the Atlas card there.`;
  }
  return atlasCardNext(recipient);
}

function atlasCardNext(chat: string) {
  return `In the ${chat} chat, accept the Atlas card when it appears. If the bot asks, tell it to post the card. Then tell Atlas “add owner/repo”.`;
}

export async function deployAtlas(store: Store, orca: Pick<OrcaAdapter, 'discoverCapabilities' | 'ensurePersistentBot'>, dryRun: boolean) {
  const mcpUrl = atlasMcpUrl(store.atlasStatus()?.mcpUrl);
  if (dryRun) return { name: atlas.name, mcpUrl, actions: ['post the Atlas card', 'wait for owner acceptance', 'connect the Pod MCP tool'], dryRun: true };
  if (store.path === ':memory:') throw new Error('Atlas requires a persistent Pod database');
  const deployment = store.beginAtlasDeployment(mcpUrl);
  if (deployment.state === 'active') return atlasStatus(store);
  let bot = deployment.bot ?? undefined;
  try {
    await requireCapabilities(orca, 'ensureBot');
    bot = await orca.ensurePersistentBot({ ...atlas, replaceMissingAccepted: true }, bot,
      progress => { bot = progress; store.saveAtlasDeployment(bot); });
    return store.saveAtlasDeployment(bot, 'awaiting_owner_acceptance');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store.saveAtlasDeployment(bot, 'degraded', message);
    if (/Run this from (a bot's|your) chat/.test(message)) throw new Error('Run pod up to request the Atlas card in an existing Orca bot chat');
    throw error;
  }
}

export async function reconcileAtlas(store: Store, orca: Pick<OrcaAdapter, 'findAcceptedBot' | 'ensureBotTool'>, refreshTool = false) {
  const current = store.atlasStatus();
  if (!current) return;
  const command = [process.execPath, resolve(import.meta.dir, 'cli.ts'), 'atlas', 'mcp', resolve(store.path)];
  if (current.state === 'active') {
    if (refreshTool && current.bot?.state === 'active') {
      ensureAtlasToken(store.path);
      await orca.ensureBotTool(current.bot.id, 'pod', command);
    }
    return;
  }
  const bot = await orca.findAcceptedBot(current.bot);
  if (!bot || !current.bot?.offer) return;
  const offer = current.bot.offer;
  const pending = { ...bot, offer, state: 'accepted' as const };
  const claimed = store.db.transaction(() => {
    const deployment = store.beginAtlasDeployment(current.mcpUrl, offer.purpose);
    if (deployment.state === 'active') return false;
    if (store.botBindings(bot.id, offer.purpose).lanes.length) {
      store.saveAtlasDeployment(undefined, 'degraded', `Orphaned Atlas card bot ${bot.id}: already bound to a project lane`);
      return false;
    }
    store.saveAtlasDeployment(pending);
    return true;
  }).immediate();
  if (!claimed) return;
  try {
    ensureAtlasToken(store.path);
    await orca.ensureBotTool(bot.id, 'pod', command);
    store.saveAtlasDeployment(bot, 'active');
  } catch (error) {
    store.saveAtlasDeployment(pending, 'degraded', error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export async function runAtlasMcp(database: string) {
  const store = new Store(database);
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
