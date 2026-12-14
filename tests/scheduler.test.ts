import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pollGithubIssues } from "../src/beat";
import { defaultProject } from "../src/core";
import { Store } from "../src/store";
import { tick } from "../src/scheduler";

test("Beat persists the GitHub issue envelope and deduplicates repeated updates", async () => {
  const store = new Store(":memory:");
  const projectId = "one", source = "github:org/repo";
  store.register({ id: projectId, name: "One", state: "active", manifest: JSON.stringify({ spec: { beat: { enabled: true, pollingInterval: "5m" }, integrations: { github: { repositories: ["org/repo"] } } } }) });
  const issue = {
    id: 42, number: 7, title: "Example", body: "Issue details", state: "open", labels: [{ name: "API" }, { name: "triage" }],
    html_url: "https://github.com/org/repo/issues/7", updated_at: "2026-01-01T00:00:00Z",
  };
  const requests: URL[] = [];
  const poll: typeof pollGithubIssues = options => pollGithubIssues({ ...options, fetch: async url => {
    requests.push(url);
    return Response.json([issue]);
  } });

  try {
    expect(await tick(store, { now: new Date("2026-01-01T00:05:00Z"), poll })).toEqual([{ projectId, source, status: "polled" }]);
    const occurredAt = "2026-01-01T00:00:00.000Z";
    const payload = { sourceId: "42", number: 7, title: "Example", body: "Issue details", state: "open", labels: ["API", "triage"], url: issue.html_url, updatedAt: occurredAt };
    const events = store.events(projectId);
    expect(events).toEqual([{
      id: expect.any(String), version: 1, type: "github.issue", source, projectId, sourceId: "42",
      occurredAt, receivedAt: expect.any(String), correlationId: JSON.stringify([projectId, source, "42"]),
      deduplicationKey: JSON.stringify([projectId, source, "42", occurredAt]), priority: "normal", payload,
    }]);
    const [first] = events;
    expect(new Date(first.receivedAt).toISOString()).toBe(first.receivedAt);
    expect(requests[0]?.pathname).toBe("/repos/org/repo/issues");

    expect(await tick(store, { now: new Date("2026-01-01T00:10:00Z"), poll })).toEqual([{ projectId, source, status: "polled" }]);
    expect(requests[1]?.searchParams.get("since")).toBe("2025-12-31T23:59:59.000Z");
    expect(store.events(projectId)).toEqual([first]);

    issue.state = "closed";
    issue.updated_at = "2026-01-01T00:11:00Z";
    const updatedAt = "2026-01-01T00:11:00.000Z";
    expect(await tick(store, { now: new Date("2026-01-01T00:15:00Z"), poll })).toEqual([{ projectId, source, status: "polled" }]);
    const updatedEvents = store.events(projectId);
    expect(updatedEvents).toContainEqual(first);
    expect(updatedEvents.filter(event => event.id !== first.id)).toEqual([{
      ...first, id: expect.any(String), occurredAt: updatedAt, receivedAt: expect.any(String),
      deduplicationKey: JSON.stringify([projectId, source, "42", updatedAt]),
      payload: { ...payload, state: "closed", updatedAt },
    }]);
    expect(store.cursor(projectId, source)).toBe(updatedAt);
  } finally { store.close(); }
});

test("tick isolates failures, skips paused projects and catches up only when due", async () => {
  const store = new Store(":memory:");
  for (const id of ["one", "two", "paused"]) {
    store.register({ id, name: id, state: "draft", manifest: JSON.stringify({ spec: { beat: { enabled: true, pollingInterval: "5m" }, integrations: { github: { repositories: [`org/${id}`] } } } }) });
    store.db.query("UPDATE projects SET state=? WHERE id=?").run(id === "paused" ? "paused" : "active", id);
  }
  const now = new Date("2026-01-01T00:00:00Z");
  const calls: string[] = [];
  const poll: typeof import("../src/beat").pollGithubIssues = async ({ repo }) => {
    calls.push(repo); if (repo === "two") throw new Error("offline");
    return { issues: [{ sourceId: "1", number: 1, title: "Issue", state: "open", url: "https://example.com", updatedAt: now.toISOString() }], cursor: now.toISOString() };
  };
  expect((await tick(store, { now, poll })).map(x => x.status)).toEqual(["polled", "failed"]);
  expect(calls).toEqual(["one", "two"]);
  calls.length = 0;
  await tick(store, { now, poll });
  expect(calls).toEqual(["two"]);
  await tick(store, { now: new Date(now.getTime() + 300000), poll });
  expect(store.events("one")).toHaveLength(1);
  store.close();
});

