import { describe, expect, it } from "vitest";
import { loadHttpConfig } from "./config.js";

const replicationSecret = "omega-replica-pairwise-secret-that-is-over-32-bytes";
const publicKeyPem = "-----BEGIN PUBLIC KEY-----\nY2hhbmdlLW1lLXRlc3Q=\n-----END PUBLIC KEY-----";
const certificateJson = JSON.stringify({ version: 1 });

function replicaEnv(): NodeJS.ProcessEnv {
  return {
    OMEGA_CREDENTIAL_NODE_ROLE: "replica",
    OMEGA_CREDENTIAL_CLUSTER_ID: "omega-failover-test",
    OMEGA_CREDENTIAL_NODE_ID: "edge-02",
    OMEGA_CREDENTIAL_AUTHORITY_NODE_ID: "edge-01",
    OMEGA_CREDENTIAL_REPLICATION_SECRET: replicationSecret,
    OMEGA_CREDENTIAL_AUTHORITY_EPOCH: "1"
  };
}

describe("authority failover runtime configuration", () => {
  it("defaults standalone mode to epoch zero without failover material", () => {
    const config = loadHttpConfig({});
    expect(config.replication.role).toBe("standalone");
    expect(config.replication.authorityEpoch).toBe(0);
    expect(config.replication.failoverCertificate).toBeUndefined();
    expect(config.replication.failoverPublicKey).toBeUndefined();
  });

  it("loads a signed transition certificate and its public verification key", () => {
    const config = loadHttpConfig({
      ...replicaEnv(),
      OMEGA_CREDENTIAL_FAILOVER_CERT_JSON: certificateJson,
      OMEGA_CREDENTIAL_FAILOVER_PUBLIC_KEY: publicKeyPem
    });
    expect(config.replication.authorityEpoch).toBe(1);
    expect(config.replication.failoverCertificate).toEqual({ version: 1 });
    expect(config.replication.failoverPublicKey).toBe(publicKeyPem);
  });

  it("allows the public key to remain after the one-time certificate is removed", () => {
    const config = loadHttpConfig({
      ...replicaEnv(),
      OMEGA_CREDENTIAL_FAILOVER_PUBLIC_KEY: publicKeyPem
    });
    expect(config.replication.failoverCertificate).toBeUndefined();
    expect(config.replication.failoverPublicKey).toBe(publicKeyPem);
  });

  it("rejects a certificate without its public verification key", () => {
    expect(() => loadHttpConfig({
      ...replicaEnv(),
      OMEGA_CREDENTIAL_FAILOVER_CERT_JSON: certificateJson
    })).toThrow(/PUBLIC_KEY is required/);
  });

  it("rejects malformed, oversized or non-object certificate JSON", () => {
    expect(() => loadHttpConfig({
      ...replicaEnv(),
      OMEGA_CREDENTIAL_FAILOVER_CERT_JSON: "{",
      OMEGA_CREDENTIAL_FAILOVER_PUBLIC_KEY: publicKeyPem
    })).toThrow(/not a valid JSON certificate/);

    expect(() => loadHttpConfig({
      ...replicaEnv(),
      OMEGA_CREDENTIAL_FAILOVER_CERT_JSON: JSON.stringify([]),
      OMEGA_CREDENTIAL_FAILOVER_PUBLIC_KEY: publicKeyPem
    })).toThrow(/not a valid JSON certificate/);

    expect(() => loadHttpConfig({
      ...replicaEnv(),
      OMEGA_CREDENTIAL_FAILOVER_CERT_JSON: "x".repeat(16 * 1024 + 1),
      OMEGA_CREDENTIAL_FAILOVER_PUBLIC_KEY: publicKeyPem
    })).toThrow(/exceeds 16 KiB/);
  });

  it("rejects failover material in standalone mode", () => {
    expect(() => loadHttpConfig({
      OMEGA_CREDENTIAL_FAILOVER_PUBLIC_KEY: publicKeyPem
    })).toThrow(/require authority or replica role/);
  });

  it("rejects unsafe authority epochs", () => {
    expect(() => loadHttpConfig({
      ...replicaEnv(),
      OMEGA_CREDENTIAL_AUTHORITY_EPOCH: "-1"
    })).toThrow(/Invalid integer configuration/);
    expect(() => loadHttpConfig({
      ...replicaEnv(),
      OMEGA_CREDENTIAL_AUTHORITY_EPOCH: String(Number.MAX_SAFE_INTEGER + 1)
    })).toThrow(/out of range/);
  });
});
