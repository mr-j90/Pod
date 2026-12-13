import { createECDH, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { verifyApprovalSignature } from "../../src/approvals";

export function testSigner(keyId = 1) {
  const pair = createECDH("prime256v1");
  const scalar = Buffer.alloc(32);
  scalar[31] = keyId;
  pair.setPrivateKey(scalar);
  const point = pair.getPublicKey();
  const privateKey = createPrivateKey({ format: "jwk", key: {
    kty: "EC", crv: "P-256", d: scalar.toString("base64url"),
    x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url"),
  } });
  const publicKey = createPublicKey(privateKey);
  return {
    sign: (payload: string) => sign("sha256", Buffer.from(payload), privateKey).toString("base64"),
    verify: (payload: string, signature: string) => verifyApprovalSignature(publicKey, payload, signature),
    publicKey,
  };
}