test("a manual CLI poll skips a live scheduled poll and later sees a same-second correction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pod-beat-overlap-"));
  const database = join(dir, "pod.sqlite");
  const previous = new Store(database);
  previous.db.exec(`DROP TABLE beat_schedule;
    CREATE TABLE beat_schedule (project_id TEXT NOT NULL, source TEXT NOT NULL, next_at TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id, source));
    INSERT INTO beat_schedule VALUES ('repo', 'github:org/repo', '2025-12-31T00:00:00.000Z', 7);
    PRAGMA user_version = 5`);
  previous.close();
  const store = new Store(database, { migrate: true });
  const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const project = { ...defaultProject("org/repo"), state: "active" as const }, source = "github:org/repo";
  const timestamp = "2026-01-01T00:00:00.000Z";
  const issue = { sourceId: "1", number: 1, title: "[pod-e2e] Issue", state: "open" as const, updatedAt: timestamp,
    url: "https://github.com/org/repo/issues/1", labels: ["pod:lane:api"] };
  store.register(project);
  const older = tick(store, { now: new Date(timestamp), poll: async () => {
    parked.resolve();
    await resume.promise;
    return { issues: [issue], cursor: timestamp };
  } });
  async function manualPoll() {
    const manual = Bun.spawn([process.execPath, "-e", `
      import { runCli } from "./src/cli";
      globalThis.fetch = async input => {
        if (String(input).split("?")[0] !== "https://api.github.com/repos/org/repo/issues") throw new Error("Unexpected fetch");
        return Response.json([{ id: 1, number: 1, title: ${JSON.stringify(issue.title)}, state: "open",
          updated_at: ${JSON.stringify(timestamp)}, html_url: ${JSON.stringify(issue.url)}, labels: [{ name: "pod:lane:web" }] }]);
      };
      await runCli(["beat", "poll", "repo", "Org/Repo"]);
    `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, POD_DB: store.path, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([manual.exited, manual.stdout.text(), manual.stderr.text()]);
    if (code !== 0) throw new Error(stderr);
    return JSON.parse(stdout);
  }
  try {
    await Promise.race([parked.promise, older]);
    expect(store.db.query("SELECT next_at FROM beat_schedule WHERE project_id=? AND source=?").get(project.id, source))
      .toEqual({ next_at: "2025-12-31T00:00:00.000Z" });
    expect(await manualPoll()).toMatchObject({ detected: 0, skipped: "A poll is already running" });
    expect(store.events()).toEqual([]);
    resume.resolve();
    expect(await older).toEqual([{ projectId: project.id, source, status: "polled" }]);
    expect(store.events()[0]?.payload.labels).toEqual(["pod:lane:api"]);
    expect(await manualPoll()).toMatchObject({ detected: 1 });
    expect(store.events()[0]?.payload.labels).toEqual(["pod:lane:web"]);
    expect(store.cursor(project.id, source)).toBe(timestamp);
    expect(store.db.query("SELECT next_at FROM beat_schedule WHERE project_id=? AND source=?").get(project.id, source))
      .toEqual({ next_at: "2026-01-01T00:01:00.000Z" });
  } finally {
    resume.resolve();
    await older;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a poll lease can be taken over after expiry or owner exit without reviving the old poll", () => {
  const store = new Store(":memory:");
  const project = defaultProject("org/repo"), source = "github:org/repo";
  const start = new Date("2026-01-01T00:00:00.000Z");
  try {
    store.register(project);
    setSystemTime(start);
    const expired = store.beginIssuePoll(project.id, source)!;
    setSystemTime(new Date(start.getTime() + 2 * 60_000));
    const replacement = store.beginIssuePoll(project.id, source)!;
    expect(replacement.expiresAt).toBeGreaterThan(expired.expiresAt);
    expect(store.ingestIssues(project.id, source, [], start.toISOString(), { lease: expired })).toBe(false);
    store.finishIssuePoll(project.id, source, expired);
    expect(store.beginIssuePoll(project.id, source)).toBeUndefined();

    store.db.query("UPDATE beat_schedule SET poll_pid=2147483647 WHERE project_id=? AND source=?").run(project.id, source);
    const recovered = store.beginIssuePoll(project.id, source);
    expect(recovered?.pid).toBe(process.pid);
    expect(store.cursor(project.id, source)).toBeUndefined();
  } finally { setSystemTime(); store.close(); }
});
