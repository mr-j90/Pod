import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";

export function prepareCheckout(path: string, repository: string) {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", path]);
  execFileSync("git", ["-C", path, "remote", "add", "origin", `https://github.com/${repository}.git`]);
  return realpathSync(path);
}
