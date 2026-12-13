import { pollGithubIssues } from "./beat";
import { pollingIntervalSeconds } from "./core";
import { Store } from "./store";

type Poller = typeof pollGithubIssues;
export async function tick(store: Store, options: { now?: Date; poll?: Poller; token?: string } = {}) {
  const now = options.now ?? new Date();
  const poll = options.poll ?? pollGithubIssues;
  store.db.exec("CREATE TABLE IF NOT EXISTS beat_schedule (project_id TEXT NOT NULL, source TEXT NOT NULL, next_at TEXT NOT NULL, PRIMARY KEY(project_id, source))");
  const results: { projectId: string; source: string; status: "polled" | "failed"; error?: string }[] = [];
  for (const project of store.projects()) {
    if (project.state !== "active") continue;
    const manifest: unknown = JSON.parse(project.manifest);
    const spec = record(record(manifest).spec), beat = record(spec.beat), github = record(record(spec.integrations).github);
    if (beat.enabled !== true || !Array.isArray(github.repositories)) continue;
    let nextAt: string;
    try { nextAt = new Date(now.getTime() + pollingIntervalSeconds(beat.pollingInterval) * 1000).toISOString(); }
    catch { results.push({ projectId: project.id, source: "configuration", status: "failed", error: "Invalid polling interval" }); continue; }
    for (const repo of github.repositories) {
      if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) { results.push({ projectId: project.id, source: "configuration", status: "failed", error: "Invalid repository" }); continue; }
      const source = `github:${repo}`;
      const row = store.db.query("SELECT next_at AS nextAt FROM beat_schedule WHERE project_id=? AND source=?").get(project.id, source);
      if (typeof row === "object" && row !== null && "nextAt" in row && typeof row.nextAt === "string" && row.nextAt > now.toISOString()) continue;
      const [owner, name] = repo.split("/");
      if (!owner || !name) continue;
      try {
        const result = await poll({ owner, repo: name, token: options.token, cursor: store.cursor(project.id, source) });
        store.ingestIssues(project.id, source, result.issues, result.cursor);
        store.db.query("INSERT INTO beat_schedule VALUES (?, ?, ?) ON CONFLICT(project_id, source) DO UPDATE SET next_at=excluded.next_at").run(project.id, source, nextAt);
        results.push({ projectId: project.id, source, status: "polled" });
      } catch (error) { results.push({ projectId: project.id, source, status: "failed", error: error instanceof Error ? error.message : String(error) }); }
    }
  }
  return results;
}
function record(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {}; }
