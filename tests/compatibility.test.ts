import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Store } from "../src/store";
import { readManifest } from "../src/core";

test("database selection preserves legacy data and honors explicit configuration", () => {
  const home = mkdtempSync(join(tmpdir(), "pod-home-"));
  const legacy = join(home, ".fleet", "fleet.sqlite");
  const current = join(home, ".pod", "pod.sqlite");
  const env = { ...process.env, HOME: home };
  delete env.POD_DB; delete env.FLEET_DB;
  const run = (extra: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [resolve("src/cli.ts"), "projects", "list"], { env: { ...env, ...extra }, encoding: "utf8" });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  };
  try {
    mkdirSync(join(home, ".fleet"));
    const store = new Store(legacy);
    store.register({ id: "legacy", name: "Legacy", manifest: "{}", state: "draft" });
    store.close();
    expect(run()[0].id).toBe("legacy");
    expect(existsSync(current)).toBe(false);
    expect(run({ FLEET_DB: join(home, "custom-fleet.sqlite") })).toEqual([]);
    expect(run({ FLEET_DB: legacy, POD_DB: join(home, "custom-pod.sqlite") })).toEqual([]);
    const newStore = new Store(current); newStore.close();
    expect(run()).toEqual([]);
    rmSync(current);
    expect(run()[0].id).toBe("legacy");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("new and legacy manifest versions are accepted", () => {
  const dir = mkdtempSync(join(tmpdir(), "pod-manifest-"));
  try {
    const manifest = readFileSync(resolve("projects/examples/example.yaml"), "utf8");
    for (const version of ["pod/v1alpha1", "fleet/v1alpha1"]) {
      const path = join(dir, "project.yaml");
      writeFileSync(path, manifest.replace(/(?:pod|fleet)\/v1alpha1/, version));
      expect(readManifest(path).id).toBeTruthy();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the event envelope is readable for rows created before its metadata was stored", () => {
  const dir = mkdtempSync(join(tmpdir(), "pod-events-"));
  const path = join(dir, "state.sqlite");
  const projectId = "legacy", source = "github:org/repo";
  const occurredAt = "2026-01-01T00:00:00.000Z", receivedAt = "2026-01-01T00:05:00.000Z";
  const payload = { sourceId: "42", number: 7, title: "Example", state: "open", url: "https://github.com/org/repo/issues/7", updatedAt: occurredAt };
  try {
    const legacy = new Database(path);
    try {
      legacy.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, manifest TEXT NOT NULL, state TEXT NOT NULL);
        CREATE TABLE events (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL,
          source_id TEXT NOT NULL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL,
          UNIQUE(project_id, source, source_id, occurred_at));`);
      legacy.query("INSERT INTO projects VALUES (?, 'Legacy', '{}', 'active')").run(projectId);
      legacy.query("INSERT INTO events VALUES ('event-42', ?, ?, ?, ?, ?, ?)").run(projectId, source, payload.sourceId, occurredAt, receivedAt, JSON.stringify(payload));
    } finally { legacy.close(); }

    const store = new Store(path);
    try {
      store.ingestIssues(projectId, source, [payload], occurredAt);
      expect(store.events()).toEqual([{
        id: "event-42", version: 1, type: "github.issue", source, projectId, sourceId: payload.sourceId,
        occurredAt, receivedAt, correlationId: JSON.stringify([projectId, source, payload.sourceId]),
        deduplicationKey: JSON.stringify([projectId, source, payload.sourceId, occurredAt]), priority: "normal", payload,
      }]);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
