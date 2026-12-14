#!/usr/bin/env bun
import { version } from "../package.json";
import { githubRepository, githubSource, readManifest, specFor } from "./core";
import { defaultDatabasePath, Store } from "./store";
import { OrcaAdapter } from "./orca";
import { startGateway } from "./gateway";
import { pollRepository, tick } from "./scheduler";
import { deployProject, dispatchIssues, listWorkers, projectExecutionStatus, syncWorkers } from "./orchestrator";
import { atlasStatus, deployAtlas, runAtlasMcp } from "./atlas";
import { down, runService, serviceSettings, serviceStatus, up } from "./service";
import { adoptFromTerminal, runBotMcp } from "./adoption";
import { removeFromTerminal } from "./removal";

const help = `Usage: pod [--help] [--version] [--json] <command>

Commands:
  up                               Install and start Pod on macOS
  down                             Stop the background service
  atlas deploy [--dry-run]         Post the Atlas card from an Orca bot chat
  adopt <bot> --project <id> [--lane <name>] [--run <id>] [--yes]  Adopt a local Orca bot from a plain terminal
  project plan <manifest>          Validate and preview a project manifest
  project register <manifest>      Register a draft project (no deployment)
  project deploy <id> [--dry-run]  Post bot cards for a project in Orca
  project dispatch <id>            Dispatch workers for stored GitHub issues
  project status <id>              Show a project
  project pause|resume|archive <id> Change lifecycle state
  project remove <id> [--yes]      Permanently remove a project from a plain terminal
  projects list                    List projects
  status                           Show service health and portfolio status
  gateway serve <config> [port]    Serve scoped loopback HTTP (default port 8787)
  doctor                           Check Orca status
  orca projects                    List Orca projects without registering them
  events list [project]            List persisted events
  beat poll <project> <owner/repo> Poll configured GitHub issues once
  beat tick                        Poll due configured sources for active projects
  workers list [project]           List stored worker runs and completion evidence
  workers sync [project]           Collect worker results from Orca
  workers release <worker-id>      Release an uncertain startup after checking Orca
  messages send <from> <to> <subject> <body>
  messages list [project]          List durable messages
  messages deliver <id> <recipient> Record a delivery attempt (maximum 3)
  messages ack <id> <recipient>    Acknowledge a pending or delivered message
  messages resolve|expire|fail <id> <recipient>
  dependencies create <project> <depends-on> <description>
  dependencies list
  dependencies resolve <id>
  audit list`;

