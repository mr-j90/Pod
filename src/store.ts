import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { sameIssueForTriage, type GithubIssue } from "./beat";
import type { Checkout } from "./checkout";
import { canUpdateLanes, eligibleIssue, issueTitlePrefix, projectLanes, routeIssue, specFor } from "./core";

export type ProjectManifest = { id: string; name: string; manifest: string; state: "draft" | "provisioning" | "awaiting_owner_acceptance" | "active" | "paused" | "degraded" | "archived" };
export type Project = ProjectManifest & { registrationId: string };
export type Message = { id: string; from: string; to: string; subject: string; body: string; state: "pending" | "delivered" | "acknowledged" | "resolved" | "expired" | "failed"; createdAt: string; attempts: number };
type Dependency = { id: string; projectId: string; dependsOn: string; description: string; state: "open" | "resolved" };
export type PersistentBot = { name: string; offer?: { purpose: string; rosterIds: string[]; offeredAt: number } } & (
  { state: "requesting" } | { state: "awaiting_owner_acceptance"; receipt: string } | { state: "accepted"; id: string } | { state: "active"; id: string }
);
export type ProjectBot = PersistentBot & { runId?: string };
export type LaneResources = {
  repoId?: string;
  runId?: string;
  caller?: string;
  bot?: ProjectBot;
  error?: string;
  generationKey?: string;
  adoption?: { botId: string; runId?: string };
  retiredOffers?: PersistentBot[];
  orphanedBots?: { id: string; name: string; reason: string }[];
};
export type DeploymentResources = LaneResources & { lanes?: Record<string, LaneResources>; repoPath?: string; checkoutIdentity?: string; checkoutKey?: string };
export type ProvisioningRun = { id: string; projectId: string; manifestHash: string; approvalId: string | null; state: "provisioning" | "awaiting_owner_acceptance" | "active" | "degraded"; resources: string; error: string | null; owner: number; updatedAt: string };
type AtlasDeployment = { state: ProvisioningRun["state"] | "awaiting_approval"; mcpUrl: string; bot: PersistentBot | null; error: string | null; chat: string | null; handoffAt: number | null };
type AtlasRow = Omit<AtlasDeployment, "bot"> & { bot: string | null; owner: number | null };
type EventRow = { id: string; projectId: string; source: string; sourceId: string; occurredAt: string; receivedAt: string; payload: string; envelopeMetadata: string | null };
type GithubIssueEventMetadata = { version: 1; type: "github.issue"; correlationId: string; deduplicationKey: string; priority: "normal" };
export type StoredEvent = Omit<EventRow, "payload" | "envelopeMetadata"> & GithubIssueEventMetadata & { payload: GithubIssue };
type IssueKey = Pick<StoredEvent, "projectId" | "source" | "sourceId">;
export type LiveLaunchRoute = { issue: GithubIssue; requireLabel: boolean };
export type WorkerRun = { id: string; projectId: string; eventId: string; source: string; sourceId: string; taskId: string | null; dispatchId: string | null; runId: string; lane: string; state: "queued" | "starting" | "running" | "succeeded" | "failed" | "unknown"; worktree: string | null; evidence: string | null; lookupError: string | null; startingAt: number | null; launchPid: number | null };

const startupTimeoutMs = 10 * 60_000;
type IssueTriage = { owner: number | null; attemptedAt: number | null };

export function waitForTriage(attempt: IssueTriage | null, labelled: boolean) {
  return !!attempt && (attempt.owner !== null || (!labelled && attempt.attemptedAt !== null));
}

function hasWorkerCompletion(worker: WorkerRun) {
  if (worker.state === "succeeded") return true;
  if (worker.evidence === null) return false;
  try {
    const evidence = JSON.parse(worker.evidence);
    return typeof evidence?.error !== "string" || Object.keys(evidence).length !== 1;
  } catch { return true; }
}

function startupTimedOut(worker: WorkerRun, now: number) {
  return worker.state === "unknown" && (worker.startingAt === null || worker.startingAt <= now - startupTimeoutMs);
}

function launchSenderRunning(worker: WorkerRun) {
  return worker.launchPid !== null && processRunning(worker.launchPid);
}

export function canReleaseWorker(worker: WorkerRun, now: number) {
  return worker.dispatchId === null && startupTimedOut(worker, now) && !hasWorkerCompletion(worker) && !launchSenderRunning(worker);
}

export function manifestHash(manifest: string): string { return createHash("sha256").update(manifest).digest("hex"); }

export function deploymentGenerationKey(runId: string, checkoutKey?: string) {
  return checkoutKey ? manifestHash(`${checkoutKey}:${runId}`).slice(0, 16) : runId.slice(0, 16);
}

function canonicalSource(source: string) { return /^github:/i.test(source) ? source.toLowerCase() : source; }

export function laneResources(resources: DeploymentResources, name: string): LaneResources {
  if (name === "default") return resources;
  return resources.lanes && Object.hasOwn(resources.lanes, name) ? resources.lanes[name]! : {};
}

export function activeLane({ bot, runId }: LaneResources) {
  return bot?.state === "active" && !!runId && bot.runId === runId;
}

export function matchesBotOffer(bot: { id: string; purpose?: unknown }, previous: PersistentBot) {
  const offer = previous.offer;
  return !!offer && !("id" in previous) && bot.purpose === offer.purpose && !offer.rosterIds.includes(bot.id);
}

function githubIssueV1Metadata(projectId: string, source: string, sourceId: string, occurredAt: string): GithubIssueEventMetadata {
  const issueIdentity = [projectId, source, sourceId];
  return {
    version: 1,
    type: "github.issue",
    correlationId: JSON.stringify(issueIdentity),
    deduplicationKey: JSON.stringify([...issueIdentity, occurredAt]),
    priority: "normal",
  };
}

function decodeEvent({ payload, envelopeMetadata, ...event }: EventRow): StoredEvent {
  const metadata: GithubIssueEventMetadata = envelopeMetadata === null
    ? githubIssueV1Metadata(event.projectId, event.source, event.sourceId, event.occurredAt)
    : JSON.parse(envelopeMetadata);
  return { ...event, ...metadata, payload: JSON.parse(payload) };
}

const provisioningSelect = `SELECT id, project_id AS projectId, manifest_hash AS manifestHash,
  approval_id AS approvalId, state, resources, error, owner, updated_at AS updatedAt FROM provisioning_runs`;
const workerSelect = `SELECT w.id, t.project_id AS projectId, t.event_id AS eventId, t.source, t.source_id AS sourceId,
  t.task_id AS taskId, w.dispatch_id AS dispatchId, w.run_id AS runId, w.lane, w.state, w.worktree, w.evidence,
  w.lookup_error AS lookupError, w.starting_at AS startingAt, w.launch_pid AS launchPid
  FROM worker_runs w JOIN task_refs t ON t.id = w.task_ref_id`;
const eventSelect = `SELECT id, project_id AS projectId, source, source_id AS sourceId, occurred_at AS occurredAt,
  received_at AS receivedAt, payload, envelope_metadata AS envelopeMetadata FROM events`;
const holdsWorkerSlot = (worker: WorkerRun) => ["starting", "running", "unknown"].includes(worker.state);

