import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

export function assertCheckout(checkout: Checkout) {
  try {
    const current = resolveCheckout(checkout.path);
    if (current.path === checkout.path && current.identity === checkout.identity) return;
  } catch { /* The checkout also differs when it no longer exists. */ }
  throw new Error("Deployment checkout changed after the offer");
}

export function validateGitCheckout(checkout: Checkout, repository: string) {
  assertCheckout(checkout);
  let root: string, origin: string;
  try { root = gitAt(checkout.path, "rev-parse", "--show-toplevel"); origin = gitAt(checkout.path, "config", "--local", "--get", "remote.origin.url"); }
  catch { throw new Error(`Expected a Git checkout with a canonical GitHub origin for ${repository}`); }
  const remote = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)$|^(?:ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+)$/i.exec(origin);
  if (root !== checkout.path || (remote?.[1] ?? remote?.[2])?.replace(/\.git$/i, "").toLowerCase() !== repository.toLowerCase()) {
    throw new Error(`Expected a Git checkout with a canonical GitHub origin for ${repository}`);
  }
  codexCheckoutRoots(checkout.path);
  assertCheckout(checkout);
}

export const cloneRepository = async (repository: string, path: string) => {
  await execFileAsync("gh", ["repo", "clone", repository, path], { timeout: 90_000 });
};

export async function findOrCloneCheckout(repository: string, directory: string, registered?: string, clone = cloneRepository) {
  if (registered) return registered;
  try {
    const cwd = resolveCheckout();
    validateGitCheckout(cwd, repository);
    return cwd.path;
  } catch { /* The service's working directory may belong to a different repository. */ }
  const path = resolve(directory, "checkouts", repository);
  if (existsSync(path)) return path;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(`${path}.`);
  try {
    await clone(repository, temporary);
    validateGitCheckout(resolveCheckout(temporary), repository);
    try { renameSync(temporary, path); }
    catch (error) {
      if (!existsSync(path)) throw error;
      validateGitCheckout(resolveCheckout(path), repository);
    }
    return path;
  } finally { rmSync(temporary, { force: true, recursive: true }); }
}
