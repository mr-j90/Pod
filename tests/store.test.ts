import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Project } from "../src/store";

const project = (id: string, allow = true): Project => ({ id, name: id, state: "draft", manifest: JSON.stringify({ spec: { policies: { allowCrossProjectAccess: allow } } }) });
describe("local coordination", () => {
  test("upgrade merges GitHub case aliases and preserves historical issue reservations", () => {
    const dir = mkdtempSync(join(tmpdir(), "pod-case-migration-"));
    const path = join(dir, "state.sqlite");
    const record = { ...project("one"), state: "active" as const };
    const canonical = "github:fixture/project", alias = "github:Fixture/Project";
    const updatedAt = "2026-01-01T00:00:00.000Z", latest = "2026-01-02T00:00:00.000Z";
    const issue = { sourceId: "123", number: 123, title: "Issue", state: "open", updatedAt };
    let store = new Store(path);
    try {
      store.register(record);
      store.ingestIssues(record.id, canonical, [issue], updatedAt);
      const [event] = store.events(record.id);
      const worker = store.reserveWorker(record, event, "run-live", 1)!;
      store.recordNativeTask(worker.id, "task-live");
      store.startWorker(worker.id, "dispatch-live", null);
      store.db.query(`INSERT INTO events (id, project_id, source, source_id, occurred_at, received_at, payload)
        VALUES ('alias-event', ?, ?, '123', ?, '9999', ?)`).run(record.id, alias, updatedAt, JSON.stringify({ ...issue, labels: ["api"] }));
      store.db.query(`INSERT INTO task_refs (id, project_id, event_id, source, source_id, task_id)
        VALUES ('alias-ref', ?, 'alias-event', ?, '123', 'task-alias')`).run(record.id, alias);
      store.db.exec("INSERT INTO worker_runs (id, task_ref_id, run_id, state) VALUES ('alias-worker', 'alias-ref', 'run-alias', 'queued')");
      store.db.query("INSERT INTO source_cursors VALUES (?, ?, ?)").run(record.id, alias, latest);
      store.db.exec("CREATE TABLE IF NOT EXISTS beat_schedule (project_id TEXT, source TEXT, next_at TEXT, PRIMARY KEY(project_id, source))");
      const schedule = store.db.query("INSERT INTO beat_schedule(project_id, source, next_at) VALUES (?, ?, ?)");
      schedule.run(record.id, canonical, updatedAt);
      schedule.run(record.id, alias, latest);
      store.db.exec("PRAGMA user_version=0");
      store.close();
      store = new Store(path, { migrate: true });

      expect(store.events(record.id)).toEqual([expect.objectContaining({
        id: event.id, source: canonical, correlationId: JSON.stringify([record.id, canonical, "123"]),
        payload: { ...issue, labels: ["api"] },
      })]);
      expect(store.workers(record.id)).toEqual([
        expect.objectContaining({ id: worker.id, source: canonical, eventId: event.id, dispatchId: "dispatch-live", state: "running" }),
        expect.objectContaining({ id: "alias-worker", source: canonical, eventId: event.id, taskId: "task-alias", state: "failed" }),
      ]);
      expect(store.cursor(record.id, alias)).toBe(latest);
      expect(store.db.query("SELECT source, next_at AS nextAt FROM beat_schedule").all()).toEqual([{ source: canonical, nextAt: latest }]);
      expect(store.reserveWorker(record, store.events(record.id)[0], "other-run", 2)).toBeUndefined();
      expect(store.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("reconciliation, policy, messages and dependencies survive a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "pod-test-"));
    try {
      let store = new Store(join(dir, "state.sqlite"));
      store.register(project("one")); store.register(project("one")); store.register(project("two")); store.register(project("closed", false));
      expect(store.projects()).toHaveLength(3);
      expect(() => store.send("one", "closed", "test", "test")).toThrow("forbidden");
      const id = store.send("one", "two", "hello", "body");
      store.dependency("one", "two", "deliver"); store.dependency("one", "two", "deliver");
      expect(store.dependencies()).toHaveLength(1);
      store.close(); store = new Store(join(dir, "state.sqlite"));
      expect(store.messages("two")[0]?.state).toBe("pending");
      expect(() => store.ack(id, "one")).toThrow();
      expect(() => store.deliver(id, "one")).toThrow();
      expect(store.deliver(id, "two")?.attempts).toBe(1);
      store.close(); store = new Store(join(dir, "state.sqlite"));
      expect(store.messages("two")[0]?.state).toBe("delivered");
      store.ack(id, "two"); expect(store.messages("two")[0]?.state).toBe("acknowledged");
      const failed = store.send("one", "two", "retry", "body");
      store.deliver(failed, "two"); store.deliver(failed, "two");
      expect(store.deliver(failed, "two")?.state).toBe("delivered");
      expect(() => store.deliver(failed, "two")).toThrow();
      store.finishMessage(failed, "two", "failed");
      expect(store.messages("two").find(message => message.id === failed)?.state).toBe("failed");
      store.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("issue events are deduplicated with cursor in the same transaction", () => {
    const store = new Store(":memory:");
    store.register(project("one"));
    const issue = { sourceId: "42", updatedAt: "2026-01-01T00:00:00Z" };
    store.ingestIssues("one", "github:org/repo", [issue], issue.updatedAt);
    store.ingestIssues("one", "github:org/repo", [issue], issue.updatedAt);
    expect(store.events("one")).toHaveLength(1);
    expect(store.cursor("one", "github:org/repo")).toBe(issue.updatedAt);
    store.ingestIssues("one", "github:org/repo", [], "2025-01-01T00:00:00Z");
    expect(store.cursor("one", "github:org/repo")).toBe(issue.updatedAt);
    expect(store.auditLog().length).toBeGreaterThan(0);
    store.setState("one", "archived");
    expect(() => store.ingestIssues("one", "github:org/repo", [issue], "new")).toThrow();
    expect(store.cursor("one", "github:org/repo")).toBe(issue.updatedAt);
    store.close();
  });
});
