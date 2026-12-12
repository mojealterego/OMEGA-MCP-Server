import { describe, expect, it } from "vitest";
import {
  createCredentialFailoverCertificate,
  verifyCredentialFailoverCertificate,
  type CredentialFailoverCurrentIdentity,
  type CredentialFailoverTargetIdentity
} from "./failover.js";

const secret = "omega-offline-recovery-secret-keep-out-of-server-env";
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
  }, secret, now);
}

const candidate: CredentialFailoverTargetIdentity = {
  clusterId: "omega-production",
  nodeId: "edge-01",
  authorityNodeId: "edge-01",
  authorityEpoch: 5,
  role: "authority"
};

describe("signed authority failover certificates", () => {
  it("verifies an offline-signed promotion for the exact replica generation", () => {
    const certificate = createCertificate();
    const verified = verifyCredentialFailoverCertificate(
      certificate, secret, current, candidate, now
    );
    expect(verified.newEpoch).toBe(5);
    expect(verified.promotedGeneration).toBe(18);
  });

  it("rejects a modified certificate and an incorrect recovery key", () => {
    const certificate = createCertificate();
    expect(() => verifyCredentialFailoverCertificate({
      ...certificate,
      newEpoch: 6
    }, secret, current, candidate, now)).toThrow(/invalid/);
    expect(() => verifyCredentialFailoverCertificate(
      certificate, "different-recovery-secret-that-is-long-enough",
      current, candidate, now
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
      }, secret, now - 1000),
      secret, current, candidate, now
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
    }, secret, now)).toThrow(/lifetime/);
  });

  it("requires exactly one monotonic epoch step and a distinct authority", () => {
    expect(() => createCredentialFailoverCertificate({
      clusterId: current.clusterId,
      previousAuthorityNodeId: current.authorityNodeId,
      newAuthorityNodeId: "edge-01",
      previousEpoch: 4,
      newEpoch: 6,
      promotedGeneration: 18
    }, secret, now)).toThrow(/increase by exactly one/);

    expect(() => createCredentialFailoverCertificate({
      clusterId: current.clusterId,
      previousAuthorityNodeId: current.authorityNodeId,
      newAuthorityNodeId: current.authorityNodeId,
      previousEpoch: 4,
      newEpoch: 5,
      promotedGeneration: 18
    }, secret, now)).toThrow(/different authority/);
  });

  it("rejects a candidate whose stored generation differs from the signed generation", () => {
    expect(() => verifyCredentialFailoverCertificate(
      createCertificate(),
      secret,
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
      secret,
      { ...current, nodeId: "edge-02", generation: 7 },
      nextReplica,
      now
    ).newAuthorityNodeId).toBe("edge-01");
    expect(() => verifyCredentialFailoverCertificate(
      certificate,
      secret,
      current,
      { ...nextReplica, role: "authority" },
      now
    )).toThrow(/identities/);
  });

  it("rejects replay after the stored epoch has advanced", () => {
    expect(() => verifyCredentialFailoverCertificate(
      createCertificate(),
      secret,
      { ...current, authorityNodeId: "edge-01", authorityEpoch: 5, generation: 1 },
      { ...candidate, authorityEpoch: 6 },
      now
    )).toThrow(/identities/);
  });
});
