import { pollGithubIssues } from "./beat";
import { githubRepository, githubSource, nextBeatPollAt } from "./core";
import { Store } from "./store";

type Poller = typeof pollGithubIssues;

export async function pollRepository(store: Store, project: string, repository: string, {
  poll = pollGithubIssues, token, nextAt,
}: { poll?: Poller; token?: string; nextAt?: string } = {}) {
  const source = githubSource(repository), [owner, repo] = repository.toLowerCase().split("/");
  const skip = (skipped: string) => ({ project, source, detected: 0, cursor: store.cursor(project, source), skipped });
  const lease = store.beginIssuePoll(project, source);
  if (!lease) return skip("A poll is already running");
  try {
    const result = await poll({ owner, repo, token, cursor: store.cursor(project, source) });
    if (!store.ingestIssues(project, source, result.issues, result.cursor, { lease, nextAt })) return skip("Another poll took over the lease");
    return { project, source, detected: result.issues.length, cursor: result.cursor };
  } finally { store.finishIssuePoll(project, source, lease); }
}

export async function tick(store: Store, options: { now?: Date; poll?: Poller; token?: string } = {}) {
  const now = options.now ?? new Date();
  const results: { projectId: string; source: string; status: "polled" | "failed" | "skipped"; error?: string }[] = [];
  for (const project of store.projects()) {
    if (project.state !== "active") continue;
    const manifest: unknown = JSON.parse(project.manifest);
    const spec = record(record(manifest).spec), beat = record(spec.beat), github = record(record(spec.integrations).github);
    if (beat.enabled !== true || !Array.isArray(github.repositories)) continue;
    let nextAt: string;
    try { nextAt = nextBeatPollAt(beat.pollingInterval, now); }
    catch { results.push({ projectId: project.id, source: "configuration", status: "failed", error: "Invalid polling interval" }); continue; }
    for (const repo of github.repositories) {
      if (!githubRepository(repo)) { results.push({ projectId: project.id, source: "configuration", status: "failed", error: "Invalid repository" }); continue; }
      const source = githubSource(repo);
      const row = store.db.query("SELECT next_at AS nextAt FROM beat_schedule WHERE project_id=? AND source=?").get(project.id, source);
      if (typeof row === "object" && row !== null && "nextAt" in row && typeof row.nextAt === "string" && row.nextAt > now.toISOString()) continue;
      try {
        const result = await pollRepository(store, project.id, repo, { poll: options.poll, token: options.token, nextAt });
        results.push({ projectId: project.id, source, status: "skipped" in result ? "skipped" : "polled" });
      } catch (error) { results.push({ projectId: project.id, source, status: "failed", error: error instanceof Error ? error.message : String(error) }); }
    }
  }
  return results;
}
function record(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {}; }
