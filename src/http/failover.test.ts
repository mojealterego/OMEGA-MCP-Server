import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createCredentialFailoverCertificate,
  verifyCredentialFailoverCertificate,
  type CredentialFailoverCurrentIdentity,
  type CredentialFailoverTargetIdentity
} from "./failover.js";

const keyPair = generateKeyPairSync("ed25519");
const privateKeyPem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKeyPem = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
const otherPair = generateKeyPairSync("ed25519");
const otherPublicKeyPem = otherPair.publicKey.export({ type: "spki", format: "pem" }).toString();
const now = 1_800_000_000;
const current: CredentialFailoverCurrentIdentity = {
  clusterId: "omega-production",
  nodeId: "edge-01",
  authorityNodeId: "vps-authority",
  authorityEpoch: 4,
  role: "replica",
  generation: 18
};

function createCertificate() {
  return createCredentialFailoverCertificate({
    clusterId: current.clusterId,
    previousAuthorityNodeId: current.authorityNodeId,
    newAuthorityNodeId: "edge-01",
    previousEpoch: current.authorityEpoch,
    newEpoch: current.authorityEpoch + 1,
    promotedGeneration: current.generation,
    issuedAt: now,
    expiresAt: now + 900,
    transitionId: "transition-omega-05"
  }, privateKeyPem, now);
}

const candidate: CredentialFailoverTargetIdentity = {
  clusterId: "omega-production",
  nodeId: "edge-01",
  authorityNodeId: "edge-01",
  authorityEpoch: 5,
  role: "authority"
};

describe("signed authority failover certificates", () => {
  it("verifies an offline Ed25519 signature for the exact replica generation", () => {
    const certificate = createCertificate();
    const verified = verifyCredentialFailoverCertificate(
      certificate, publicKeyPem, current, candidate, now
    );
    expect(verified.newEpoch).toBe(5);
    expect(verified.promotedGeneration).toBe(18);
  });

  it("never accepts a private key as the server-side verification key", () => {
    const certificate = createCertificate();
    expect(() => verifyCredentialFailoverCertificate(
      certificate, privateKeyPem, current, candidate, now
    )).toThrow(/public PEM, never private key material/);
  });

  it("rejects a modified certificate and an unrelated public key", () => {
    const certificate = createCertificate();
    expect(() => verifyCredentialFailoverCertificate({
      ...certificate,
      newEpoch: 6
    }, publicKeyPem, current, candidate, now)).toThrow(/invalid/);
    expect(() => verifyCredentialFailoverCertificate(
      certificate, otherPublicKeyPem, current, candidate, now
    )).toThrow(/signature is invalid/);
  });

  it("rejects expired, future and overlong transition certificates", () => {
    expect(() => verifyCredentialFailoverCertificate(
      createCredentialFailoverCertificate({
        clusterId: current.clusterId,
        previousAuthorityNodeId: current.authorityNodeId,
        newAuthorityNodeId: "edge-01",
        previousEpoch: 4,
        newEpoch: 5,
        promotedGeneration: 18,
        issuedAt: now - 1000,
        expiresAt: now - 1
      }, privateKeyPem, now - 1000),
      publicKeyPem, current, candidate, now
    )).toThrow(/not currently valid/);

    expect(() => createCredentialFailoverCertificate({
      clusterId: current.clusterId,
      previousAuthorityNodeId: current.authorityNodeId,
      newAuthorityNodeId: "edge-01",
      previousEpoch: 4,
      newEpoch: 5,
      promotedGeneration: 18,
      issuedAt: now,
      expiresAt: now + 3601
    }, privateKeyPem, now)).toThrow(/lifetime/);
  });

  it("requires exactly one monotonic epoch step and a distinct authority", () => {
    expect(() => createCredentialFailoverCertificate({
      clusterId: current.clusterId,
      previousAuthorityNodeId: current.authorityNodeId,
      newAuthorityNodeId: "edge-01",
      previousEpoch: 4,
      newEpoch: 6,
      promotedGeneration: 18
    }, privateKeyPem, now)).toThrow(/increase by exactly one/);

    expect(() => createCredentialFailoverCertificate({
      clusterId: current.clusterId,
      previousAuthorityNodeId: current.authorityNodeId,
      newAuthorityNodeId: current.authorityNodeId,
      previousEpoch: 4,
      newEpoch: 5,
      promotedGeneration: 18
    }, privateKeyPem, now)).toThrow(/different authority/);
  });

  it("rejects a candidate whose stored generation differs from the signed generation", () => {
    expect(() => verifyCredentialFailoverCertificate(
      createCertificate(),
      publicKeyPem,
      { ...current, generation: 17 },
      candidate,
      now
    )).toThrow(/generation does not match/);
  });

  it("allows another replica to adopt the new authority but not promote itself", () => {
    const certificate = createCertificate();
    const nextReplica: CredentialFailoverTargetIdentity = {
      clusterId: "omega-production",
      nodeId: "edge-02",
      authorityNodeId: "edge-01",
      authorityEpoch: 5,
      role: "replica"
    };
    expect(verifyCredentialFailoverCertificate(
      certificate,
      publicKeyPem,
      { ...current, nodeId: "edge-02", generation: 7 },
      nextReplica,
      now
    ).newAuthorityNodeId).toBe("edge-01");
    expect(() => verifyCredentialFailoverCertificate(
      certificate,
      publicKeyPem,
      current,
      { ...nextReplica, role: "authority" },
      now
    )).toThrow(/identities/);
  });

  it("allows the previous authority to step down as a fenced read-only replica", () => {
    const oldAuthority: CredentialFailoverCurrentIdentity = {
      clusterId: "omega-production",
      nodeId: "vps-authority",
      authorityNodeId: "vps-authority",
      authorityEpoch: 4,
      role: "authority",
      generation: 22
    };
    const demoted: CredentialFailoverTargetIdentity = {
      clusterId: "omega-production",
      nodeId: "vps-authority",
      authorityNodeId: "edge-01",
      authorityEpoch: 5,
      role: "replica"
    };
    expect(verifyCredentialFailoverCertificate(
      createCertificate(),
      publicKeyPem,
      oldAuthority,
      demoted,
      now
    ).newAuthorityNodeId).toBe("edge-01");
  });

  it("rejects replay after the stored epoch has advanced", () => {
    expect(() => verifyCredentialFailoverCertificate(
      createCertificate(),
      publicKeyPem,
      { ...current, authorityNodeId: "edge-01", authorityEpoch: 5, generation: 1 },
      { ...candidate, authorityEpoch: 6 },
      now
    )).toThrow(/identities/);
  });
});
