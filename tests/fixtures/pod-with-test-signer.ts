import { runCli } from "../../src/cli";
import { testSigner } from "./approval-signer";

await runCli(process.argv.slice(2), testSigner());
