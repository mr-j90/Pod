#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { Database } from "bun:sqlite";

type Offer = { name: string; purpose: string; does: string; chatId?: string; model?: string };
type Bot = { id: string; name: string; specialty: string; model?: string };

export type OrcaFixture = {
  repos: { id: string; path: string }[];
  terminals: { handle: string; tabId: string; title: string; worktree: string }[];
  runs: { id: string; objective: string; coordinator_handle: string }[];
  offers: Offer[];
  bots: Bot[];
  tools?: { botId: string; name: string; source: string }[];
  terminalListsWithoutLayouts?: number;
  proofAtToolAdd?: string | null;
};

const args = process.argv.slice(2);
if (process.env.POD_TEST_NO_ORCA) throw new Error("Unexpected fake Orca command");
const flag = (name: string) => args[args.indexOf(name) + 1];
const file = process.env.POD_TEST_ORCA_STATE!;
const original = readFileSync(file, "utf8");
const state: OrcaFixture = JSON.parse(original);
const reply = (result: object) => console.log(JSON.stringify({ ok: true, result }));
const reject = (code: string, message: string) => {
  console.log(JSON.stringify({ ok: false, error: { code, message } }));
  process.exitCode = 1;
};
if (flag("--environment") !== "local" || !args.includes("--json")) throw new Error("Expected a local JSON Orca command");
switch (args[0] === "status" ? "status" : args.slice(0, 2).join(" ")) {
  case "status": {
    const capabilities = ["orchestration.contract.v1", "project-host-setup.v1", "bots.create.v1", "worktree.create-idempotency.v1"];
    if (!process.env.POD_TEST_UNSUPPORTED) capabilities.push("bots.create-offer-agent.v1", "bots.create-offer-launch.v1");
    reply({ app: { running: true }, runtime: { state: "ready", reachable: true, capabilities } });
    break;
  }
  case "repo list": reply({ repos: state.repos }); break;
  case "repo add": {
    const path = flag("--path"), repo = { id: `repo-${basename(path)}`, path };
    state.repos.push(repo);
    reply({ repo });
    break;
  }
  case "terminal list": {
    if (!args.includes("--include-visual-layouts")) throw new Error("Expected terminal layout data to be requested");
    const terminals = state.terminals.filter(terminal => terminal.worktree === flag("--worktree"));
    const listing = { terminals, topologyRevisions: {}, totalCount: terminals.length, truncated: false };
    if (state.terminalListsWithoutLayouts) {
      state.terminalListsWithoutLayouts--;
      reply(listing);
      break;
    }
    const visualLayouts = terminals.map(terminal => ({ root: { tabs: [{ tabId: terminal.tabId, title: terminal.title }] } }));
    reply(terminals.length ? { ...listing, visualLayouts } : listing);
    break;
  }
  case "terminal create": {
    const n = state.terminals.length + 1;
    const terminal = { handle: `terminal-${n}`, tabId: `tab-${n}`, title: flag("--title"), worktree: flag("--worktree") };
    state.terminals.push(terminal);
    reply({ terminal });
    break;
  }
  case "orchestration run-list": reply({ runs: state.runs }); break;
  case "orchestration run-create": {
    if (process.env.ORCA_AGENT_SESSION_ID || !process.env.POD_TEST_OWNER_SERVICE) {
      reject("consumer_fenced", "This session cannot create a Run for another caller.");
      break;
    }
    const run = { id: `run-${state.runs.length + 1}`, objective: flag("--objective"), coordinator_handle: flag("--from") };
    state.runs.push(run);
    if (process.env.POD_TEST_LOST_RUN_RECEIPT) process.exitCode = 1;
    else reply({ run });
    break;
  }
  case "bot list":
    if (process.env.POD_TEST_ROSTER_UNAVAILABLE) reject("unavailable", "Bot roster is unavailable");
    else reply({ bots: state.bots, unreachable: [] });
    break;
  case "bot chats": {
    const bot = state.bots.find(bot => bot.id === flag("--bot"));
    if (!bot) throw new Error("Expected the persistent Atlas bot ID");
    reply({ bot: bot.name, chats: [{ id: "another-home", home: true, homeOf: "another-owner" },
      { id: `home-${bot.id}`, home: true, homeOf: "owner" }, { id: "another-chat", home: false }] });
    break;
  }
  case "bot tools": {
    const botId = flag("--bot");
    if (!state.bots.some(bot => bot.id === botId)) throw new Error(`Unexpected bot ${botId}`);
    state.tools ??= [];
    if (args[2] === "add") {
      if (process.env.POD_TEST_ACCEPT_AT_TOOL_ADD) {
        const offer = state.offers.find(offer => offer.name === process.env.POD_TEST_ACCEPT_AT_TOOL_ADD)!;
        const db = new Database(process.env.POD_DB!, { readonly: true });
        try {
          state.proofAtToolAdd = db.query<{ proof: string | null }, []>(`SELECT json_extract(resources, '$.lanes.api.bot.offer.purpose') AS proof
            FROM provisioning_runs WHERE project_id='alpha' ORDER BY rowid DESC LIMIT 1`).get()!.proof;
        } finally { db.close(); }
        state.bots.push({ id: "late-card-bot", name: offer.name, specialty: offer.purpose });
      }
      const tool = { botId, name: flag("--name"), source: args[3]! };
      if (state.tools.some(entry => entry.botId === botId && entry.name === tool.name)) throw new Error("Duplicate MCP tool");
      state.tools.push(tool);
      reply({ tool: { name: tool.name, detail: tool.source } });
    } else reply({ own: state.tools.filter(tool => tool.botId === botId).map(({ name, source }) => ({ name, detail: source })) });
    break;
  }
  case "bot create": {
    if (!args.includes("--offer") || flag("--agent") !== "codex") throw new Error("Expected a Codex bot offer");
    const chatId = process.env.ORCA_AGENT_SESSION_ID;
    if (!chatId) {
      reject("invalid_argument", "Run this from a bot's chat.");
      break;
    }
    if (process.env.POD_TEST_RECEIPTLESS_EXIT) { process.exitCode = Number(process.env.POD_TEST_RECEIPTLESS_EXIT); break; }
    const name = flag("--name"), purpose = flag("--purpose");
    state.offers.push({ name, purpose, does: flag("--does"), chatId, model: args.includes("--model") ? flag("--model") : undefined });
    if (process.env.POD_TEST_LOST_RECEIPT) process.exitCode = 1;
    else reply({ offered: true, message: `Your owner now sees a card proposing ${name}.` });
    break;
  }
  default: throw new Error(`Unexpected Orca command: ${args.join(" ")}`);
}
const updated = JSON.stringify(state);
if (updated !== original) writeFileSync(file, updated);
