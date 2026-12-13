import { expect, test } from "bun:test";
import { manifestHash, Store } from "../src/store";
import { testSigner } from "./fixtures/approval-signer";

const project = { id: "a", name: "A", state: "draft" as const, manifest: '{}' };

test("editing a project decision in SQLite cannot authorize a deployment", () => {
  const store = new Store(":memory:", testSigner());
  try {
    store.register(project);
    const id = store.requestApproval(project.id, "deploy");
    store.db.query("UPDATE approvals SET state='approved' WHERE id=?").run(id);
    expect(() => store.beginDeployment(project)).toThrow(/signature/i);
    expect(store.provisioningRuns(project.id)).toEqual([]);
  } finally { store.close(); }
});

test("project approvals bind the decision and exact manifest, including the proposed checkout", () => {
  const store = new Store(":memory:", testSigner());
  try {
    store.register(project);
    const id = store.requestApproval(project.id, "deploy", process.cwd());
    store.resolveApproval(id, "rejected");
    store.db.query("UPDATE approvals SET state='approved' WHERE id=?").run(id);
    expect(() => store.beginDeployment(project)).toThrow(/signature/i);

    const approved = store.requestApproval(project.id, "deploy", process.cwd());
    store.resolveApproval(approved, "approved");
    store.db.query("UPDATE approvals SET repo_path='/' WHERE id=?").run(approved);
    expect(() => store.beginDeployment(project)).toThrow(/signature/i);

    const revised = { ...project, manifest: '{"updated":true}' };
    store.register(revised);
    store.db.query("UPDATE approvals SET manifest_hash=?, repo_path=? WHERE id=?").run(manifestHash(revised.manifest), process.cwd(), approved);
    expect(() => store.beginDeployment(revised)).toThrow(/signature/i);
  } finally { store.close(); }
});

test("a decision signed by a different key cannot be verified", () => {
  const trusted = testSigner(), substituted = testSigner(2);
  let signedPayload = "";
  const store = new Store(":memory:", { ...trusted, sign(payload: string) { signedPayload = payload; return trusted.sign(payload); } });
  try {
    store.register(project);
    const id = store.requestApproval(project.id, "deploy");
    store.resolveApproval(id, "approved");
    const forged = substituted.sign(signedPayload);
    store.db.exec("ALTER TABLE approvals ADD COLUMN public_key TEXT");
    store.db.query("UPDATE approvals SET signature=?, public_key=? WHERE id=?")
      .run(forged, substituted.publicKey.export({ format: "pem", type: "spki" }).toString(), id);
    expect(() => store.beginDeployment(project)).toThrow(/signature/i);
  } finally { store.close(); }
});

test("a denied presence check leaves the approval pending", () => {
  const store = new Store(":memory:", { ...testSigner(), sign() { throw new Error("Authentication canceled"); } });
  try {
    store.register(project);
    const id = store.requestApproval(project.id, "deploy");
    expect(() => store.resolveApproval(id, "approved")).toThrow("Authentication canceled");
    expect(store.approvals()[0]).toMatchObject({ state: "pending" });
  } finally { store.close(); }
});

test("a decision cannot be attached to an approval edited during human confirmation", () => {
  const signer = testSigner();
  const store = new Store(":memory:", { ...signer, sign(payload) {
    store.db.query("UPDATE approvals SET repo_path='/' WHERE project_id='a'").run();
    return signer.sign(payload);
  } });
  try {
    store.register(project);
    const id = store.requestApproval(project.id, "deploy");
    expect(() => store.resolveApproval(id, "approved")).toThrow("Approval changed during confirmation");
    expect(store.approvals()[0]).toMatchObject({ state: "pending" });
  } finally { store.close(); }
});

test("Atlas requires a signed decision for its exact MCP endpoint", () => {
  const store = new Store(":memory:", testSigner());
  const url = "http://127.0.0.1:8787/mcp";
  try {
    const { approvalId } = store.beginAtlasDeployment(url);
    store.db.query("UPDATE atlas_approvals SET state='approved' WHERE id=?").run(approvalId);
    expect(() => store.beginAtlasDeployment(url)).toThrow(/signature/i);
    store.db.query("UPDATE atlas_approvals SET state='pending' WHERE id=?").run(approvalId);
    store.resolveApproval(approvalId, "approved");
    store.db.query("UPDATE atlas_deployment SET mcp_url='http://127.0.0.1:8788/mcp'").run();
    expect(() => store.beginAtlasDeployment(url)).toThrow(/signature/i);
  } finally { store.close(); }
});

test("an unchanged active project is a no-op with a legacy unsigned approval", () => {
  const store = new Store(":memory:", testSigner());
  try {
    store.register(project);
    const id = store.requestApproval(project.id, "deploy");
    store.resolveApproval(id, "approved");
    const { run } = store.beginDeployment(project);
    store.saveProvisioning(run, { runId: "run", bot: { name: "bot", id: "bot", state: "active", runId: "run" } }, "active");
    store.db.query("UPDATE approvals SET signature=NULL WHERE id=?").run(id);
    expect(store.beginDeployment(project)).toMatchObject({ unchanged: true, run: { state: "active" } });
    const revised = { ...project, manifest: '{"updated":true}' };
    store.register(revised);
    const revisedId = store.requestApproval(project.id, "deploy");
    store.db.query("UPDATE approvals SET state='approved' WHERE id=?").run(revisedId);
    expect(() => store.beginDeployment(revised)).toThrow(/signature/i);
  } finally { store.close(); }
});
