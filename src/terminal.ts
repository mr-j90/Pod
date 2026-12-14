import { createInterface } from "node:readline";
import { offerWaitMs } from "./store";

const agentMarkers = ["ORCA_AGENT_SESSION_ID", "ORCA_AGENT_SESSION_SPAWN_TOKEN", "ORCA_STRUCTURED_SESSION",
  "ORCA_CHAT_SCRATCH_DIR", "ORCA_TERMINAL_HANDLE"];

export function assertPlainTerminal(command: string) {
  if (agentMarkers.some(name => process.env[name])) {
    throw new Error(`Run ${command} from a plain terminal outside an Orca agent session`);
  }
}

export function requireConfirmationTTY(action: string, yes?: boolean) {
  if (!yes && (!process.stdin.isTTY || !process.stderr.isTTY)) {
    throw new Error(`${action} requires an interactive TTY. Use --yes to confirm from a plain terminal without a prompt.`);
  }
}

export async function confirmInTerminal(question: string) {
  const input = createInterface({ input: process.stdin });
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    input.close();
  }, offerWaitMs);
  try {
    process.stderr.write(`${question} [y/N] `);
    for await (const answer of input) return /^y(?:es)?$/i.test(answer.trim()) ? "accepted" : "declined";
    return expired ? "expired" : "declined";
  } finally { clearTimeout(timer); input.close(); }
}