function output(value: unknown) { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }
export async function runCli(args = process.argv.slice(2)) {
  const words = args.filter(arg => arg !== "--json");
  function requireCount(n: number) { if (words.length !== n) throw new Error("Wrong number of arguments; use --help for usage"); }
  function arg(index: number): string { const value = words[index]; if (!value) throw new Error("Missing argument; use --help for usage"); return value; }
  try {
    if (!words.length || (words.length === 1 && ["--help", "-h"].includes(arg(0)))) process.stdout.write(`${help}\n`);
    else if (words.length === 1 && ["--version", "-v"].includes(arg(0))) process.stdout.write(`${version}\n`);
    else if (words[0] === "gateway" && words[1] === "serve") {
      if (words.length < 3 || words.length > 4) throw new Error("Usage: pod gateway serve <config> [port]");
      const port = words[3] === undefined ? 8787 : Number(words[3]);
      const server = startGateway(arg(2), port);
      output({ listening: `http://127.0.0.1:${server.port}` });
    }
    else if (words.length === 2 && words[0] === "orca" && words[1] === "projects") { output(await new OrcaAdapter().listProjects()); }
    else if (words.length === 1 && words[0] === "doctor") { const adapter = new OrcaAdapter(); output({ ...await adapter.health(), adapter: (await adapter.discoverCapabilities()).adapter }); }
    else if (words[0] === "adopt") { output(await adoptFromTerminal(words.slice(1))); }
    else {
      const command = `${words[0]} ${words[1] ?? ""}`;
      if (command === "atlas mcp") {
        requireCount(3);
        await runAtlasMcp(arg(2));
      } else if (command === "bot mcp") {
        requireCount(4);
        await runBotMcp(arg(2), arg(3));
      } else if (command === "up ") {
        requireCount(1); output(await up(defaultDatabasePath(), new OrcaAdapter()));
      } else if (command === "down ") {
        requireCount(1); output(await down(serviceSettings(defaultDatabasePath())));
      } else if (command === "service run") {
        requireCount(5);
        const store = new Store(arg(2));
        try { await runService(store, arg(3), Number(arg(4))); }
        finally { store.close(); }
      } else if (command === "project remove") {
        output(await removeFromTerminal(words.slice(2)));
      } else if (command === "project plan") {
        requireCount(3); const project = readManifest(arg(2));
        const cardAction = specFor(project).orchestrators === undefined ? "post an Orca bot card" : "post Orca bot cards";
        output({ projectId: project.id, name: project.name, valid: true, actions: ["register draft", cardAction] });
      } else {
        const store = new Store();
        try {
          switch (command) {
            case "atlas deploy": {
              const dryRun = words[2] === "--dry-run";
              requireCount(dryRun ? 3 : 2);
              output(await deployAtlas(store, new OrcaAdapter(), dryRun)); break;
            }
            case "project register": { requireCount(3); const project = readManifest(arg(2)); store.register(project); output(store.project(project.id)); break; }
            case "project deploy": {
              const dryRun = words[3] === "--dry-run";
              requireCount(dryRun ? 4 : 3);
              output(await deployProject(store, new OrcaAdapter(), arg(2), { dryRun, offerFromBot: store.activeAtlas()?.bot.id })); break;
            }
            case "project dispatch": requireCount(3); output(await dispatchIssues(store, new OrcaAdapter(), arg(2))); break;
            case "workers list": if (words.length > 3) throw new Error("Wrong number of arguments"); output(listWorkers(store, words[2])); break;
            case "workers sync": if (words.length > 3) throw new Error("Wrong number of arguments"); output(await syncWorkers(store, new OrcaAdapter(), words[2])); break;
            case "workers release": requireCount(3); output(store.releaseWorker(arg(2))); break;
            case "beat tick": requireCount(2); output(await tick(store, { token: process.env.GITHUB_TOKEN })); break;
            case "beat poll": {
              requireCount(4);
              const auditPosition = store.auditPosition();
              const project = store.project(arg(2));
              if (!project) throw new Error(`Unknown project: ${arg(2)}`);
              const repository = arg(3);
              if (!githubRepository(repository)) throw new Error("Repository must be owner/name");
              const source = githubSource(repository);
              const repos = specFor(project).integrations?.github?.repositories;
              if (!Array.isArray(repos) || !repos.some(repo => githubRepository(repo) && githubSource(repo) === source)) throw new Error("Repository is not configured for this project");
              if (project.state === "paused" || project.state === "archived") throw new Error("Paused or archived projects cannot be polled");
              output(await pollRepository(store, project.id, repository, { token: process.env.GITHUB_TOKEN, auditPosition })); break;
            }
            case "events list": if (words.length > 3) throw new Error("Wrong number of arguments"); output(store.events(words[2])); break;
            case "projects list": requireCount(2); output(store.projects()); break;
            case "project status": { requireCount(3); const project = store.project(arg(2)); if (!project) throw new Error(`Unknown project: ${arg(2)}`); output({ ...project, ...projectExecutionStatus(store, project, { showConflictOwner: true }), provisioning: store.provisioningRuns(project.id).map(run => ({ ...run, resources: JSON.parse(run.resources) })) }); break; }
            case "project pause": requireCount(3); store.setState(arg(2), "paused"); output(store.project(arg(2))); break;
            case "project resume": requireCount(3); store.setState(arg(2), "active"); output(store.project(arg(2))); break;
            case "project archive": requireCount(3); store.setState(arg(2), "archived"); output(store.project(arg(2))); break;
            case "status ": requireCount(1); output({ service: process.platform === "darwin" ? await serviceStatus(serviceSettings(store.path)) : { loaded: false, running: false, healthy: false }, atlas: await atlasStatus(store), projects: store.projects().map(project => ({ ...project, ...projectExecutionStatus(store, project, { showConflictOwner: true }) })), dependencies: store.dependencies() }); break;
            case "messages send": requireCount(6); output({ id: store.send(arg(2), arg(3), arg(4), arg(5)) }); break;
            case "messages list": if (words.length > 3) throw new Error("Wrong number of arguments"); output(store.messages(words[2])); break;
            case "messages deliver": requireCount(4); output(store.deliver(arg(2), arg(3))); break;
            case "messages resolve": requireCount(4); store.finishMessage(arg(2), arg(3), "resolved"); output({ resolved: arg(2) }); break;
            case "messages fail": requireCount(4); store.finishMessage(arg(2), arg(3), "failed"); output({ failed: arg(2) }); break;
            case "messages expire": requireCount(4); store.finishMessage(arg(2), arg(3), "expired"); output({ expired: arg(2) }); break;
            case "messages ack": requireCount(4); store.ack(arg(2), arg(3)); output({ acknowledged: arg(2) }); break;
            case "dependencies create": { requireCount(5); const { created } = store.dependency(arg(2), arg(3), arg(4)); output({ created }); break; }
            case "audit list": requireCount(2); output(store.auditLog()); break;
            case "dependencies list": requireCount(2); output(store.dependencies()); break;
            case "dependencies resolve": requireCount(3); store.resolveDependency(arg(2)); output({ resolved: arg(2) }); break;
            default: throw new Error(`Unknown arguments: ${words.join(" ")}\n\n${help}`);
          }
        } finally { store.close(); }
      }
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await runCli();
