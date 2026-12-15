# Pod

Pod coordinates GitHub issue work across local Orca agents. Atlas tracks the portfolio, Beat polls GitHub, and workers return changes and results for human review.

<details>
<summary>Concepts</summary>

- **Atlas** is the Orca bot that oversees the Pod portfolio.
- A **project** is a GitHub repository’s configuration and state in Pod.
- A **manifest** is the YAML file that defines a project’s issue filter, polling, lanes, and worker limits.
- A **lane** is a route for issues within a project, with its own orchestrator bot, Run, and worker limit.
- **Beat** polls GitHub and records issue updates for dispatch.
- A **worker** is a temporary agent that handles an assigned issue in an Orca worktree.
- An **Orca card** asks you to approve creating a bot in the Orca app.
- A **Run** is the Orca record that groups a lane’s tasks and worker dispatches.

</details>

## Requirements

- macOS with the Orca app open
- Orca CLI (`orca`) on PATH
- [Bun](https://bun.sh)
- Codex CLI signed in
- GitHub CLI signed in to github.com
- A project checkout whose `origin` points to the GitHub repository. Atlas can clone it during setup.

## Quick start

1. **Start Pod.** Run `./pod up` from a fresh Pod checkout. It installs dependencies, sets up `pod` on PATH, and starts the per-user service. If the output reports a PATH update, open a new login shell. Accept the Atlas card in the Orca chat named in the output. If Orca has no bots, create a Codex bot named **Pod Setup**, ask it to run the command shown by `./pod up`, and accept the card there. Wait for Atlas to show `active` in `pod status` before continuing.
2. **Add a repository.** In Atlas’s Home Chat, say **add `owner/repo`**.
3. **Activate the project.** Accept the project bot card in Orca. Pod registers the checkout and creates the coordinator terminal and Run.

Open a GitHub issue whose title starts with `[pod-e2e]`. Pod dispatches a worker automatically and collects the result for human review.

## Everyday commands

| Command | Use it to |
| --- | --- |
| `pod up` | Start the service after installation or after `pod down`. |
| `pod down` | Stop the background service. |
| `pod status` | Check service health, the log path, and portfolio status. |
| `pod project status <id>` | Check a project’s provisioning, lanes, and workers. |
| `pod project pause <id>`, `pod project resume <id>`, `pod project archive <id>` | Change the project’s lifecycle state. |
| `pod project remove <id> [--yes]` | Permanently remove Pod’s project records from a plain terminal. |
| `pod adopt <bot> --project <id> [--lane <name>] [--run <id>] [--yes]` | Bind an existing Orca bot to a lane from a plain terminal. |
| `pod workers list <id>` | List a project’s worker records and completion evidence. |
| `pod workers release <worker-id>` | Release an eligible uncertain startup after checking Orca. |
| `pod doctor` | Check Orca connectivity and capabilities. |
| `pod audit list` | Read the local audit records. |

## Upgrading

Pull the latest changes into your Pod checkout. Stop any gateways or dispatch commands you started by hand, then run `pod up`.

- If the database needs a schema upgrade, `pod up` stops the previous service, waits for it to exit, migrates the database, and starts the service.
- If the launch agent plist changes, `pod up` reloads it and starts the service.
- If the schema and plist are current, `pod up` starts a stopped service or reports `already running` and leaves the current process running. In the latter case, run `pod down` followed by `pod up` to load the updated code.

Atlas and active projects keep their identities and existing deployments.

## Guides

### Add a project

In Atlas’s Home Chat, say **add `owner/repo`** and accept the card there. Pod reuses a matching checkout or clones the repo. It saves a manifest with one worker slot, a one-minute polling interval, and the `[pod-e2e]` issue title prefix.

Copy `projects/pod.yaml` and adjust the project ID, name, GitHub repository, issue title prefix, polling interval, and worker limit. Use a checkout whose `origin` points to the GitHub repository. Atlas can post a card from a custom manifest and an absolute checkout path using `pod_propose_project`.

You can also register and deploy a YAML manifest from the CLI.

```sh
pod project plan projects/my-project.yaml
pod project register projects/my-project.yaml
POD_ORCA_REPO_PATH=/path/to/checkout pod project deploy my-project --dry-run
POD_ORCA_REPO_PATH=/path/to/checkout pod project deploy my-project
```

Accept the card in Atlas’s Home Chat. The service finishes provisioning. `pod project status my-project` shows the pending offer, Run, and any errors. `pod doctor` shows Orca connectivity and capabilities. `pod orca projects` lists Orca projects.

### Split a project into lanes

Add `spec.orchestrators` to share one repository across several orchestrators. Each lane has its own Orca bot, Run, and worker limit.

```yaml
spec:
  orchestrators:
    - name: api
      focus: "Billing API, Stripe webhooks, invoices"
      match: { labels: [api] }
      maxConcurrentWorkers: 2
      model: gpt-6.1-terra
    - name: web
      match: { titlePrefix: "[pod-e2e] [web]" }
  execution:
    maxConcurrentWorkers: 3
    requireReview: true
```

Lane names must be unique lowercase hyphenated identifiers. Label matching is case insensitive and accepts any label listed for the lane. A label can belong to only one lane. Title prefixes are case sensitive. If a lane specifies both, the issue must meet both conditions. An issue waits for its assigned lane if it is full or awaiting acceptance. The project’s GitHub `issueTitlePrefix`, if set, still applies before lane routing.

On projects without focus, Pod uses the first matching named lane in manifest order and sends unmatched issues to the implicit `default` lane. Set `spec.defaultLane: false` to disable the fallback. On focus-enabled projects, issues with zero or multiple named-lane matches and no routing label go to [triage](#triage-ambiguous-issues-by-focus).

To configure the fallback’s model or worker limit, add an entry named `default` with no `match`. Lane limits default to one worker, and lane models inherit `spec.orchestrator.model`. When `orchestrators` is present, `spec.execution.maxConcurrentWorkers` is an optional project-wide cap that also counts in-flight workers from removed lanes. Without `orchestrators`, the existing project worker limit applies to the single default lane.

Register the edited manifest and run `pod project deploy <id>` to post cards for the new lanes. Accept each lane’s card in Orca. The default bot uses `pod-<project>`. Named lanes use `pod-<project>-<lane>`. Accepted lanes with unchanged bot settings can keep dispatching while new cards await acceptance.

Removing a lane drops its binding from Pod and preserves its bot and Run in Orca. Re-adding a lane or changing its configured model requires provisioning the lane again with a fresh card or an adoption. If the previous bot still uses the lane name, rename it in Orca before deploying a fresh card. Workers already dispatched remain associated with their original Run and still count toward the project cap while running. When Pod retires a Run before a queued worker launches, it records the failed attempt and routes the issue again if it is still eligible.

Set `focus` to describe the work a lane owns in one line of up to 240 characters. Pod includes it in new bot offers so the bot can flag work outside its scope. Changing the focus requires a fresh card or a new adoption.

Both `pod status` and `pod project status <id>` show each configured lane, its focus when set, and its worker counts. A lane whose card still needs to be posted shows `card_not_posted` and the exact retry command. Worker lookup errors include the affected lane and Run, including removed lanes. Atlas includes these details in project and portfolio status.

### Triage ambiguous issues by focus

Setting `focus` on at least one lane enables triage. Once Beat has recorded an issue’s labels, Pod checks for a routing label first. In its absence, Pod routes a single named-lane match directly and sends issues with zero or multiple matches to triage. Pod classifies the issue title and description using the existing Codex CLI login and the model in `spec.orchestrator.model`. Set `spec.triage.model` to override it. If both are omitted, Codex picks its default. Pod makes at most one triage call per project per dispatch cycle and uses one available slot from the project-wide worker limit while the call runs.

Pod uses the GitHub CLI login to post a short reason and apply a label such as `pod:lane:api`. These labels take precedence over match rules on focus-enabled projects. Use one to assign an issue before triage or correct its lane before launch. An issue with multiple routing labels or a label for an unknown lane appears under `routingConflicts` in project status and waits for the owner to replace the conflicting labels. Reserve the `pod:lane:` prefix for routing labels. Pod shortens long names with a stable suffix. `pod:lane:default` selects the fallback, or leaves the issue undispatched if the fallback is disabled. A queued task in a focus-enabled project can change lanes when Pod knows it never launched. A worker with an uncertain launch keeps its slot and lane.

Beat must observe the routing label before dispatch uses the triage result. Before recording launch intent, Pod reads the issue directly from GitHub and checks that it is open and that its routing label or single deterministic match still selects the reserved lane. A changed route is saved for the next reservation. A failed read postpones the launch. Ambiguous issues stay pending until they have a routing label, and a model failure before a write leaves the issue eligible for later triage. The GitHub CLI identity needs permission to read issues, comment, create labels, and apply them in that repository.

Triage and worker dispatch both treat issue text as untrusted. The classifier runs ephemerally with a read-only sandbox, with shell, image viewing, web search, apps, and subagents disabled as defense in depth. System-configured Codex MCP servers can remain available. Triage uses the same trust assumptions as the worker that receives the issue.

### Adopt an existing Orca bot

Register the project with the intended lane first. From a plain terminal outside Orca, with the project checkout as your working directory, run:

```sh
pod adopt "my-existing-bot" --project my-project --lane api
```

Use the exact local bot name or ID. Omit `--lane` to select `default`. Pod uses the saved project checkout when available, and `POD_ORCA_REPO_PATH` can specify a checkout explicitly. Review the bot name, ID, model when Orca reports one, coordinated Runs, project and lane before answering `y`. Enter defaults to no, and the prompt expires after five minutes. A decline or timeout leaves the bot and project as they were.

Use `--yes` to confirm from a plain terminal without a TTY. Pod refuses adoption in detected Orca agent sessions even with `--yes`. This is a guard against accidental agent use. An agent running as the same macOS user can alter its environment and Pod's local state, so this guard provides no security boundary.

Pod creates a separate coordinator terminal and Run by default. To reuse a Run from the preview, decline and rerun the command with `--run <id>`. Pod verifies that the bot coordinates the selected Run.

Pod refuses Atlas, bots already bound to a project, and lanes with a recorded card acceptance or a Run. The preview names any creation card that adoption would supersede. After adoption, dismiss that card in Orca. If someone accepts a superseded card, or a card identifies a bot ID already bound elsewhere, Pod reports the orphaned bot in the lane's status.

Pod installs a tool for reading the project's status and the lane's worker records. The bot keeps its configured model, and Pod uses the manifest's model, issue filter and lane routing for dispatch. Removing the lane stops dispatch to that Run, and Pod continues collecting its in-flight workers. The Orca bot and Run stay in place.

### Remove a project

Run `pod project remove <id>` from a plain terminal to permanently delete a project's Pod records and free its lane bindings. Pause the project and wait for its workers first. Pod lists any starting, running, or uncertain workers that block removal. Active provisioning and issue triage also block removal. Check Orca before using `pod workers release` for an uncertain startup that qualifies.

Review the project, lanes, bots, and Runs in the preview, then answer `y`. Enter defaults to no. `--yes` skips the prompt in a plain terminal. Both forms refuse to run inside Orca agent sessions. Pod records the removal in `pod audit list`.

The bots, Runs, worktrees, local checkout, and GitHub repository stay in place. You can adopt a freed bot into another project or delete it in Orca. Dismiss any pending creation cards in Orca. A card accepted after removal creates an orphan bot. Find it by the card's bot name in the Orca roster and delete it there if you do not want to keep it.

Re-registering the same project ID starts fresh. Deploying it creates new coordinator terminals and Runs. If a preserved bot still uses the proposed name, rename it in Orca before deploying or adopt it into the new registration. Open GitHub issues that match the project's filter may be dispatched again.

### Pause, resume, or archive a project

Use `pod project pause <id>`, `pod project resume <id>`, or `pod project archive <id>` to control subsequent polling and dispatch. Workers already dispatched continue in Orca. Archive keeps the project's records and lane bindings for reference.

### The Orca card

The owner accepts bot cards in the Orca app. An agent can propose a project, and the proposal may leave a draft manifest and a local clone. Declining a card leaves the project unprovisioned. Pod waits for a new bot in Orca’s roster with the current card’s marker before it changes the Orca checkout registry or creates a coordinator terminal or Run.

An agent running as the owner’s macOS user can edit Pod’s local database and affect recorded lifecycle, provisioning, and scheduling state. The card remains the owner’s authorization to create a bot in Orca.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| You declined a project card. | Wait five minutes, then repeat the request in Atlas. |
| You need to replace the Atlas card or retry an unanswered handoff. | Wait five minutes, then run `pod up` again. |
| Orca already has a bot with the proposed name. | Rename the existing bot in Orca before retrying. |
| A lane shows `card_not_posted`. | Run the retry command shown in its status. |
| A command tells you to run `pod up` to upgrade the database. | Run `pod up` to apply the schema upgrade. |
| An uncertain worker startup still holds a slot. | Check in Orca that any launch request has finished and no worker is running. If project status shows a release command, run `pod workers release <worker-id>`. |
| You need the service logs. | Find the log path in `pod status`. |

## Reference

### Background service

The service runs the loopback gateway, reconciles accepted cards, polls due sources, dispatches workers, and collects results. `pod up` writes a private gateway config beside the database and reuses the Atlas token from its file in the same directory. Beat uses the GitHub CLI’s login for scheduled polling.

After ten minutes, a startup that has yet to reach Orca's worker-start call fails and releases its slot. If a start receipt is lost, Pod looks up the dispatch by its task ID and can collect the report from the recorded worktree. A worker whose launch or completion is still uncertain keeps its slot. `pod workers list <id>` shows the affected worker and Run.

### Run GitHub issue processing manually

```sh
GITHUB_TOKEN="$(gh auth token)" pod beat tick
pod events list pod
pod project dispatch pod
pod workers sync pod
pod workers list pod
```

`beat tick` polls due sources for active projects. `beat poll <project-id> <owner/repo>` polls a configured repository immediately. Beat and the CLI skip an overlapping poll for the same project and repository while its process is alive. The manual CLI reports the overlap. The next caller can reclaim an exited process's claim. Beat persists issue labels and its cursor, and deduplicates updates. If an older event lacks labels and those labels could change its assigned lane, the issue waits until Beat sees it with labels. An issue older than the polling cursor may need a GitHub update before Beat sees it again. The Pod manifest selects open issues whose title begins with `[pod-e2e]`. `project dispatch` reads stored events for an active deployment and reserves one worker per issue within the configured worker limits.

Pod sends issue content as untrusted JSON alongside fixed acceptance criteria. It starts Codex in a dedicated Orca worktree with local workspace write access, no shell network access, and connectors disabled. The checkout must be free of project-level Codex configuration. A human reviews and publishes the worker's changes. `workers sync` collects results, and `workers list` shows the recorded lane, Orca task, dispatch, and completion evidence.

If an uncertain startup times out and its dispatcher has exited, project status shows its lane, Run, and `pod workers release <worker-id>`. Check the task in Orca and confirm that any launch request has finished and no worker is still running before releasing the slot. Pod refuses release while the original dispatcher is alive or when it has recorded a Dispatch ID or completion evidence.

Dispatch considers issues in order of their first recorded receipt timestamp. When timestamps tie, the earlier SQLite insertion comes first. Dispatch uses the latest stored update for each issue.

### Run the gateway manually

The gateway listens only on `127.0.0.1`. Its owner-only JSON config file defines principals, unique bearer tokens, and project scopes. If you need a standalone gateway, stop the background service first and start the gateway with the same `POD_DB` used for registration.

```sh
umask 077
mkdir -p ~/.pod
python3 -c 'import json,secrets; print(json.dumps({"principals":[{"id":"example-project","role":"project","projects":["example-project"],"token":secrets.token_urlsafe(32)}]},indent=2))' > ~/.pod/gateway.json
pod gateway serve ~/.pod/gateway.json 8787
```

The generated token is in the private config file. Send it as `Authorization: Bearer <token>`. `GET /v1/health` is public; authenticated `GET /v1/projects`, `GET /v1/projects/<id>`, and `GET /v1/projects/<id>/status` return scoped summaries. A project principal can read `GET /v1/agents/<its-project-id>/inbox`, send `POST /v1/messages` with JSON `{"to":"project-id","subject":"...","body":"..."}`, and acknowledge a received message with `POST /v1/messages/<id>/ack`. The gateway derives the sender and recipient identity from the token, and both project manifests must allow cross-project access. An `atlas` principal can read explicitly scoped project summaries but cannot send or read project inboxes. Tokens must contain at least 32 URL-safe characters and be unique; config changes require restart. Protect the config and local database from other users. These endpoints cover only a subset of the spec; there is no network-facing deployment.

A project principal can create a dependency with `POST /v1/dependencies` and JSON `{"dependsOn":"provider-project-id","description":"..."}`. The gateway derives the requester from the token and returns `{"id":"..."}`. Repeating the same request returns the existing ID. Include that ID in a message to the provider project. The provider can resolve the dependency with `POST /v1/dependencies/<id>/resolve` using its own token. Both manifests must allow cross-project access for these actions.

To enable Atlas discovery, set `"discoverProjects": true` on the `atlas` principal whose `id` matches the manifest's `spec.reportsTo`. Use `"projects": []` for discovery alone. `GET /v1/projects` and `pod_list_projects` refresh the inventory on each request. They include projects whose registered manifest completed provisioning with a persistent bot, including paused projects, and report the bot's `id` and `state`. Project detail and status reads, including `pod_get_project`, use the same scope and summaries.

Atlas can read `GET /v1/portfolio/status` for one briefing across its project inventory. Each project includes its lifecycle state, recorded Orca bot state and identity when known, and worker counts by recorded state. The briefing includes open dependencies whose requester and provider are both visible to Atlas.

### MCP

The same gateway command also serves stateless Streamable HTTP MCP at `http://127.0.0.1:8787/mcp`. Configure your MCP client to send the same `Authorization: Bearer <token>` header on every request. Requests with an Origin header are accepted only when it exactly matches the gateway's loopback origin; the HTTP Host must also match `127.0.0.1` and its listening port. Requests without an Origin are supported for local non-browser clients.

Both roles can use `pod_list_projects` and `pod_get_project`. Atlas can call `pod_get_portfolio_status`, `pod_add_project` with a GitHub repository, or `pod_propose_project` with a manifest object and an optional absolute `repoPath`. Both add flows use `POST /v1/projects/propose` and post a card in Atlas’s Home Chat. A discovery Atlas can propose new projects that report to it. A scoped Atlas can propose existing projects within its configured scope. Project principals can use `pod_get_inbox`, `pod_send_message`, `pod_ack_message`, `pod_create_dependency`, and `pod_resolve_dependency`. The discovery and project tools retain their `fleet_*` aliases. All tools use the same authorization and policy checks as the gateway endpoints. Do not expose this local bearer-token service to an untrusted network.

### Local coordination

- `pod messages send <from> <to> <subject> <body>` creates a pending message between registered projects. Use `pod messages list [project]` to list messages and `pod messages ack <id> <recipient>` to acknowledge one.
- `pod dependencies create <project> <depends-on> <description>`, `pod dependencies list`, and `pod dependencies resolve <id>` maintain project dependencies.

Cross-project messages and dependencies require `allowCrossProjectAccess: true` in both registered manifests. This policy check is not caller authentication or a security boundary.

### Database location

SQLite state uses `POD_DB` when set, followed by the legacy `FLEET_DB`. Without either variable, Pod uses an existing `~/.pod/pod.sqlite`, then an existing `~/.fleet/fleet.sqlite`, or creates `~/.pod/pod.sqlite` if neither exists. Messages and project records persist across CLI invocations. Protect the local database from other users.

Existing `fleet/v1alpha1` manifests remain valid. Use `pod/v1alpha1` for new manifests.

## Development

```sh
bun install
bun run typecheck
bun test
```

- [`src/`](src/) contains the Bun and TypeScript implementation and colocated tests.
- [`tests/`](tests/) contains test suites and fixtures.
- [`projects/`](projects/) contains the Pod manifest and examples.
- [`SPEC.md`](SPEC.md) describes the architecture and tracks the remaining proof-of-concept acceptance criteria.
