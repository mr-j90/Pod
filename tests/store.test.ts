import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Project } from "../src/store";
import { testSigner } from "./fixtures/approval-signer";

const project = (id: string, allow = true): Project => ({ id, name: id, state: "draft", manifest: JSON.stringify({ spec: { policies: { allowCrossProjectAccess: allow } } }) });
describe("local coordination", () => {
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
    const store = new Store(":memory:", testSigner());
    store.register(project("one"));
    const issue = { sourceId: "42", updatedAt: "2026-01-01T00:00:00Z" };
    store.ingestIssues("one", "github:org/repo", [issue], issue.updatedAt);
    store.ingestIssues("one", "github:org/repo", [issue], issue.updatedAt);
    expect(store.events("one")).toHaveLength(1);
    expect(store.cursor("one", "github:org/repo")).toBe(issue.updatedAt);
    store.ingestIssues("one", "github:org/repo", [], "2025-01-01T00:00:00Z");
    expect(store.cursor("one", "github:org/repo")).toBe(issue.updatedAt);
    const approval = store.requestApproval("one", "deploy");
    store.resolveApproval(approval, "approved");
    expect(() => store.resolveApproval(approval, "rejected")).toThrow();
    expect(store.approvals()).toHaveLength(1);
    expect(store.auditLog().length).toBeGreaterThan(0);
    store.setState("one", "archived");
    expect(() => store.ingestIssues("one", "github:org/repo", [issue], "new")).toThrow();
    expect(store.cursor("one", "github:org/repo")).toBe(issue.updatedAt);
    store.close();
  });
});
