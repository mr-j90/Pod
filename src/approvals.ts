import { spawnSync } from "node:child_process";
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export type ApprovalDecision = "approved" | "rejected";
export type ApprovalSubject = {
  id: string;
  projectId: string | null;
  action: string;
  manifestHash: string | null;
  repoPath: string | null;
  mcpUrl: string | null;
  checkoutIdentity: string | null;
};
export type ApprovalSigner = { sign(payload: string): string; verify(payload: string, signature: string): boolean };

export function approvalPayload({ id, projectId, action, manifestHash, repoPath, mcpUrl, checkoutIdentity }: ApprovalSubject, decision: ApprovalDecision) {
  return JSON.stringify({ version: "pod.approval.v1", id, projectId, action, manifestHash, repoPath, mcpUrl, decision,
    ...(checkoutIdentity === null ? {} : { checkoutIdentity }) });
}

export function verifyApprovalSignature(publicKey: KeyObject, payload: string, signature: string) {
  return signature.length <= 128 && /^[A-Za-z0-9+/]+={0,2}$/.test(signature) &&
    verify("sha256", Buffer.from(payload), publicKey, Buffer.from(signature, "base64"));
}

const installation = "/Library/Application Support/Pod";
const enrollmentFile = `${installation}/approval-key.json`;
const helper = `${installation}/pod-approval`;

function requireRootOwnedFile(file: string) {
  for (let path = file; ; path = dirname(path)) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info || (path === file ? !info.isFile() : !info.isDirectory()) || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new Error(`Install Pod's root-owned approval helper and enrolled key as described in README (${path})`);
    }
    if (path === "/") break;
  }
}

function enrollment() {
  if (process.platform !== "darwin") throw new Error("Signed Pod approvals require macOS with a Secure Enclave");
  requireRootOwnedFile(enrollmentFile);
  const { keyRef, publicKey } = JSON.parse(readFileSync(enrollmentFile, "utf8"));
  if (typeof keyRef !== "string" || typeof publicKey !== "string" || !keyRef || !publicKey) throw new Error("Invalid Pod approval key enrollment");
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("Pod approval key must be P-256");
  return { keyRef, key };
}

export const macApprovalSigner: ApprovalSigner = {
  sign(payload) {
    const { keyRef } = enrollment();
    requireRootOwnedFile(helper);
    const result = spawnSync(helper, ["sign", keyRef], { input: payload, encoding: "utf8", env: {}, timeout: 120_000 });
    if (result.status !== 0) throw new Error(result.stderr?.trim() || `Could not confirm the Pod approval with macOS${result.error ? ` (${result.error.message})` : ""}`);
    return result.stdout.trim();
  },
  verify(payload, signature) { return verifyApprovalSignature(enrollment().key, payload, signature); },
};
