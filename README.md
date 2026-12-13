# Pod

Pod is a local-first coordination layer for projects and agents. The draft [specification](SPEC.md) describes Atlas, project orchestrators, Beat, workers, and an Orca-backed execution runtime. The Bun CLI registers manifests, manages approvals, provisions local Orca projects, and dispatches scoped Codex workers for GitHub issues. SQLite stores project state, events, worker results, messages and dependencies.

The loopback gateway supports scoped project reads, message sends and acknowledgments. The CLI is intended for a trusted local operator. Polling, dispatch, and result collection run as explicit CLI commands.

## Getting started

Install [Bun](https://bun.sh), then run:

```sh
bun install
bun run src/cli.ts --help
bun run src/cli.ts project plan projects/examples/example.yaml
bun run src/cli.ts project register projects/examples/example.yaml
bun run src/cli.ts projects list
bun run src/cli.ts project status example-project
bun run src/cli.ts status
```

The example has a placeholder repository and credential reference. Registration stores a manifest as a draft. Registering a changed manifest brings the project back to draft and requires an approval for that manifest.

Commands return JSON, and `--json` is accepted. Errors go to standard error and return a nonzero exit code. Use `--help` for the command list. The package also declares `pod` as an executable when installed with Bun.

## Managing your projects

After installing dependencies, run `bun link` from the Pod repository root. Bun links `pod` into its global bin directory, which must be on your `PATH`. If you skip linking, run `bun run src/cli.ts` in place of `pod` from the Pod checkout.

Start the Orca app and check its local runtime.

```sh
pod doctor
```

### Set up macOS approval signing

Pod requires a Mac with a Secure Enclave to resolve approvals. From your macOS login session, build the helper with Swift and enroll a key once. Install the helper and enrollment under administrator ownership so a process running as your normal account cannot replace the trusted public key.

```sh
build_dir=$(mktemp -d)
swiftc scripts/pod-approval.swift -o "$build_dir/pod-approval"
"$build_dir/pod-approval" enroll > "$build_dir/approval-key.json"
sudo install -d -o root -g wheel -m 0755 '/Library/Application Support/Pod'
sudo install -o root -g wheel -m 0755 "$build_dir/pod-approval" '/Library/Application Support/Pod/pod-approval'
sudo install -o root -g wheel -m 0644 "$build_dir/approval-key.json" '/Library/Application Support/Pod/approval-key.json'
sudo -k
```

Keep the existing enrollment when updating the helper. A replacement key invalidates signatures made with the previous key. The enrollment holds a public key and a device-bound wrapped key reference. The Secure Enclave requires user presence for each signature. `pod approvals resolve` prompts for Touch ID or the login password whether you approve or reject. On a machine without the required macOS facilities, the decision fails and stays pending. [Apple Secure Enclave key protection](https://developer.apple.com/documentation/security/protecting-keys-with-the-secure-enclave)

Pod verifies signatures using the root-owned public key. A signature binds the approval ID, project or Atlas, action, manifest hash, decision, and any checkout path and directory identity or Atlas MCP URL. SQLite stores the decision and signature. The guarantee depends on a trusted Pod runtime and enrollment. A process that controls the macOS UI, knows your password, or has administrator access may obtain consent or replace that trust. A database writer can still delete records or restore old valid decisions. A same-user database writer can alter cached provisioning resources and lifecycle state, including marking a project active. Sandboxing agents away from the Pod database is the boundary for protecting those records.

Existing active projects continue to poll, dispatch, and report status. Redeploying the same manifest of an already-active project returns the recorded deployment as `unchanged` without requesting approval or calling Orca. A new deployment or a changed manifest requires a signed approval.

### Deploy Atlas

Start the Pod gateway from a local shell outside Orca so it can provision project coordinators. Use the same `POD_DB` for the gateway, the CLI, and the Orca bot chat. If you already run the gateway, use its config and listening port. For an Atlas-only gateway, create a private config with an empty principals array.

```sh
umask 077
mkdir -p ~/.pod
printf '%s\n' '{"principals":[]}' > ~/.pod/atlas-gateway.json
pod gateway serve ~/.pod/atlas-gateway.json 8787
```

In a separate shell, preview the deployment and request approval. Atlas uses `http://127.0.0.1:8787/mcp` by default. If your gateway uses a different port, set `POD_ATLAS_MCP_URL` to its loopback MCP URL before requesting approval.

```sh
pod atlas deploy --dry-run
pod atlas deploy
pod approvals resolve <approval-id> approved
```

Replace `<approval-id>` with the `approvalId` from `pod atlas deploy` and confirm the macOS prompt. Ask an existing local Orca bot to run `pod atlas deploy` in its chat. Accept the Atlas card there with its proposed name and purpose. Run `pod atlas deploy` again to record Atlas's identity and configure its Pod tool. `pod status` shows Atlas's state and bot identity. Both commands report Atlas as degraded if the gateway fails its authenticated health check. Repeating deployment reuses the existing bot and tool. An owner-only file beside the database holds Atlas's gateway token. Atlas discovers deployed Pod projects automatically.

### Add a project with Atlas

In Atlas's Home Chat, give Atlas a Project manifest and the absolute path to an existing local checkout of the manifest's GitHub repository. Ask Atlas to propose the project with that path and show you the plan and approval ID. Approve it from your shell and confirm the macOS prompt.

```sh
pod approvals resolve <approval-id> approved
```

Ask Atlas to deploy the project. Pod uses the checkout in the approved plan. Accept the project bot card in Atlas's Home Chat, then ask Atlas to repeat the deployment. The project becomes active and appears in Atlas's portfolio status. The latest `deploy` approval for the registered manifest governs deployment. Atlas can request approval through Pod, and the operator resolves it with the CLI.

### Add a project from the CLI

Copy `projects/pod.yaml` to a new manifest such as `projects/my-project.yaml`. Edit these fields.

- `metadata.id` is the project identifier, such as `my-project`. Use that ID in the commands below.
- `metadata.name` is the project display name.
- `spec.integrations.github.repositories` contains exactly one `owner/repo` entry.
- `spec.integrations.github.issueTitlePrefix` is the prefix that marks issues for dispatch.
- `spec.execution.maxConcurrentWorkers` is a positive integer that caps concurrent workers for the project.

Validate and register the manifest from the Pod checkout.

```sh
pod project plan projects/my-project.yaml
pod project register projects/my-project.yaml
```

Request deployment approval from the root of the project's local checkout, or set `POD_ORCA_REPO_PATH` to that checkout. Set the variable before requesting approval if you use the unlinked CLI from the Pod checkout.

```sh
pod project deploy my-project --dry-run
pod approvals request my-project deploy
```

Replace `APPROVAL_ID` with the `id` returned by the approval request. Review the returned `repoPath`. Pod deploys from that checkout even when the deploy command runs from another directory. Request a fresh approval if you move or replace the checkout. A replacement at the same path gets its own Orca Run and bot card.

```sh
pod approvals resolve APPROVAL_ID approved
pod project deploy my-project
```

Accept the bot creation card in the Orca app, then run `pod project deploy my-project` again to activate the project. For checkout requirements and where the card appears, see [Deploy a project to Orca](#deploy-a-project-to-orca).

### Run the day-to-day workflow

Install the Codex CLI and authenticate the GitHub CLI with access to the project's repository. Open a GitHub issue whose title starts with the configured prefix, then run the following commands.

```sh
GITHUB_TOKEN="$(gh auth token)" pod beat tick
pod project dispatch my-project
pod workers sync
pod workers list my-project
```

`beat tick` polls due sources for active projects. Run `pod workers sync` again after workers finish to collect their results. A human reviews and publishes the worker changes. Use `pod status` for all projects or `pod project status my-project` for one project.

### Current limits

- Polling, dispatch, and worker sync run when invoked. A scheduler such as cron can invoke them.
- A deployed project supports one GitHub repository and Codex workers only.
- Dispatch skips issues whose titles lack the configured prefix.
- The gateway, a running Atlas agent, and cross-project messaging are optional. The manifest still requires `spec.reportsTo: atlas`.

## Deploy a project to Orca

Start the local Orca runtime and use `pod doctor` to check available operations. Deployment supports `project-orchestrator@0.1.0` with Codex, one GitHub repository, and desired state `active`. Set `POD_ORCA_REPO_PATH` to an existing local checkout of that repository, or run the commands from the checkout root. The checkout's configured `origin` must use a canonical `github.com` URL.

```sh
pod project register projects/pod.yaml
pod project deploy pod --dry-run --json
pod approvals request pod deploy
pod approvals resolve <approval-id> approved
pod project deploy pod --json
pod project status pod
```

The most recent `deploy` request for the project and exact manifest must be approved. A dry run shows the resolved template and plan without requiring approval or calling Orca. Refused deployments return a nonzero exit code and write an audit entry.

Run the initial deployment from a local shell to register the checkout and provision its coordinator terminal and native Run. If Orca asks to run from a bot's chat, repeat the deploy command in an existing local Orca bot chat using the same Pod database. Orca posts a creation card there and Pod reports `awaiting owner acceptance`. Accept the card in the Orca app with its proposed name and purpose, then repeat the deploy command to record the persistent bot ID and activate the project. The bot's purpose identifies its Run.

`project status` shows the saved offer or bot and its Run link, plus any provisioning error. Repeating a deployment for the same manifest reuses its pending offer or active resources. If Orca's offer receipt goes missing, inspect the chat for the card before continuing. A redeploy can still discover the accepted bot. `pod orca projects` lists durable Orca projects.

## Process GitHub issues

```sh
GITHUB_TOKEN="$(gh auth token)" pod beat tick
pod events list pod
pod project dispatch pod
pod workers sync pod
pod workers list pod
```

`beat tick` polls due sources for active projects. `beat poll <project-id> <owner/repo>` polls a configured repository immediately. Beat persists its cursor and deduplicates updates. The Pod manifest selects open issues whose title begins with `[pod-e2e]`. `project dispatch` reads stored events for an active deployment and creates at most one native task per issue, within `spec.execution.maxConcurrentWorkers`.

Pod sends issue content as untrusted JSON alongside fixed acceptance criteria. It starts Codex in a dedicated Orca worktree with local workspace write access, no shell network access, and connectors disabled. The checkout must be free of project-level Codex configuration. A human reviews and publishes the worker's changes. `workers sync` collects results, and `workers list` shows the recorded Orca task, dispatch, and completion evidence. A start whose outcome is uncertain holds its worker slot for inspection.

Dispatch considers issues in order of their first recorded receipt timestamp. When timestamps tie, the earlier SQLite insertion comes first. Dispatch uses the latest stored update for each issue.

## Local gateway

The gateway listens only on `127.0.0.1`. Its owner-only JSON config file defines principals, unique bearer tokens, and project scopes. Generate a private example configuration and start it with the same `POD_DB` used for registration:

```sh
umask 077
mkdir -p ~/.pod
python3 -c 'import json,secrets; print(json.dumps({"principals":[{"id":"example-project","role":"project","projects":["example-project"],"token":secrets.token_urlsafe(32)}]},indent=2))' > ~/.pod/gateway.json
bun run src/cli.ts gateway serve ~/.pod/gateway.json 8787
```

The generated token is in the private config file. Send it as `Authorization: Bearer <token>`. `GET /v1/health` is public; authenticated `GET /v1/projects`, `GET /v1/projects/<id>`, and `GET /v1/projects/<id>/status` return scoped summaries. A project principal can read `GET /v1/agents/<its-project-id>/inbox`, send `POST /v1/messages` with JSON `{"to":"project-id","subject":"...","body":"..."}`, and acknowledge a received message with `POST /v1/messages/<id>/ack`. The gateway derives the sender and recipient identity from the token, and both project manifests must allow cross-project access. An `atlas` principal can read explicitly scoped project summaries but cannot send or read project inboxes. Tokens must contain at least 32 URL-safe characters and be unique; config changes require restart. Protect the config and local database from other users. These endpoints cover only a subset of the spec; there is no network-facing deployment.

A project principal can create a dependency with `POST /v1/dependencies` and JSON `{"dependsOn":"provider-project-id","description":"..."}`. The gateway derives the requester from the token and returns `{"id":"..."}`. Repeating the same request returns the existing ID. Include that ID in a message to the provider project. The provider can resolve the dependency with `POST /v1/dependencies/<id>/resolve` using its own token. Both manifests must allow cross-project access for these actions.

To enable Atlas discovery, set `"discoverProjects": true` on the `atlas` principal whose `id` matches the manifest's `spec.reportsTo`. Use `"projects": []` for discovery alone. `GET /v1/projects` and `pod_list_projects` refresh the inventory on each request. They include projects whose registered manifest completed provisioning with a persistent bot, including paused projects, and report the bot's `id` and `state`. Project detail and status reads, including `pod_get_project`, use the same scope and summaries.

Atlas can read `GET /v1/portfolio/status` for one briefing across its project inventory. Each project includes its lifecycle state, recorded Orca bot state and identity when known, and worker counts by recorded state. The briefing includes open dependencies whose requester and provider are both visible to Atlas.

## MCP

The same gateway command also serves stateless Streamable HTTP MCP at `http://127.0.0.1:8787/mcp`. Configure your MCP client to send the same `Authorization: Bearer <token>` header on every request. Requests with an Origin header are accepted only when it exactly matches the gateway's loopback origin; the HTTP Host must also match `127.0.0.1` and its listening port. Requests without an Origin are supported for local non-browser clients.

Both roles can use `pod_list_projects` and `pod_get_project`. Atlas can call `pod_get_portfolio_status`, `pod_propose_project` with a manifest object and optional absolute `repoPath`, and `pod_deploy_project` with a project `id`. The corresponding write endpoints are `POST /v1/projects/propose` with `{"manifest": {...}, "repoPath": "..."}` and `POST /v1/projects/<id>/deploy` with `{}` to use the approved path. A discovery Atlas can propose new projects that report to it. A scoped Atlas can propose and deploy existing projects within its configured scope. Deployment runs through the loopback gateway and posts the card in Atlas's Home Chat. Project principals can use `pod_get_inbox`, `pod_send_message`, `pod_ack_message`, `pod_create_dependency`, and `pod_resolve_dependency`. The discovery and project tools retain their `fleet_*` aliases. All tools use the same authorization and policy checks as the gateway endpoints. Do not expose this local bearer-token service to an untrusted network.

## Local coordination

`messages send <from> <to> <subject> <body>` creates a pending message between registered projects; `messages list [project]` lists messages and `messages ack <id> <recipient>` acknowledges one. `dependencies create <project> <depends-on> <description>`, `dependencies list`, and `dependencies resolve <id>` maintain project dependencies. Cross-project messages and dependencies require `allowCrossProjectAccess: true` in both registered manifests. This policy check is not caller authentication or a security boundary.

`approvals request <project> <action>`, `approvals list`, and `approvals resolve <id> <approved|rejected>` record local decisions. The action `deploy` gates project provisioning in Orca. `audit list` displays local audit records.

`project pause`, `project resume`, and `project archive` update lifecycle state and govern subsequent polling and dispatch. Workers already dispatched continue in Orca.

SQLite state uses `POD_DB` when set, followed by the legacy `FLEET_DB`. Without either variable, Pod uses an existing `~/.pod/pod.sqlite`, then an existing `~/.fleet/fleet.sqlite`, or creates `~/.pod/pod.sqlite` if neither exists. Existing `fleet/v1alpha1` manifests remain valid; new manifests should use `pod/v1alpha1`. Messages and project records persist across CLI invocations. Protect the local database from other users.

## Development

```sh
bun run typecheck
bun test
```

The [specification](SPEC.md) tracks the remaining POC acceptance criteria. This repository uses Bun and TypeScript.
