import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { runCli } from "../../src/cli";
import { testSigner } from "./approval-signer";

const args = process.argv.slice(2);
const db = process.env.POD_DB;
if (!db || !isAbsolute(db) || basename(db) !== "pod.sqlite") throw new Error("The test signer requires an explicit temporary test database");
const directory = realpathSync(dirname(db));
const resolvedDb = join(directory, "pod.sqlite");
const existing = lstatSync(resolvedDb, { throwIfNoEntry: false });
if (dirname(directory) !== realpathSync(tmpdir()) || !/^pod-[a-z-]+-[a-zA-Z0-9]{6}$/.test(basename(directory)) || (existing && (!existing.isFile() || existing.nlink !== 1))) {
  throw new Error("The test signer requires an explicit temporary test database");
}
if (process.env.ORCA_CLI_COMMAND !== resolve(import.meta.dir, "provisioning/orca.ts")) throw new Error("The test signer requires the fake Orca executable");
const words = args.filter(arg => arg !== "--json");
if (words[0] === "atlas" && words[1] === "mcp" && (!words[2] || resolve(words[2]) !== resolve(db))) throw new Error("Atlas must use the explicit test database");
process.env.POD_TEST_ORCA_STATE = join(directory, "orca.json");
await runCli(args, testSigner());
