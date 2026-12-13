import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type Checkout = { path: string; identity: string };

function gitAt(path: string, ...args: string[]) {
  return execFileSync("git", ["-C", path, ...args], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function codexCheckoutRoots(path: string) {
  const repo = dirname(gitAt(path, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const roots = [...new Set([path, repo])];
  if (roots.some(root => lstatSync(resolve(root, ".codex"), { throwIfNoEntry: false }))) throw new Error("Pod workers require a checkout without project-level Codex configuration");
  return roots;
}

export function resolveCheckout(input = process.env.POD_ORCA_REPO_PATH ?? process.cwd()): Checkout {
  const path = realpathSync(resolve(input));
  const info = statSync(path, { bigint: true });
  if (!info.isDirectory()) throw new Error("Expected a checkout directory");
  return { path, identity: `${info.dev}:${info.ino}` };
}

export function assertApprovedCheckout(checkout: Checkout, requestedPath?: string) {
  try {
    const current = resolveCheckout(checkout.path);
    const requested = requestedPath ? resolveCheckout(requestedPath) : current;
    if (current.path === checkout.path && current.identity === checkout.identity && requested.path === checkout.path && requested.identity === checkout.identity) return;
  } catch { /* The approved checkout also differs when it no longer exists. */ }
  throw new Error("Deployment checkout differs from the approved checkout");
}

export function validateGitCheckout(checkout: Checkout, repository: string) {
  assertApprovedCheckout(checkout);
  let root: string, origin: string;
  try { root = gitAt(checkout.path, "rev-parse", "--show-toplevel"); origin = gitAt(checkout.path, "config", "--local", "--get", "remote.origin.url"); }
  catch { throw new Error(`Expected a Git checkout with a canonical GitHub origin for ${repository}`); }
  const remote = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)$|^(?:ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+)$/i.exec(origin);
  if (root !== checkout.path || (remote?.[1] ?? remote?.[2])?.replace(/\.git$/i, "").toLowerCase() !== repository.toLowerCase()) {
    throw new Error(`Expected a Git checkout with a canonical GitHub origin for ${repository}`);
  }
  codexCheckoutRoots(checkout.path);
  assertApprovedCheckout(checkout);
}