export function assertProjectRemovable({ inFlightWorkers, operations }: ReturnType<Store["projectRemovalSnapshot"]>) {
  if (inFlightWorkers.length) {
    const workers = inFlightWorkers.map(({ id, state, lane, runId }) => `${id} (${state}, lane ${lane}, Run ${runId})`);
    throw new Error(`Wait for these in-flight workers before removing the project: ${workers.join(", ")}`);
  }
  if (operations.length) throw new Error(`Wait for ${operations.join(" and ")} before removing the project`);
}

export function defaultDatabasePath(): string {
  const current = join(homedir(), ".pod", "pod.sqlite");
  const legacy = join(homedir(), ".fleet", "fleet.sqlite");
  return process.env.POD_DB ?? process.env.FLEET_DB ?? (existsSync(current) || !existsSync(legacy) ? current : legacy);
}

const schemaVersion = 8;
const projectColumns = "id, name, manifest, state, registration_id AS registrationId";

function schemaState(db: Database) {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const empty = version === 0 && !db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
  return { version, needsUpgrade: !empty && version < schemaVersion };
}

export function inspectDatabase(path: string) {
  if (!existsSync(path)) return { version: 0, needsUpgrade: false, atlasMcpUrl: undefined };
  const db = new Database(path, { readonly: true });
  try {
    const hasAtlas = db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='atlas_deployment'").get();
    const atlas = hasAtlas ? db.query<{ mcp_url: string }, []>("SELECT mcp_url FROM atlas_deployment WHERE singleton=1").get() : null;
    return { ...schemaState(db), atlasMcpUrl: atlas?.mcp_url };
  } finally { db.close(); }
}

function checkSchema({ version, needsUpgrade }: ReturnType<typeof schemaState>, migrate: boolean) {
  if (version > schemaVersion) throw new Error("This database requires a newer version of Pod");
  if (needsUpgrade && !migrate) throw new Error("Run pod up to stop the previous Pod service and upgrade the database");
}

export function assertDatabaseReady(path: string) {
  checkSchema(inspectDatabase(path), false);
}

const deploymentColumns = "id, project_id, manifest_hash, state, resources, error, owner, updated_at";
const deploymentSchema = "id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), manifest_hash TEXT NOT NULL, state TEXT NOT NULL, resources TEXT NOT NULL, error TEXT, owner INTEGER NOT NULL, updated_at TEXT NOT NULL";
const atlasColumns = "singleton, state, mcp_url, bot, error, owner";
const atlasSchema = "singleton INTEGER PRIMARY KEY CHECK(singleton=1), state TEXT NOT NULL, mcp_url TEXT NOT NULL, bot TEXT, error TEXT, owner INTEGER, chat TEXT, handoff_at INTEGER";
const taskRefColumns = "id, project_id, event_id, source, source_id, task_id";
const taskRefSchema = "id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), event_id TEXT NOT NULL REFERENCES events(id), source TEXT NOT NULL, source_id TEXT NOT NULL, task_id TEXT UNIQUE, retired INTEGER NOT NULL DEFAULT 0";
const workerColumns = "id, task_ref_id, run_id, dispatch_id, state, worktree, evidence, starting_at, lane, launch_pending, lookup_error, launch_pid";
const workerSchema = (taskRefs: string) => `id TEXT PRIMARY KEY, task_ref_id TEXT NOT NULL UNIQUE REFERENCES ${taskRefs}(id), run_id TEXT NOT NULL, dispatch_id TEXT UNIQUE, state TEXT NOT NULL, worktree TEXT, evidence TEXT, starting_at INTEGER, lane TEXT NOT NULL DEFAULT 'default', launch_pending INTEGER NOT NULL DEFAULT 0, lookup_error TEXT, launch_pid INTEGER`;

export const offerWaitMs = 5 * 60_000;

