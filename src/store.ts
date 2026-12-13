import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import type { GithubIssue } from "./beat";
import { approvalPayload, macApprovalSigner, type ApprovalDecision, type ApprovalSigner, type ApprovalSubject } from "./approvals";
import { assertApprovedCheckout, resolveCheckout, type Checkout } from "./checkout";

export type Project = { id: string; name: string; manifest: string; state: "draft" | "provisioning" | "awaiting_owner_acceptance" | "active" | "paused" | "degraded" | "archived" };
export type Message = { id: string; from: string; to: string; subject: string; body: string; state: "pending" | "delivered" | "acknowledged" | "resolved" | "expired" | "failed"; createdAt: string; attempts: number };
type Dependency = { id: string; projectId: string; dependsOn: string; description: string; state: "open" | "resolved" };
export type PersistentBot = { name: string } & (
  { state: "requesting" } | { state: "awaiting_owner_acceptance"; receipt: string } | { state: "active"; id: string }
);
export type ProjectBot = PersistentBot & { runId: string };
export type DeploymentResources = { repoId?: string; runId?: string; caller?: string; bot?: ProjectBot; repoPath?: string; checkoutKey?: string };
export type ProvisioningRun = { id: string; projectId: string; manifestHash: string; approvalId: string; state: "provisioning" | "awaiting_owner_acceptance" | "active" | "degraded"; resources: string; error: string | null; owner: number; updatedAt: string };
type AtlasDeployment = { approvalId: string; state: ProvisioningRun["state"] | "awaiting_approval"; mcpUrl: string; bot: PersistentBot | null; error: string | null };
type AtlasRow = Omit<AtlasDeployment, "bot"> & { bot: string | null; owner: number | null };
type ApprovalRow = ApprovalSubject & { state: "pending" | ApprovalDecision; signature: string | null };
type EventRow = { id: string; projectId: string; source: string; sourceId: string; occurredAt: string; receivedAt: string; payload: string; envelopeMetadata: string | null };
type GithubIssueEventMetadata = { version: 1; type: "github.issue"; correlationId: string; deduplicationKey: string; priority: "normal" };
export type StoredEvent = Omit<EventRow, "payload" | "envelopeMetadata"> & GithubIssueEventMetadata & { payload: GithubIssue };
export type WorkerRun = { id: string; projectId: string; eventId: string; source: string; sourceId: string; taskId: string | null; dispatchId: string | null; runId: string; state: "queued" | "starting" | "running" | "succeeded" | "failed" | "unknown"; worktree: string | null; evidence: string | null };

export function manifestHash(manifest: string): string { return createHash("sha256").update(manifest).digest("hex"); }

export class DeploymentApprovalError extends Error {}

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

const provisioningSelect = `SELECT id, project_id AS projectId, manifest_hash AS manifestHash, approval_id AS approvalId,
  state, resources, error, owner, updated_at AS updatedAt FROM provisioning_runs`;
const approvalSelect = `SELECT id, project_id AS projectId, action, manifest_hash AS manifestHash, repo_path AS repoPath,
  NULL AS mcpUrl, checkout_identity AS checkoutIdentity, state, signature FROM approvals`;
const workerSelect = `SELECT w.id, t.project_id AS projectId, t.event_id AS eventId, t.source, t.source_id AS sourceId,
  t.task_id AS taskId, w.dispatch_id AS dispatchId, w.run_id AS runId, w.state, w.worktree, w.evidence
  FROM worker_runs w JOIN task_refs t ON t.id = w.task_ref_id`;

function defaultDatabasePath(): string {
  const current = join(homedir(), ".pod", "pod.sqlite");
  const legacy = join(homedir(), ".fleet", "fleet.sqlite");
  return process.env.POD_DB ?? process.env.FLEET_DB ?? (existsSync(current) || !existsSync(legacy) ? current : legacy);
}