export function processRunning(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function migrateGithubSources(db: Database) {
  const duplicates = db.query<{ id: string; keeper: string }, []>(`SELECT id, keeper FROM (
    SELECT id, first_value(id) OVER (
      PARTITION BY project_id, lower(source), source_id, occurred_at ORDER BY received_at, rowid
    ) AS keeper FROM events WHERE source LIKE 'github:%'
  ) WHERE id<>keeper`).all();
  for (const { id, keeper } of duplicates) {
    db.query(`UPDATE events SET payload=json_set(payload, '$.labels', json_extract((SELECT payload FROM events WHERE id=?), '$.labels'))
      WHERE id=? AND json_type(payload, '$.labels') IS NULL
        AND json_type((SELECT payload FROM events WHERE id=?), '$.labels')='array'`).run(id, keeper, id);
    db.query("UPDATE task_refs SET event_id=? WHERE event_id=?").run(keeper, id);
    db.query("DELETE FROM events WHERE id=?").run(id);
  }
  db.exec(`UPDATE events SET source=lower(source), envelope_metadata=NULL WHERE source LIKE 'github:%' AND source<>lower(source);
    WITH ranked AS (
      SELECT t.id, row_number() OVER (
        PARTITION BY t.project_id, lower(t.source), t.source_id ORDER BY w.state IS 'queued', t.rowid
      ) AS rank FROM task_refs t LEFT JOIN worker_runs w ON w.task_ref_id=t.id
      WHERE t.source LIKE 'github:%' AND t.retired=0
    ) UPDATE task_refs SET retired=1 WHERE id IN (SELECT id FROM ranked WHERE rank>1);
    UPDATE worker_runs SET state='failed', evidence='{"error":"A GitHub case alias already reserved this issue."}'
      WHERE state='queued' AND dispatch_id IS NULL AND launch_pending=0
        AND task_ref_id IN (SELECT id FROM task_refs WHERE retired=1 AND source LIKE 'github:%');
    UPDATE task_refs SET source=lower(source) WHERE source LIKE 'github:%' AND source<>lower(source);`);
  for (const [table, timestamp] of [["source_cursors", "cursor"], ["beat_schedule", "next_at"]]) {
    db.exec(`INSERT INTO ${table} (project_id, source, ${timestamp})
      SELECT project_id, lower(source), MAX(${timestamp}) FROM ${table}
      WHERE source LIKE 'github:%' AND source<>lower(source) GROUP BY project_id, lower(source)
      ON CONFLICT(project_id, source) DO UPDATE SET ${timestamp}=MAX(${table}.${timestamp}, excluded.${timestamp});
      DELETE FROM ${table} WHERE source LIKE 'github:%' AND source<>lower(source);`);
  }
}

export class Store {
  readonly db: Database;
  constructor(readonly path = defaultDatabasePath(), { migrate = false } = {}) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
      const schema = schemaState(this.db);
      checkSchema(schema, migrate);
      if (schema.version === schemaVersion) return;
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.initializeSchema(migrate);
    } catch (error) { this.db.close(); throw error; }
  }
  private initializeSchema(migrate: boolean) {
    this.db.transaction(() => {
      const schema = schemaState(this.db);
      checkSchema(schema, migrate);
      if (schema.version === schemaVersion) return;
      this.db.exec(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, manifest TEXT NOT NULL, state TEXT NOT NULL, registration_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dependencies (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), depends_on TEXT NOT NULL REFERENCES projects(id), description TEXT NOT NULL, state TEXT NOT NULL, UNIQUE(project_id, depends_on, description));
      CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL, source_id TEXT NOT NULL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(project_id, source, source_id, occurred_at));
      CREATE TABLE IF NOT EXISTS source_cursors (project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL, cursor TEXT NOT NULL, PRIMARY KEY(project_id, source));
      CREATE TABLE IF NOT EXISTS beat_schedule (project_id TEXT NOT NULL, source TEXT NOT NULL, next_at TEXT NOT NULL,
        poll_pid INTEGER, PRIMARY KEY(project_id, source));
      CREATE TABLE IF NOT EXISTS provisioning_runs (${deploymentSchema}, approval_id TEXT);
      CREATE TABLE IF NOT EXISTS atlas_deployment (${atlasSchema}, approval_id TEXT);
      CREATE TABLE IF NOT EXISTS task_refs (${taskRefSchema});
      CREATE TABLE IF NOT EXISTS worker_runs (${workerSchema("task_refs")});
      CREATE TABLE IF NOT EXISTS issue_triage (project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL,
        source_id TEXT NOT NULL, owner INTEGER, write_attempted_at INTEGER,
        PRIMARY KEY(project_id, source, source_id));
      CREATE UNIQUE INDEX IF NOT EXISTS issue_triage_owner ON issue_triage(project_id) WHERE owner IS NOT NULL;`);
      const columns = (table: string) => this.db.query<{ name: string; notnull: number }, []>(`PRAGMA table_info(${table})`).all();
      const addColumn = (table: string, name: string, type: string) => {
        if (columns(table).some(column => column.name === name)) return false;
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
        return true;
      };
      if (addColumn("projects", "registration_id", "TEXT NOT NULL DEFAULT ''")) {
        const setRegistration = this.db.query("UPDATE projects SET registration_id=? WHERE id=?");
        for (const { id } of this.db.query<{ id: string }, []>("SELECT id FROM projects").all()) {
          setRegistration.run(crypto.randomUUID(), id);
        }
      }
      if (addColumn("issue_triage", "write_attempted_at", "INTEGER")) {
        this.db.query("UPDATE issue_triage SET owner=NULL, write_attempted_at=? WHERE write_pending=1").run(Date.now());
        this.db.exec("DELETE FROM issue_triage WHERE write_attempted_at IS NULL; ALTER TABLE issue_triage DROP COLUMN write_pending");
      }
      addColumn("beat_schedule", "poll_pid", "INTEGER");
      for (const { name } of columns("beat_schedule")) {
        if (name === "generation" || name === "poll_expires_at") this.db.exec(`ALTER TABLE beat_schedule DROP COLUMN ${name}`);
      }
      addColumn("messages", "attempts", "INTEGER NOT NULL DEFAULT 0");
      addColumn("events", "envelope_metadata", "TEXT");
      addColumn("worker_runs", "starting_at", "INTEGER");
      addColumn("worker_runs", "lane", "TEXT NOT NULL DEFAULT 'default'");
      addColumn("worker_runs", "lookup_error", "TEXT");
      addColumn("worker_runs", "launch_pid", "INTEGER");
      if (addColumn("worker_runs", "launch_pending", "INTEGER NOT NULL DEFAULT 0")) {
        this.db.exec(`UPDATE worker_runs SET launch_pending=1 WHERE state='starting'
          AND task_ref_id IN (SELECT id FROM task_refs WHERE task_id IS NOT NULL)`);
      }
      if (!columns("task_refs").some(column => column.name === "retired")) {
        this.db.exec(`CREATE TABLE task_refs_new (${taskRefSchema});
          CREATE TABLE worker_runs_new (${workerSchema("task_refs_new")});
          INSERT INTO task_refs_new (${taskRefColumns}) SELECT ${taskRefColumns} FROM task_refs ORDER BY rowid;
          INSERT INTO worker_runs_new (${workerColumns}) SELECT ${workerColumns} FROM worker_runs ORDER BY rowid;
          DROP TABLE worker_runs;
          DROP TABLE task_refs;
          ALTER TABLE task_refs_new RENAME TO task_refs;
          ALTER TABLE worker_runs_new RENAME TO worker_runs;`);
      }
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS task_refs_current_issue ON task_refs(project_id, source, source_id) WHERE retired=0");
      for (const [table, schema, fields, approvalTable] of [
        ["provisioning_runs", deploymentSchema, deploymentColumns, "approvals"],
        ["atlas_deployment", atlasSchema, atlasColumns, "atlas_approvals"],
      ]) {
        if (!columns(table).find(column => column.name === "approval_id")?.notnull) {
          addColumn(table, "approval_id", "TEXT");
          continue;
        }
        this.db.exec(`CREATE TABLE ${table}_new (${schema}, approval_id TEXT REFERENCES ${approvalTable}(id));
          INSERT INTO ${table}_new (${fields}, approval_id) SELECT ${fields}, approval_id FROM ${table} ORDER BY rowid;
          DROP TABLE ${table};
          ALTER TABLE ${table}_new RENAME TO ${table};`);
      }
      addColumn("atlas_deployment", "handoff_at", "INTEGER");
      if (schema.needsUpgrade && schema.version === 0) migrateGithubSources(this.db);
      this.db.exec(`PRAGMA user_version = ${schemaVersion}`);
    }).immediate();
  }
  close() { this.db.close(); }
  audit(action: string, detail: string) { this.db.query("INSERT INTO audit_log(timestamp, action, detail) VALUES (?, ?, ?)").run(new Date().toISOString(), action, detail); }
  projects() { return this.db.query<Project, []>(`SELECT ${projectColumns} FROM projects ORDER BY id`).all(); }
  project(id: string) { return this.db.query<Project, [string]>(`SELECT ${projectColumns} FROM projects WHERE id=?`).get(id); }
  register(project: ProjectManifest) {
    return this.db.transaction(() => {
      const old = this.project(project.id);
      if (old?.state === "archived") throw new Error("Archived projects cannot be redeployed");
      let state: Project["state"] = "draft";
      if (old && old.manifest !== project.manifest) {
        this.assertNoStartingOperation(old);
        const latest = this.latestProvisioning(project.id);
        if (latest) {
          const { repoPath, checkoutIdentity, checkoutKey, lanes: oldBindings, ...defaultBinding }: DeploymentResources = JSON.parse(latest.resources);
          const oldSpec = specFor(old), spec = specFor(project);
          if (oldSpec.orchestrators !== undefined || spec.orchestrators !== undefined || oldBindings) {
            const retained: Record<string, LaneResources> = {};
            const resources: DeploymentResources = { repoPath, checkoutKey, lanes: retained };
            let deploymentState: ProvisioningRun["state"] = "awaiting_owner_acceptance";
            if (latest.manifestHash === manifestHash(old.manifest) && canUpdateLanes(old, project)) {
              Object.assign(resources, { checkoutIdentity });
              const oldLanes = new Map(projectLanes(project.id, oldSpec, oldSpec.orchestrator?.model).map(lane => [lane.name, lane]));
              const lanes = projectLanes(project.id, spec, spec.orchestrator?.model);
              for (const { name, model, focus } of lanes) {
                const prior = oldLanes.get(name);
                if (!prior || prior.model !== model || prior.focus !== focus) continue;
                if (name === "default") Object.assign(resources, defaultBinding);
                else if (oldBindings && Object.hasOwn(oldBindings, name)) retained[name] = oldBindings[name]!;
              }
              const ready = lanes.filter(({ name }) => activeLane(laneResources(resources, name))).length;
              const keepActive = old.state === "active" || old.state === "paused";
              if (keepActive && ready === lanes.length) deploymentState = "active";
              state = old.state === "paused" ? "paused" : keepActive && ready ? "active" : "awaiting_owner_acceptance";
            }
            this.db.query(`INSERT INTO provisioning_runs (${deploymentColumns}) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`)
              .run(crypto.randomUUID(), project.id, manifestHash(project.manifest), deploymentState, JSON.stringify(resources), process.pid, new Date().toISOString());
            this.retireQueuedWorkers(project.id, resources);
          }
        }
      }
      this.db.query(`INSERT INTO projects(id, name, manifest, state, registration_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, manifest=excluded.manifest, state=CASE WHEN projects.manifest=excluded.manifest THEN projects.state ELSE ? END`)
        .run(project.id, project.name, project.manifest, project.state, old?.registrationId ?? crypto.randomUUID(), state);
      this.audit("project.register", project.id);
      return this.project(project.id)!;
    }).immediate();
  }
  setState(id: string, state: Project["state"]) {
    this.db.transaction(() => {
      const project = this.project(id);
      if (!project) throw new Error(`Unknown project: ${id}`);
      if (project.state === "archived") throw new Error("Archived projects cannot change state");
      this.assertNoStartingOperation(project);
      if (state === "active" && project.state !== "paused") throw new Error("Only paused projects can be resumed");
      if (state === "paused" && project.state !== "active") throw new Error("Only active projects can be paused");
      this.db.query("UPDATE projects SET state=? WHERE id=?").run(state, id);
      this.audit(`project.${state}`, id);
    }).immediate();
  }
  private assertNoStartingOperation(project: Project) {
    const latest = this.latestProvisioning(project.id);
    if ((latest?.state === "provisioning" && processRunning(latest.owner)) ||
        this.workers(project.id).some(worker => worker.state === "starting")) throw new Error(`Project ${project.id} has an operation in progress`);
  }
  projectRemovalSnapshot(id: string) {
    const project = this.project(id);
    if (!project) throw new Error(`Unknown project: ${id}`);
    const deployments = this.provisioningRuns(id), latest = deployments[0];
    const workers = this.workers(id);
    const operations: string[] = [];
    if (latest?.state === "provisioning" && processRunning(latest.owner)) operations.push("provisioning to finish");
    const triageOwner = this.triageOwner(id);
    if (triageOwner !== undefined && processRunning(triageOwner)) operations.push("issue triage to finish");
    return { project, deployments, workers, operations, inFlightWorkers: workers.filter(holdsWorkerSlot) };
  }
  removeProject(reviewed: ReturnType<Store["projectRemovalSnapshot"]>, auditPosition: number) {
    this.db.transaction(() => {
      const { id } = reviewed.project;
      const current = this.projectRemovalSnapshot(id);
      assertProjectRemovable(current);
      if (this.projectRemovedSince(id, auditPosition) || JSON.stringify(current) !== JSON.stringify(reviewed)) {
        throw new Error("The project changed. Review the removal again.");
      }
      this.db.query("DELETE FROM worker_runs WHERE task_ref_id IN (SELECT id FROM task_refs WHERE project_id=?)").run(id);
      for (const table of ["task_refs", "events", "source_cursors", "beat_schedule", "issue_triage", "provisioning_runs"]) {
        this.db.query(`DELETE FROM ${table} WHERE project_id=?`).run(id);
      }
      if (this.db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='approvals'").get()) {
        this.db.query("DELETE FROM approvals WHERE project_id=?").run(id);
      }
      this.db.query("DELETE FROM dependencies WHERE project_id=? OR depends_on=?").run(id, id);
      this.db.query("DELETE FROM messages WHERE sender=? OR recipient=?").run(id, id);
      this.db.query("DELETE FROM projects WHERE id=?").run(id);
      this.audit("project.remove", id);
    }).immediate();
  }
  auditPosition() {
    return this.db.query<{ id: number }, []>("SELECT COALESCE(MAX(id), 0) AS id FROM audit_log").get()!.id;
  }
  projectRemovedSince(id: string, auditPosition: number) {
    // A matching project row may belong to a new registration after an asynchronous operation.
    return !!this.db.query("SELECT 1 FROM audit_log WHERE id>? AND action='project.remove' AND detail=? LIMIT 1")
      .get(auditPosition, id);
  }
  provisioningRuns(project: string) {
    return this.db.query<ProvisioningRun, [string]>(`${provisioningSelect} WHERE project_id=? ORDER BY rowid DESC`).all(project);
  }
  latestProvisioning(project: string) {
    return this.db.query<ProvisioningRun, [string]>(`${provisioningSelect} WHERE project_id=? ORDER BY rowid DESC LIMIT 1`).get(project);
  }
  projectLaneBindings() {
    return this.projects().flatMap(project => {
      const run = this.latestProvisioning(project.id);
      if (!run || run.manifestHash !== manifestHash(project.manifest)) return [];
      const resources: DeploymentResources = JSON.parse(run.resources);
      return projectLanes(project.id, specFor(project)).map(({ name: lane }) =>
        ({ project, run, lane, binding: laneResources(resources, lane) }));
    });
  }
  botBindings(id: string, purpose?: unknown) {
    const matches = (bot?: PersistentBot | null) => !!bot && ("id" in bot ? bot.id === id : matchesBotOffer({ id, purpose }, bot));
    return {
      atlas: matches(this.atlasStatus()?.bot),
      lanes: this.projectLaneBindings().filter(({ binding, run }) => matches(binding.bot) ||
        (binding.adoption?.botId === id && run.state === "provisioning" && processRunning(run.owner))),
    };
  }
  hasEarlierDeployment(project: string) {
    return this.db.query<{ present: number }, [string]>("SELECT 1 AS present FROM provisioning_runs WHERE project_id=? LIMIT 1 OFFSET 1").get(project) !== null;
  }
  beginDeployment(project: Project, checkout?: Checkout, expected?: ProvisioningRun) {
    return this.db.transaction(() => {
      const current = this.project(project.id);
      if (!current || current.registrationId !== project.registrationId) {
        throw new Error(`Project ${project.id} registration changed before deployment started`);
      }
      if (current.manifest !== project.manifest) throw new Error("Manifest changed before deployment started");
      if (current.state === "paused" || current.state === "archived") throw new Error(`Cannot deploy ${current.state} project ${project.id}`);
      const hash = manifestHash(project.manifest);
      const latest = this.latestProvisioning(project.id);
      const resources: DeploymentResources = latest ? JSON.parse(latest.resources) : {};
      if (expected && (latest?.id !== expected.id || latest.resources !== expected.resources)) throw new Error("The project offers have changed");
      const replacement = checkout && resources.repoPath === checkout.path && resources.checkoutIdentity &&
        resources.checkoutIdentity !== checkout.identity;
      if (resources.repoPath && checkout && resources.repoPath !== checkout.path) throw new Error("Deployment uses a different checkout");
      const resume = !replacement && latest?.manifestHash === hash;
      const lanes = projectLanes(project.id, specFor(project));
      const ready = lanes.filter(({ name }) => activeLane(laneResources(resources, name))).length;
      // Reconciliation can record a superseded card's result on an active deployment.
      if (!expected && resume && current.state === "active" && latest.state === "active" && ready === lanes.length) {
        return { run: latest, unchanged: true };
      }
      if (latest?.state === "provisioning" && processRunning(latest.owner)) throw new Error(`Project ${project.id} is already provisioning`);
      if (replacement && latest?.state !== "active") throw new Error("Deployment checkout was replaced while awaiting acceptance");
      if (!resume && current.state === "active") this.assertNoStartingOperation(current);
      const id = resume ? latest.id : crypto.randomUUID();
      const state = "provisioning", owner = process.pid, updatedAt = new Date().toISOString();
      if (resume) {
        for (const lane of [resources, ...Object.values(resources.lanes ?? {})]) delete lane.adoption;
        if (checkout) {
          resources.repoPath = checkout.path;
          resources.checkoutIdentity = checkout.identity;
        }
        this.db.query("UPDATE provisioning_runs SET state=?, resources=?, error=NULL, owner=?, updated_at=? WHERE id=?")
          .run(state, JSON.stringify(resources), owner, updatedAt, id);
      } else {
        // Existing deployments keep their saved key, including the absence of a key on older setups.
        const checkoutKey = !latest ? manifestHash(current.registrationId).slice(0, 16)
          : replacement ? deploymentGenerationKey(id, resources.checkoutKey) : resources.checkoutKey;
        const initial = { repoPath: checkout?.path, checkoutIdentity: checkout?.identity, checkoutKey };
        this.db.query(`INSERT INTO provisioning_runs (${deploymentColumns}) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`)
          .run(id, project.id, hash, state, JSON.stringify(initial), owner, updatedAt);
        if (latest) this.retireQueuedWorkers(project.id, initial);
      }
      if (!resume || !ready) this.db.query("UPDATE projects SET state='provisioning' WHERE id=?").run(project.id);
      this.audit("project.deploy.start", id);
      return { run: this.latestProvisioning(project.id)!, unchanged: false };
    }).immediate();
  }
  saveProvisioning(run: ProvisioningRun, resources: DeploymentResources, state: ProvisioningRun["state"] = "provisioning", error?: string, hasActiveLane = false) {
    return this.db.transaction(() => {
      const ids = new Set<string>();
      for (const [lane, { bot, adoption }] of Object.entries({ ...resources.lanes, default: resources })) {
        const id = bot && "id" in bot ? bot.id : adoption?.botId;
        if (!id) continue;
        const { atlas, lanes } = this.botBindings(id);
        if (atlas || ids.has(id) || lanes.some(slot => slot.project.id !== run.projectId || slot.lane !== lane)) {
          throw new Error(`Orca bot ${id} is already bound elsewhere`);
        }
        ids.add(id);
      }
      const result = this.db.query("UPDATE provisioning_runs SET resources=?, state=?, error=?, updated_at=? WHERE id=? AND state='provisioning' AND owner=?")
        .run(JSON.stringify(resources), state, error ?? null, new Date().toISOString(), run.id, process.pid);
      if (!result.changes) throw new Error("Provisioning run is no longer in progress");
      if (state !== "provisioning") {
        this.db.query("UPDATE projects SET state=? WHERE id=?").run(hasActiveLane ? "active" : state, run.projectId);
        this.audit(`project.deploy.${state}`, run.id);
      }
      return this.latestProvisioning(run.projectId)!;
    }).immediate();
  }
  private atlasRow() {
    return this.db.query<AtlasRow, []>("SELECT state, mcp_url AS mcpUrl, bot, error, owner, chat, handoff_at AS handoffAt FROM atlas_deployment WHERE singleton=1").get();
  }
  atlasStatus(): AtlasDeployment | null {
    const row = this.atlasRow();
    if (!row) return null;
    const { state, mcpUrl, bot, error, chat, handoffAt } = row;
    return { state, mcpUrl, bot: bot === null ? null : JSON.parse(bot), error, chat, handoffAt };
  }
  activeAtlas() {
    const atlas = this.atlasStatus();
    if (atlas?.state !== "active" || atlas.bot?.state !== "active") return null;
    return { ...atlas, bot: atlas.bot };
  }
  claimAtlasHandoff(mcpUrl: string, chat: string, now: number) {
    return this.db.transaction(() => {
      const row = this.atlasRow();
      if (row?.state === "provisioning" && row.owner !== null && processRunning(row.owner)) return false;
      const current = this.atlasStatus();
      if (current?.state === "active" || (current?.handoffAt ?? -Infinity) > now - offerWaitMs ||
          (current?.bot?.offer?.offeredAt ?? -Infinity) > now - offerWaitMs) return false;
      this.db.query(`INSERT INTO atlas_deployment (singleton, state, mcp_url, chat, handoff_at)
        VALUES (1, 'awaiting_owner_acceptance', ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET chat=excluded.chat, handoff_at=excluded.handoff_at`).run(mcpUrl, chat, now);
      return true;
    }).immediate();
  }
  beginAtlasDeployment(mcpUrl: string, acceptedOffer?: string): AtlasDeployment {
    return this.db.transaction(() => {
      const current = this.atlasRow();
      if (current?.state === "active") return this.atlasStatus()!;
      if (acceptedOffer && this.atlasStatus()?.bot?.offer?.purpose !== acceptedOffer) throw new Error("The Atlas offer has changed");
      if (current?.state === "provisioning" && current.owner !== null && processRunning(current.owner)) throw new Error("Atlas is already provisioning");
      this.db.query(`INSERT INTO atlas_deployment (singleton, state, mcp_url, owner) VALUES (1, 'provisioning', ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET state='provisioning', error=NULL, owner=excluded.owner`).run(mcpUrl, process.pid);
      this.audit("atlas.deploy.start", "Atlas");
      return this.atlasStatus()!;
    }).immediate();
  }
  saveAtlasDeployment(bot: PersistentBot | undefined, state: ProvisioningRun["state"] = "provisioning", error?: string) {
    return this.db.transaction(() => {
      if (bot && "id" in bot && this.botBindings(bot.id).lanes.length) throw new Error(`Orca bot ${bot.id} is already bound to a project lane`);
      const result = this.db.query("UPDATE atlas_deployment SET bot=?, state=?, error=?, owner=? WHERE singleton=1 AND state='provisioning' AND owner=?")
        .run(bot ? JSON.stringify(bot) : null, state, error ?? null, state === "provisioning" ? process.pid : null, process.pid);
      if (!result.changes) throw new Error("Atlas provisioning is no longer in progress");
      if (state !== "provisioning") this.audit(`atlas.deploy.${state}`, "Atlas");
      return this.atlasStatus()!;
    }).immediate();
  }
  messages(project?: string): Message[] {
    const sql = "SELECT id, sender AS 'from', recipient AS 'to', subject, body, state, created_at AS createdAt, attempts FROM messages";
    return (project ? this.db.query(`${sql} WHERE sender=? OR recipient=? ORDER BY created_at, id`).all(project, project) : this.db.query(`${sql} ORDER BY created_at, id`).all()) as Message[];
  }
  send(from: string, to: string, subject: string, body: string): string {
    const id = crypto.randomUUID();
    this.db.transaction(() => {
    const source = this.project(from), target = this.project(to);
    if (!source || !target) throw new Error("Both message projects must be registered");
    if (source.state === "archived" || target.state === "archived") throw new Error("Archived projects cannot exchange messages");
    if (from !== to && (!crossProjectAllowed(source.manifest) || !crossProjectAllowed(target.manifest))) throw new Error("Cross-project messaging is forbidden by project policy");
      this.db.query("INSERT INTO messages(id, sender, recipient, subject, body, state, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)").run(id, from, to, subject, body, new Date().toISOString());
      this.audit("message.send", id);
    }).immediate();
    return id;
  }
  deliver(id: string, recipient: string) {
    return this.db.transaction(() => {
      const result = this.db.query("UPDATE messages SET attempts=attempts+1, state='delivered' WHERE id=? AND recipient=? AND attempts < 3 AND state IN ('pending', 'delivered')").run(id, recipient);
      if (!result.changes) throw new Error("Deliverable message not found for recipient");
      this.audit("message.deliver", id);
      return this.messages(recipient).find(message => message.id === id);
    }).immediate();
  }
  finishMessage(id: string, recipient: string, state: "resolved" | "expired" | "failed") {
    this.db.transaction(() => {
      const result = this.db.query("UPDATE messages SET state=? WHERE id=? AND recipient=? AND state IN ('pending', 'delivered', 'acknowledged')").run(state, id, recipient);
      if (!result.changes) throw new Error("Open message not found for recipient");
      this.audit(`message.${state}`, id);
    }).immediate();
  }
  ack(id: string, recipient: string) {
    this.db.transaction(() => {
      const result = this.db.query("UPDATE messages SET state='acknowledged' WHERE id=? AND recipient=? AND state IN ('pending', 'delivered')").run(id, recipient);
      if (!result.changes) throw new Error("Pending message not found for recipient");
      this.audit("message.ack", id);
    })();
  }
  dependency(project: string, dependsOn: string, description: string) {
    return this.db.transaction(() => {
      this.assertDependencyAllowed(project, dependsOn);
      const id = crypto.randomUUID();
      const result = this.db.query(`INSERT INTO dependencies VALUES (?, ?, ?, ?, 'open')
        ON CONFLICT(project_id, depends_on, description) DO NOTHING`).run(id, project, dependsOn, description);
      if (result.changes) {
        this.audit("dependency.create", `${project}:${dependsOn}`);
        return { id, created: true };
      }
      const existing = this.db.query<{ id: string }, [string, string, string]>(
        "SELECT id FROM dependencies WHERE project_id=? AND depends_on=? AND description=?"
      ).get(project, dependsOn, description)!;
      return { id: existing.id, created: false };
    }).immediate();
  }
  private assertDependencyAllowed(project: string, dependsOn: string) {
    if (project === dependsOn) throw new Error("A project cannot depend on itself");
    const requester = this.project(project), provider = this.project(dependsOn);
    if (!requester || !provider) throw new Error("Both dependency projects must be registered");
    if (requester.state === "archived" || provider.state === "archived") throw new Error("Archived projects cannot create dependencies");
    if (!crossProjectAllowed(requester.manifest) || !crossProjectAllowed(provider.manifest)) throw new Error("Cross-project dependencies are forbidden by project policy");
  }
  dependencies() { return this.db.query<Dependency, []>("SELECT id, project_id AS projectId, depends_on AS dependsOn, description, state FROM dependencies ORDER BY project_id, depends_on, description").all(); }
  cursor(project: string, source: string): string | undefined {
    const row = this.db.query("SELECT cursor FROM source_cursors WHERE project_id=? AND source=?").get(project, canonicalSource(source));
    if (typeof row === "object" && row !== null && "cursor" in row && typeof row.cursor === "string") return row.cursor;
    return undefined;
  }
  beginIssuePoll(project: string, source: string) {
    source = canonicalSource(source);
    return this.db.transaction(() => {
      const held = this.db.query<{ pid: number | null }, [string, string]>(`SELECT poll_pid AS pid FROM beat_schedule
        WHERE project_id=? AND source=?`).get(project, source);
      if (held?.pid != null && processRunning(held.pid)) return false;
      this.db.query(`INSERT INTO beat_schedule (project_id, source, next_at, poll_pid) VALUES (?, ?, '', ?)
        ON CONFLICT(project_id, source) DO UPDATE SET poll_pid=excluded.poll_pid`).run(project, source, process.pid);
      return true;
    }).immediate();
  }
  finishIssuePoll(project: string, source: string) {
    this.db.query("UPDATE beat_schedule SET poll_pid=NULL WHERE project_id=? AND source=? AND poll_pid=?")
      .run(project, canonicalSource(source), process.pid);
  }
  ingestIssues(project: string, source: string, issues: { sourceId: string; updatedAt: string }[], cursor: string | undefined,
    nextAt?: string) {
    source = canonicalSource(source);
    this.db.transaction(() => {
      const record = this.project(project);
      if (!record) throw new Error(`Unknown project: ${project}`);
      if (record.state === "paused" || record.state === "archived") throw new Error("Paused or archived projects cannot ingest events");
      const insert = this.db.query(`INSERT INTO events (id, project_id, source, source_id, occurred_at, received_at, payload, envelope_metadata)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, source, source_id, occurred_at) DO UPDATE SET payload=excluded.payload`);
      for (const issue of issues) {
        const metadata = githubIssueV1Metadata(project, source, issue.sourceId, issue.updatedAt);
        insert.run(crypto.randomUUID(), project, source, issue.sourceId, issue.updatedAt, new Date().toISOString(), JSON.stringify(issue), JSON.stringify(metadata));
      }
      if (cursor) this.db.query("INSERT INTO source_cursors VALUES (?, ?, ?) ON CONFLICT(project_id, source) DO UPDATE SET cursor=MAX(source_cursors.cursor, excluded.cursor)").run(project, source, cursor);
      if (nextAt) this.db.query("UPDATE beat_schedule SET next_at=? WHERE project_id=? AND source=?").run(nextAt, project, source);
      this.audit("events.ingest", `${project}:${source}:${issues.length}`);
    }).immediate();
  }
  events(project?: string): StoredEvent[] {
    const order = "ORDER BY received_at, rowid";
    const rows = project ? this.db.query<EventRow, [string]>(`${eventSelect} WHERE project_id=? ${order}`).all(project)
      : this.db.query<EventRow, []>(`${eventSelect} ${order}`).all();
    return rows.map(decodeEvent);
  }
  issueTriage({ projectId, source, sourceId }: IssueKey) {
    return this.db.query<IssueTriage, [string, string, string]>(`SELECT owner, write_attempted_at AS attemptedAt
      FROM issue_triage WHERE project_id=? AND source=? AND source_id=?`).get(projectId, source, sourceId);
  }
  private triageOwner(projectId: string) {
    return this.db.query<{ owner: number }, [string]>("SELECT owner FROM issue_triage WHERE project_id=? AND owner IS NOT NULL LIMIT 1").get(projectId)?.owner;
  }
  reapIssueTriage(projectId: string) {
    const owner = this.triageOwner(projectId);
    if (owner !== undefined && !processRunning(owner)) this.finishIssueTriage(projectId, owner);
  }
  private latestIssue({ projectId, source, sourceId }: IssueKey) {
    return this.db.query<EventRow, [string, string, string]>(`${eventSelect} WHERE project_id=? AND source=? AND source_id=?
      ORDER BY occurred_at DESC LIMIT 1`).get(projectId, source, sourceId);
  }
  private currentIssue(event: StoredEvent) {
    const latest = this.latestIssue(event);
    return latest?.id === event.id && JSON.stringify(JSON.parse(latest.payload)) === JSON.stringify(event.payload);
  }
  claimIssueTriage(project: Project, event: StoredEvent, deploymentId: string, limit: number) {
    return this.db.transaction(() => {
      if (this.dispatchError(project, deploymentId) || !this.currentIssue(event) || this.triageOwner(project.id) !== undefined || this.issueTriage(event)) return false;
      if (this.workers(project.id).filter(holdsWorkerSlot).length >= limit) return false;
      const { source, sourceId } = event;
      const task = this.db.query<{ workerId: string | null }, [string, string, string]>(`SELECT w.id AS workerId FROM task_refs t
        LEFT JOIN worker_runs w ON w.task_ref_id=t.id WHERE t.project_id=? AND t.source=? AND t.source_id=? AND t.retired=0`)
        .get(project.id, source, sourceId);
      if (task && (!task.workerId || !this.retireWorkerBeforeLaunch(task.workerId, "The issue became ambiguous before launch."))) return false;
      this.db.query("INSERT INTO issue_triage(project_id, source, source_id, owner) VALUES (?, ?, ?, ?)").run(project.id, source, sourceId, process.pid);
      return true;
    }).immediate();
  }
  markTriageWrite(project: Project, deploymentId: string, source: string, classified: GithubIssue) {
    return this.db.transaction(() => {
      if (this.dispatchError(project, deploymentId)) return false;
      const latest = this.latestIssue({ projectId: project.id, source, sourceId: classified.sourceId });
      if (!latest || !sameIssueForTriage(classified, JSON.parse(latest.payload))) return false;
      return this.db.query(`UPDATE issue_triage SET write_attempted_at=COALESCE(write_attempted_at, ?) WHERE project_id=? AND owner=?`)
        .run(Date.now(), project.id, process.pid).changes === 1;
    }).immediate();
  }
  finishIssueTriage(projectId: string, owner = process.pid) {
    this.db.transaction(() => {
      this.db.query("DELETE FROM issue_triage WHERE project_id=? AND owner=? AND write_attempted_at IS NULL").run(projectId, owner);
      this.db.query("UPDATE issue_triage SET owner=NULL WHERE project_id=? AND owner=?").run(projectId, owner);
    }).immediate();
  }
  workers(project?: string): WorkerRun[] {
    return project ? this.db.query<WorkerRun, [string]>(`${workerSelect} WHERE t.project_id=? ORDER BY w.rowid`).all(project) : this.db.query<WorkerRun, []>(`${workerSelect} ORDER BY w.rowid`).all();
  }
  private retireQueuedWorkers(project: string, resources: DeploymentResources) {
    for (const worker of this.workers(project)) {
      if (worker.state !== "queued" || laneResources(resources, worker.lane).runId === worker.runId) continue;
      this.retireWorkerBeforeLaunch(worker.id, "The lane's Run was retired before launch. Pod will route the issue again if it remains eligible.");
    }
  }
  private retireWorkerBeforeLaunch(id: string, error: string, state: "queued" | "starting" = "queued") {
    const retired = this.db.query<{ taskRefId: string }, [string, string, string]>(`UPDATE worker_runs SET state='failed', evidence=?
      WHERE id=? AND state=? AND dispatch_id IS NULL AND launch_pending=0 RETURNING task_ref_id AS taskRefId`).get(JSON.stringify({ error }), id, state);
    if (!retired) return false;
    this.db.query("UPDATE task_refs SET retired=1 WHERE id=?").run(retired.taskRefId);
    this.audit("worker.retire", id);
    return true;
  }
  private dispatchError(project: Project, deploymentId?: string) {
    const current = this.project(project.id);
    if (current?.state !== "active" || current.registrationId !== project.registrationId || current.manifest !== project.manifest) {
      return `Dispatch requires an active deployment of ${project.id}`;
    }
    if (deploymentId && this.latestProvisioning(project.id)?.id !== deploymentId) return `Deployment changed for ${project.id}`;
  }
  reserveWorker(project: Project, event: StoredEvent, runId: string, limit: number, lane = { name: "default", maxConcurrentWorkers: limit }, deploymentId?: string): { id: string; taskId: string | null; retryOf?: string } | undefined {
    return this.db.transaction(() => {
      const error = this.dispatchError(project, deploymentId);
      if (error) throw new Error(error);
      if (!this.currentIssue(event)) return;
      const workers = this.workers(project.id);
      const active = workers.filter(holdsWorkerSlot);
      const triaging = this.triageOwner(project.id) === undefined ? 0 : 1;
      if (active.length + triaging >= limit || active.filter(worker => worker.lane === lane.name).length >= lane.maxConcurrentWorkers) return;
      const queued = workers.find(worker => worker.source === event.source && worker.sourceId === event.sourceId && worker.state === "queued");
      if (queued?.runId === runId && queued.lane === lane.name) {
        this.db.query("UPDATE worker_runs SET state='starting', evidence=NULL, launch_pending=0, launch_pid=NULL, starting_at=? WHERE id=?").run(Date.now(), queued.id);
        return { id: queued.id, taskId: queued.taskId, retryOf: queued.dispatchId ?? undefined };
      }
      if (queued && !this.retireWorkerBeforeLaunch(queued.id, "The issue changed lanes before launch.")) return;
      const ref = crypto.randomUUID(), id = crypto.randomUUID();
      const inserted = this.db.query(`INSERT INTO task_refs(id, project_id, event_id, source, source_id)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id, source, source_id) WHERE retired=0 DO NOTHING`)
        .run(ref, project.id, event.id, event.source, event.sourceId);
      if (!inserted.changes) return;
      this.db.query("INSERT INTO worker_runs(id, task_ref_id, run_id, state, starting_at, lane) VALUES (?, ?, ?, 'starting', ?, ?)").run(id, ref, runId, Date.now(), lane.name);
      this.audit("worker.reserve", id);
      return { id, taskId: null };
    }).immediate();
  }
  expireStartingWorkers(now: Date) {
    const beforeLaunch = JSON.stringify({ error: "Worker startup timed out before launch." });
    const uncertain = JSON.stringify({ error: "Orca startup receipt timed out. The worker slot is held until the dispatch outcome is known." });
    const hasTask = "task_ref_id IN (SELECT id FROM task_refs WHERE task_id IS NOT NULL)";
    const mayHaveLaunched = `(dispatch_id IS NOT NULL OR (launch_pending=1 AND ${hasTask}))`;
    this.db.query(`UPDATE worker_runs SET
      state=CASE WHEN ${mayHaveLaunched} THEN 'unknown' ELSE 'failed' END,
      evidence=CASE WHEN ${mayHaveLaunched} THEN ? ELSE ? END,
      launch_pending=CASE WHEN ${mayHaveLaunched} THEN 1 ELSE 0 END,
      launch_pid=CASE WHEN ${mayHaveLaunched} THEN launch_pid END
      WHERE (state='starting' AND (starting_at IS NULL OR starting_at <= ?))
         OR (state='unknown' AND dispatch_id IS NULL AND NOT (${hasTask}))`).run(uncertain, beforeLaunch, now.getTime() - startupTimeoutMs);
  }
  releaseWorker(id: string) {
    return this.db.transaction(() => {
      const worker = this.db.query<WorkerRun, [string]>(`${workerSelect} WHERE w.id=?`).get(id);
      if (!worker) throw new Error(`Unknown worker: ${id}`);
      if (worker.dispatchId !== null) throw new Error("Cannot release a worker with a recorded Dispatch ID");
      if (hasWorkerCompletion(worker)) throw new Error("Cannot release a worker with completion evidence");
      if (!startupTimedOut(worker, Date.now())) throw new Error("Only an unknown worker whose startup timed out can be released");
      if (launchSenderRunning(worker)) throw new Error(`Dispatcher PID ${worker.launchPid} is still running. The launch may still be in progress.`);
      const evidence = { error: "released by owner" };
      this.db.query("UPDATE worker_runs SET state='failed', launch_pending=0, launch_pid=NULL, lookup_error=NULL, evidence=? WHERE id=?")
        .run(JSON.stringify(evidence), id);
      this.audit("worker.release", id);
      return { id, state: "failed", evidence };
    }).immediate();
  }
  recordNativeTask(workerId: string, taskId: string) {
    this.db.query("UPDATE task_refs SET task_id=? WHERE id=(SELECT task_ref_id FROM worker_runs WHERE id=?)").run(taskId, workerId);
  }
  private launchRouteMatches(worker: WorkerRun, project: Project, issue: GithubIssue, requireLabel: boolean) {
    const spec = specFor(project);
    if (!eligibleIssue(issue, issueTitlePrefix(spec.integrations?.github?.issueTitlePrefix))) return false;
    const route = routeIssue(projectLanes(project.id, spec), issue);
    return route.lane?.name === worker.lane && !route.conflict && (!requireLabel || !!route.explicit) &&
      !waitForTriage(this.issueTriage(worker), !!route.explicit);
  }
  private checkWorkerLaunch(id: string, live?: LiveLaunchRoute, intent?: { worktree?: string }) {
    const changed = "Issue routing changed before launch";
    const allowed = this.db.transaction(() => {
      const worker = this.db.query<WorkerRun, [string]>(`${workerSelect} WHERE w.id=? AND w.state='starting' AND w.launch_pending=0`).get(id);
      if (!worker) throw new Error("Worker reservation expired before launch");
      if (live) {
        const project = this.project(worker.projectId);
        const latest = this.latestIssue(worker);
        const storedMatches = project?.state === "active" && latest &&
          this.launchRouteMatches(worker, project, JSON.parse(latest.payload), live.requireLabel);
        if (!storedMatches || !this.launchRouteMatches(worker, project, live.issue, live.requireLabel)) {
          // Beat may have stored a correction while the GitHub read was in flight.
          if (storedMatches) this.ingestIssues(project.id, worker.source, [live.issue], undefined);
          this.retireWorkerBeforeLaunch(id, changed, "starting");
          return false;
        }
      }
      if (intent) this.db.query("UPDATE worker_runs SET launch_pending=1, launch_pid=?, worktree=? WHERE id=?").run(process.pid, intent.worktree ?? null, id);
      return true;
    }).immediate();
    if (!allowed) throw new Error(changed);
  }
  verifyWorkerLaunch(id: string, live: LiveLaunchRoute) {
    this.checkWorkerLaunch(id, live);
  }
  markWorkerLaunching(id: string, worktree?: string, live?: LiveLaunchRoute) {
    this.checkWorkerLaunch(id, live, { worktree });
    return this.db.transaction(() => {
      const allowed = this.db.query(`SELECT 1 FROM worker_runs
        WHERE id=? AND launch_pid=? AND launch_pending=1 AND state IN ('starting', 'unknown')`).get(id, process.pid);
      if (!allowed) throw new Error("Worker reservation was released before launch");
    }).immediate;
  }
  failWorkerStart(id: string, error: string, retryable: boolean, commandDidNotStart: boolean) {
    this.db.transaction(() => {
      const result = this.db.query<{ state: WorkerRun["state"] }, [boolean, boolean, boolean, boolean, string, string, boolean]>(`UPDATE worker_runs SET
        state=CASE WHEN launch_pending=1 AND NOT ? THEN 'unknown' WHEN ? THEN 'queued' ELSE 'failed' END,
        launch_pending=CASE WHEN ? THEN 0 ELSE launch_pending END,
        launch_pid=CASE WHEN NOT ? THEN launch_pid END, evidence=?
        WHERE id=? AND (state='starting' OR (state='unknown' AND launch_pending=1 AND ?)) RETURNING state`)
        .get(commandDidNotStart, retryable, commandDidNotStart, commandDidNotStart, JSON.stringify({ error }), id, commandDidNotStart);
      if (result) this.audit(`worker.${result.state}`, id);
    }).immediate();
  }
  startWorker(id: string, dispatchId: string, worktree: string | null) {
    this.db.transaction(() => {
      const result = this.db.query(`UPDATE worker_runs SET dispatch_id=?, worktree=COALESCE(?, worktree), launch_pending=0, launch_pid=NULL, lookup_error=NULL,
        state=CASE WHEN state IN ('succeeded', 'failed') THEN state ELSE 'running' END,
        evidence=CASE WHEN state IN ('succeeded', 'failed') THEN evidence END
        WHERE id=? AND (state='starting' OR (launch_pending=1 AND state IN ('unknown', 'succeeded', 'failed')))`).run(dispatchId, worktree, id);
      if (!result.changes) {
        const recorded = this.db.query("SELECT 1 FROM worker_runs WHERE id=? AND dispatch_id=?").get(id, dispatchId);
        if (recorded) return;
        throw new Error("Cannot record the Orca receipt for this reservation");
      }
      this.audit("worker.dispatch", id);
    }).immediate();
  }
  recordWorkerLookup(worker: WorkerRun, error: string | null) {
    this.db.query(`UPDATE worker_runs SET lookup_error=?
      WHERE id=? AND dispatch_id IS ? AND state IN ('running', 'unknown') AND lookup_error IS NOT ?`)
      .run(error, worker.id, worker.dispatchId, error);
  }
  settleWorker(id: string, state: "succeeded" | "failed", evidence: unknown) {
    this.db.transaction(() => {
      const result = this.db.query("UPDATE worker_runs SET state=?, evidence=?, lookup_error=NULL WHERE id=? AND state IN ('starting', 'running', 'unknown')").run(state, JSON.stringify(evidence), id);
      if (result.changes) this.audit(`worker.${state}`, id);
    }).immediate();
  }
  auditLog() { return this.db.query("SELECT id, timestamp, action, detail FROM audit_log ORDER BY id").all(); }
  resolveDependency(id: string, provider?: string) {
    this.db.transaction(() => {
      if (provider !== undefined) {
        const dependency = this.db.query<{ projectId: string }, [string, string]>(
          "SELECT project_id AS projectId FROM dependencies WHERE id=? AND depends_on=? AND state='open'"
        ).get(id, provider);
        if (!dependency) throw new Error("Open dependency not found");
        this.assertDependencyAllowed(dependency.projectId, provider);
      }
      const result = this.db.query("UPDATE dependencies SET state='resolved' WHERE id=? AND state='open'").run(id);
      if (!result.changes) throw new Error("Open dependency not found");
      this.audit("dependency.resolve", id);
    }).immediate();
  }
}
function crossProjectAllowed(manifest: string): boolean {
  const value: unknown = JSON.parse(manifest);
  return typeof value === "object" && value !== null && "spec" in value && typeof value.spec === "object" && value.spec !== null && "policies" in value.spec && typeof value.spec.policies === "object" && value.spec.policies !== null && "allowCrossProjectAccess" in value.spec.policies && value.spec.policies.allowCrossProjectAccess === true;
}