export class Store {
  readonly db: Database;
  constructor(readonly path = defaultDatabasePath(), private readonly approvalSigner: ApprovalSigner = macApprovalSigner) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    this.db.transaction(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, manifest TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dependencies (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), depends_on TEXT NOT NULL REFERENCES projects(id), description TEXT NOT NULL, state TEXT NOT NULL, UNIQUE(project_id, depends_on, description));
      CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL, source_id TEXT NOT NULL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(project_id, source, source_id, occurred_at));
      CREATE TABLE IF NOT EXISTS source_cursors (project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL, cursor TEXT NOT NULL, PRIMARY KEY(project_id, source));
      CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), action TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, manifest_hash TEXT);
      CREATE TABLE IF NOT EXISTS provisioning_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), manifest_hash TEXT NOT NULL, approval_id TEXT NOT NULL REFERENCES approvals(id), state TEXT NOT NULL, resources TEXT NOT NULL, error TEXT, owner INTEGER NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS atlas_approvals (id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS atlas_deployment (singleton INTEGER PRIMARY KEY CHECK(singleton=1), approval_id TEXT NOT NULL REFERENCES atlas_approvals(id), state TEXT NOT NULL, mcp_url TEXT NOT NULL, bot TEXT, error TEXT, owner INTEGER);
      CREATE TABLE IF NOT EXISTS task_refs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), event_id TEXT NOT NULL REFERENCES events(id), source TEXT NOT NULL, source_id TEXT NOT NULL, task_id TEXT UNIQUE, UNIQUE(project_id, source, source_id));
      CREATE TABLE IF NOT EXISTS worker_runs (id TEXT PRIMARY KEY, task_ref_id TEXT NOT NULL UNIQUE REFERENCES task_refs(id), run_id TEXT NOT NULL, dispatch_id TEXT UNIQUE, state TEXT NOT NULL, worktree TEXT, evidence TEXT);`);
      const columns = (table: string) => this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(column => column.name);
      if (!columns("messages").includes("attempts")) this.db.exec("ALTER TABLE messages ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
      if (!columns("approvals").includes("manifest_hash")) this.db.exec("ALTER TABLE approvals ADD COLUMN manifest_hash TEXT");
      if (!columns("approvals").includes("repo_path")) this.db.exec("ALTER TABLE approvals ADD COLUMN repo_path TEXT");
      if (!columns("approvals").includes("checkout_identity")) this.db.exec("ALTER TABLE approvals ADD COLUMN checkout_identity TEXT");
      if (!columns("approvals").includes("signature")) this.db.exec("ALTER TABLE approvals ADD COLUMN signature TEXT");
      if (!columns("atlas_approvals").includes("signature")) this.db.exec("ALTER TABLE atlas_approvals ADD COLUMN signature TEXT");
      if (!columns("events").includes("envelope_metadata")) this.db.exec("ALTER TABLE events ADD COLUMN envelope_metadata TEXT");
    }).immediate();
  }
  close() { this.db.close(); }
  audit(action: string, detail: string) { this.db.query("INSERT INTO audit_log(timestamp, action, detail) VALUES (?, ?, ?)").run(new Date().toISOString(), action, detail); }
  projects(): Project[] { return this.db.query("SELECT id, name, manifest, state FROM projects ORDER BY id").all() as Project[]; }
  project(id: string): Project | null { return this.db.query("SELECT id, name, manifest, state FROM projects WHERE id = ?").get(id) as Project | null; }
  register(project: Project) {
    this.db.transaction(() => {
      const old = this.project(project.id);
      if (old?.state === "archived") throw new Error("Archived projects cannot be redeployed");
      if (old && old.manifest !== project.manifest) this.assertNoStartingOperation(old);
      this.db.query(`INSERT INTO projects(id, name, manifest, state) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, manifest=excluded.manifest, state=CASE WHEN projects.manifest=excluded.manifest THEN projects.state ELSE 'draft' END`).run(project.id, project.name, project.manifest, project.state);
      this.audit("project.register", project.id);
    }).immediate();
  }
  propose(project: Project, checkout: Checkout) {
    return this.db.transaction(() => {
      const existing = this.project(project.id);
      if (existing && existing.state !== "draft") throw new Error(`Project ${project.id} is already ${existing.state}`);
      this.register(project);
      return this.requestApproval(project.id, "deploy", checkout);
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
    if (project.state === "provisioning" || this.workers(project.id).some(worker => worker.state === "starting")) throw new Error(`Project ${project.id} has an operation in progress`);
  }
  provisioningRuns(project: string) {
    return this.db.query<ProvisioningRun, [string]>(`${provisioningSelect} WHERE project_id=? ORDER BY rowid DESC`).all(project);
  }
  private latestDeployApproval(projectId: string, hash: string) {
    return this.db.query<ApprovalRow, [string, string]>(`${approvalSelect}
      WHERE project_id=? AND action='deploy' AND manifest_hash=? ORDER BY rowid DESC LIMIT 1`).get(projectId, hash);
  }
  private assertApprovalSignature(approval: ApprovalRow, decision: ApprovalDecision) {
    if (!approval.signature || !this.approvalSigner.verify(approvalPayload(approval, decision), approval.signature)) {
      throw new DeploymentApprovalError(`Invalid or missing approval signature for ${approval.id}`);
    }
  }
  private approvalCheckout(approval: ApprovalRow) {
    if (!approval.repoPath || !approval.checkoutIdentity) throw new DeploymentApprovalError("Request a new deploy approval bound to a checkout");
    return { path: approval.repoPath, identity: approval.checkoutIdentity };
  }
  assertDeploymentApproval(run: ProvisioningRun) {
    const approval = this.latestDeployApproval(run.projectId, run.manifestHash);
    if (approval?.id !== run.approvalId || approval.state !== "approved") throw new DeploymentApprovalError(`Deployment approval was superseded or is no longer approved for ${run.projectId}`);
    this.assertApprovalSignature(approval, "approved");
    assertApprovedCheckout(this.approvalCheckout(approval));
  }
  beginDeployment(project: Project, requestedPath?: string): { run: ProvisioningRun; unchanged: true } | { run: ProvisioningRun; unchanged: false; approvedCheckout: Checkout } {
    const outcome = this.db.transaction(() => {
      const current = this.project(project.id);
      const hash = manifestHash(project.manifest);
      if (!current || current.manifest !== project.manifest) throw new Error("Manifest changed before deployment started");
      if (current.state === "paused" || current.state === "archived") throw new Error(`Cannot deploy ${current.state} project ${project.id}`);
      const latest = this.provisioningRuns(project.id)[0];
      const approval = this.latestDeployApproval(project.id, hash);
      const priorApproval = latest && approval && latest.approvalId !== approval.id
        ? this.db.query<ApprovalRow, [string]>(`${approvalSelect} WHERE id=?`).get(latest.approvalId) : null;
      const replacement = priorApproval?.checkoutIdentity && approval?.checkoutIdentity &&
        priorApproval.repoPath === approval.repoPath && priorApproval.checkoutIdentity !== approval.checkoutIdentity;
      const resources: DeploymentResources = latest ? JSON.parse(latest.resources) : {};
      if (!replacement && current.state === "active" && latest?.state === "active" && latest.manifestHash === hash && resources.runId && resources.bot?.state === "active" && resources.bot.runId === resources.runId) {
        if (resources.repoPath && requestedPath && realpathSync(requestedPath) !== resources.repoPath) return "Deployment checkout differs from the approved checkout";
        return { run: latest, unchanged: true as const };
      }
      const refuse = (message: string, state: string) => {
        this.audit("project.deploy.refused", JSON.stringify({ projectId: project.id, manifestHash: hash, approvalId: approval?.id, state }));
        return message;
      };
      if (!approval || approval.state !== "approved") {
        const state = approval?.state ?? "missing";
        return refuse(`Deployment requires an approved deploy request for ${project.id} and its current manifest (${state})`, state);
      }
      try { this.assertApprovalSignature(approval, "approved"); }
      catch (error) { return refuse(error instanceof Error ? error.message : "Approval verification failed", "unverified"); }
      const approvedCheckout = this.approvalCheckout(approval);
      try { assertApprovedCheckout(approvedCheckout, requestedPath); }
      catch (error) { return refuse((error as Error).message, "checkout_mismatch"); }
      if (latest?.manifestHash === hash && resources.repoPath && resources.repoPath !== approvedCheckout.path) return refuse("The existing provisioning run used a different checkout", "checkout_mismatch");
      if (current.state === "provisioning" && latest) {
        try { process.kill(latest.owner, 0); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            this.db.query("UPDATE provisioning_runs SET state='degraded', error=?, updated_at=? WHERE id=?").run("Provisioning process exited before recording its outcome", new Date().toISOString(), latest.id);
          } else { throw error; }
        }
        if (this.provisioningRuns(project.id)[0]?.state === "provisioning") throw new Error(`Project ${project.id} is already provisioning`);
      }
      const resume = !replacement && latest?.manifestHash === hash;
      const checkoutKey = replacement ? manifestHash(JSON.stringify([project.id, approvedCheckout])).slice(0, 16) : resources.checkoutKey;
      const run: ProvisioningRun = {
        id: resume ? latest.id : crypto.randomUUID(), projectId: project.id, manifestHash: hash, approvalId: approval.id,
        state: "provisioning", resources: resume ? latest.resources : JSON.stringify({ checkoutKey, bot: replacement ? undefined : resources.bot }),
        error: null, owner: process.pid, updatedAt: new Date().toISOString(),
      };
      if (resume) this.db.query("UPDATE provisioning_runs SET approval_id=?, state=?, error=NULL, owner=?, updated_at=? WHERE id=?")
        .run(run.approvalId, run.state, run.owner, run.updatedAt, run.id);
      else this.db.query("INSERT INTO provisioning_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(run.id, run.projectId, run.manifestHash, run.approvalId, run.state, run.resources, run.error, run.owner, run.updatedAt);
      this.db.query("UPDATE projects SET state='provisioning' WHERE id=?").run(project.id);
      this.audit("project.deploy.start", run.id);
      return { run, unchanged: false as const, approvedCheckout };
    }).immediate();
    if (typeof outcome === "string") throw new DeploymentApprovalError(outcome);
    return outcome;
  }
  saveProvisioning(run: ProvisioningRun, resources: DeploymentResources, state: ProvisioningRun["state"] = "provisioning", error?: string) {
    return this.db.transaction(() => {
      if (state === "active" || state === "awaiting_owner_acceptance" || (state === "provisioning" && resources.bot?.state === "requesting")) this.assertDeploymentApproval(run);
      const result = this.db.query("UPDATE provisioning_runs SET resources=?, state=?, error=?, updated_at=? WHERE id=? AND state='provisioning'")
        .run(JSON.stringify(resources), state, error ?? null, new Date().toISOString(), run.id);
      if (!result.changes) throw new Error("Provisioning run is no longer in progress");
      if (state !== "provisioning") {
        this.db.query("UPDATE projects SET state=? WHERE id=? AND state='provisioning'").run(state, run.projectId);
        this.audit(`project.deploy.${state}`, run.id);
      }
      return this.provisioningRuns(run.projectId)[0]!;
    }).immediate();
  }
  private atlasRow() {
    return this.db.query<AtlasRow, []>("SELECT approval_id AS approvalId, state, mcp_url AS mcpUrl, bot, error, owner FROM atlas_deployment WHERE singleton=1").get();
  }
  atlasStatus(): AtlasDeployment | null {
    const row = this.atlasRow();
    if (!row) return null;
    const { approvalId, state, mcpUrl, bot, error } = row;
    return { approvalId, state, mcpUrl, bot: bot === null ? null : JSON.parse(bot), error };
  }
  private atlasApproval(id: string) {
    return this.db.query<ApprovalRow, [string]>(`SELECT a.id, NULL AS projectId, 'deploy' AS action, NULL AS manifestHash,
      NULL AS repoPath, d.mcp_url AS mcpUrl, NULL AS checkoutIdentity, a.state, a.signature FROM atlas_approvals a
      JOIN atlas_deployment d ON d.approval_id=a.id WHERE a.id=?`).get(id);
  }
  private assertAtlasApproval(id: string) {
    const approval = this.atlasApproval(id);
    if (approval?.state !== "approved") throw new DeploymentApprovalError("Atlas requires an approved deployment request");
    this.assertApprovalSignature(approval, "approved");
  }
  activeAtlas() {
    return this.db.transaction(() => {
      const atlas = this.atlasStatus();
      if (atlas?.state !== "active" || atlas.bot?.state !== "active") return null;
      this.assertAtlasApproval(atlas.approvalId);
      return { ...atlas, bot: atlas.bot };
    })();
  }
  beginAtlasDeployment(mcpUrl: string): AtlasDeployment {
    return this.db.transaction(() => {
      const current = this.atlasRow();
      const approval = current && this.atlasApproval(current.approvalId);
      if (approval && approval.state !== "pending") this.assertApprovalSignature(approval, approval.state);
      if (!current || approval?.state === "rejected") {
        const id = crypto.randomUUID();
        this.db.query("INSERT INTO atlas_approvals (id, state, created_at) VALUES (?, 'pending', ?)").run(id, new Date().toISOString());
        this.db.query(`INSERT INTO atlas_deployment (singleton, approval_id, state, mcp_url) VALUES (1, ?, 'awaiting_approval', ?)
          ON CONFLICT(singleton) DO UPDATE SET approval_id=excluded.approval_id, mcp_url=excluded.mcp_url`).run(id, mcpUrl);
        this.audit("approval.request", id);
        return this.atlasStatus()!;
      }
      if (approval?.state !== "approved" || current.state === "active") return this.atlasStatus()!;
      if (current.state === "provisioning" && current.owner !== null) {
        try {
          process.kill(current.owner, 0);
          throw new Error("Atlas is already provisioning");
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      this.db.query("UPDATE atlas_deployment SET state='provisioning', error=NULL, owner=? WHERE singleton=1").run(process.pid);
      this.audit("atlas.deploy.start", current.approvalId);
      return this.atlasStatus()!;
    }).immediate();
  }
  saveAtlasDeployment(bot: PersistentBot | undefined, state: ProvisioningRun["state"] = "provisioning", error?: string) {
    return this.db.transaction(() => {
      const previous = this.atlasRow();
      if (previous?.state !== "provisioning" || previous.owner !== process.pid) throw new Error("Atlas provisioning is no longer in progress");
      if (state !== "degraded") this.assertAtlasApproval(previous.approvalId);
      this.db.query("UPDATE atlas_deployment SET bot=?, state=?, error=?, owner=? WHERE singleton=1")
        .run(bot ? JSON.stringify(bot) : null, state, error ?? null, state === "provisioning" ? process.pid : null);
      if (state !== "provisioning") this.audit(`atlas.deploy.${state}`, previous.approvalId);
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
    const row = this.db.query("SELECT cursor FROM source_cursors WHERE project_id=? AND source=?").get(project, source);
    if (typeof row === "object" && row !== null && "cursor" in row && typeof row.cursor === "string") return row.cursor;
    return undefined;
  }
  ingestIssues(project: string, source: string, issues: { sourceId: string; updatedAt: string }[], cursor: string | undefined) {
    this.db.transaction(() => {
      const record = this.project(project);
      if (!record) throw new Error(`Unknown project: ${project}`);
      if (record.state === "paused" || record.state === "archived") throw new Error("Paused or archived projects cannot ingest events");
      const insert = this.db.query(`INSERT OR IGNORE INTO events
        (id, project_id, source, source_id, occurred_at, received_at, payload, envelope_metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const issue of issues) {
        const metadata = githubIssueV1Metadata(project, source, issue.sourceId, issue.updatedAt);
        insert.run(crypto.randomUUID(), project, source, issue.sourceId, issue.updatedAt, new Date().toISOString(), JSON.stringify(issue), JSON.stringify(metadata));
      }
      if (cursor) this.db.query("INSERT INTO source_cursors VALUES (?, ?, ?) ON CONFLICT(project_id, source) DO UPDATE SET cursor=MAX(source_cursors.cursor, excluded.cursor)").run(project, source, cursor);
      this.audit("events.ingest", `${project}:${source}:${issues.length}`);
    })();
  }
  events(project?: string): StoredEvent[] {
    const sql = `SELECT id, project_id AS projectId, source, source_id AS sourceId, occurred_at AS occurredAt,
      received_at AS receivedAt, payload, envelope_metadata AS envelopeMetadata FROM events`;
    const order = "ORDER BY received_at, rowid";
    const rows = project ? this.db.query<EventRow, [string]>(`${sql} WHERE project_id=? ${order}`).all(project) : this.db.query<EventRow, []>(`${sql} ${order}`).all();
    return rows.map(({ payload, envelopeMetadata, ...event }) => {
      const metadata: GithubIssueEventMetadata = envelopeMetadata === null
        ? githubIssueV1Metadata(event.projectId, event.source, event.sourceId, event.occurredAt)
        : JSON.parse(envelopeMetadata);
      return { ...event, ...metadata, payload: JSON.parse(payload) };
    });
  }
  workers(project?: string): WorkerRun[] {
    return project ? this.db.query<WorkerRun, [string]>(`${workerSelect} WHERE t.project_id=? ORDER BY w.rowid`).all(project) : this.db.query<WorkerRun, []>(`${workerSelect} ORDER BY w.rowid`).all();
  }
  reserveWorker(project: Project, event: StoredEvent, runId: string, limit: number): { id: string; taskId: string | null; retryOf?: string } | undefined {
    return this.db.transaction(() => {
      const current = this.project(project.id);
      if (current?.state !== "active" || current.manifest !== project.manifest) throw new Error(`Dispatch requires an active deployment of ${project.id}`);
      const workers = this.workers(project.id);
      if (workers.filter(worker => ["starting", "running", "unknown"].includes(worker.state)).length >= limit) return;
      const queued = workers.find(worker => worker.source === event.source && worker.sourceId === event.sourceId && worker.state === "queued" && worker.runId === runId);
      if (queued) {
        this.db.query("UPDATE worker_runs SET state='starting', evidence=NULL WHERE id=?").run(queued.id);
        return { id: queued.id, taskId: queued.taskId, retryOf: queued.dispatchId ?? undefined };
      }
      const ref = crypto.randomUUID(), id = crypto.randomUUID();
      const inserted = this.db.query(`INSERT INTO task_refs(id, project_id, event_id, source, source_id)
        SELECT ?, project_id, id, source, source_id FROM events e WHERE id=? AND project_id=? AND NOT EXISTS (
          SELECT 1 FROM events newer WHERE newer.project_id=e.project_id AND newer.source=e.source AND newer.source_id=e.source_id AND newer.occurred_at>e.occurred_at
        ) ON CONFLICT(project_id, source, source_id) DO NOTHING`).run(ref, event.id, project.id);
      if (!inserted.changes) return;
      this.db.query("INSERT INTO worker_runs(id, task_ref_id, run_id, state) VALUES (?, ?, ?, 'starting')").run(id, ref, runId);
      this.audit("worker.reserve", id);
      return { id, taskId: null };
    }).immediate();
  }
  recordNativeTask(workerId: string, taskId: string) {
    this.db.query("UPDATE task_refs SET task_id=? WHERE id=(SELECT task_ref_id FROM worker_runs WHERE id=?)").run(taskId, workerId);
  }
  startWorker(id: string, dispatchId: string, worktree: string | null) {
    this.db.transaction(() => {
      this.db.query("UPDATE worker_runs SET dispatch_id=?, worktree=?, state='running' WHERE id=? AND state='starting'").run(dispatchId, worktree, id);
      this.audit("worker.dispatch", id);
    }).immediate();
  }
  settleWorker(id: string, state: "queued" | "succeeded" | "failed" | "unknown", evidence: unknown) {
    this.db.transaction(() => {
      const result = this.db.query("UPDATE worker_runs SET state=?, evidence=? WHERE id=? AND state IN ('starting', 'running', 'unknown')").run(state, JSON.stringify(evidence), id);
      if (result.changes) this.audit(`worker.${state}`, id);
    }).immediate();
  }
  approvals() { return this.db.query(`SELECT id, project_id AS projectId, action, state, created_at AS createdAt, manifest_hash AS manifestHash FROM approvals
    UNION ALL SELECT id, NULL, 'deploy', state, created_at, NULL FROM atlas_approvals ORDER BY createdAt, id`).all(); }
  requestApproval(project: string, action: string, requestedCheckout?: string | Checkout): string {
    const id = crypto.randomUUID();
    this.db.transaction(() => {
      const record = this.project(project);
      if (!record || record.state === "archived") throw new Error("Project must exist and not be archived");
      const checkout = action === "deploy" ? (typeof requestedCheckout === "object" ? requestedCheckout : resolveCheckout(requestedCheckout)) : null;
      if (checkout) assertApprovedCheckout(checkout);
      this.db.query("INSERT INTO approvals(id, project_id, action, state, created_at, manifest_hash, repo_path, checkout_identity) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)")
        .run(id, project, action, new Date().toISOString(), checkout ? manifestHash(record.manifest) : null, checkout?.path ?? null, checkout?.identity ?? null);
      this.audit("approval.request", id);
    }).immediate();
    return id;
  }
  private pendingApproval(id: string) {
    const approval = this.db.query<ApprovalRow, [string]>(`${approvalSelect} WHERE id=?`).get(id) ?? this.atlasApproval(id);
    if (approval?.state !== "pending") throw new Error("Pending approval not found");
    return approval;
  }
  resolveApproval(id: string, decision: ApprovalDecision) {
    const approval = this.pendingApproval(id);
    if (approval.projectId !== null && approval.action === "deploy" && decision === "approved") assertApprovedCheckout(this.approvalCheckout(approval));
    const payload = approvalPayload(approval, decision);
    const signature = this.approvalSigner.sign(payload);
    this.assertApprovalSignature({ ...approval, signature }, decision);
    this.db.transaction(() => {
      if (approvalPayload(this.pendingApproval(id), decision) !== payload) throw new Error("Approval changed during confirmation");
      const table = approval.projectId === null ? "atlas_approvals" : "approvals";
      this.db.query(`UPDATE ${table} SET state=?, signature=? WHERE id=?`).run(decision, signature, id);
      this.audit(`approval.${decision}`, id);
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
