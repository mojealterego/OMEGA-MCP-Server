import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseClientCredentials } from "./clients.js";
import { CredentialStore } from "./credential-store.js";
import { createCredentialFailoverCertificate } from "./failover.js";

const token = "omega-failover-store-admin-token-with-at-least-32-chars";
const expiresAt = Math.floor(Date.now() / 1000) + 3600;
const credentials = parseClientCredentials(JSON.stringify([{
  clientId: "failover-admin",
  token,
  scopes: ["system.health", "credentials.manage"],
  expiresAt,
  maxConcurrentRequests: 2,
  maxRequestsPerMinute: 60
}]));

const directories: string[] = [];
const stores: CredentialStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close().catch(() => undefined)));
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe("durable authority failover", () => {
  it("does not allow a standalone store to bypass a non-zero epoch certificate", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-failover-standalone-bypass-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");
    const standalone = await CredentialStore.open(credentials, statePath);
    stores.push(standalone);
    await standalone.close();

    await expect(CredentialStore.open("", statePath, {
      role: "authority",
      clusterId: "omega-failover",
      nodeId: "edge-01",
      authorityNodeId: "edge-01",
      authorityEpoch: 1
    })).rejects.toThrow(/role mismatch/);
  });

  it("promotes a replica only when its identity and generation match the signed certificate", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-failover-store-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");
    const keys = generateKeyPairSync("ed25519");
    const privateKeyPem = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

    const replica = await CredentialStore.open("", statePath, {
      role: "replica", clusterId: "omega-failover", nodeId: "edge-01",
      authorityNodeId: "vps-authority", authorityEpoch: 0
    });
    stores.push(replica);
    await replica.applyReplicatedSnapshot(credentials, 7, 0, Math.floor(Date.now() / 1000) + 60);
    await replica.close();

    const certificate = createCredentialFailoverCertificate({
      clusterId: "omega-failover",
      previousAuthorityNodeId: "vps-authority",
      newAuthorityNodeId: "edge-01",
      previousEpoch: 0,
      newEpoch: 1,
      promotedGeneration: 7
    }, privateKeyPem);

    const promoted = await CredentialStore.open("", statePath, {
      role: "authority", clusterId: "omega-failover", nodeId: "edge-01",
      authorityNodeId: "edge-01", authorityEpoch: 1,
      failoverCertificate: certificate, failoverPublicKey: publicKeyPem
    });
    stores.push(promoted);
    expect(promoted.getRole()).toBe("authority");
    expect(promoted.getAuthorityEpoch()).toBe(1);
    expect(promoted.getGeneration()).toBe(1);
    expect(promoted.list()).toHaveLength(1);
    await promoted.close();

    const reopened = await CredentialStore.open("", statePath, {
      role: "authority", clusterId: "omega-failover", nodeId: "edge-01",
      authorityNodeId: "edge-01", authorityEpoch: 1,
      failoverCertificate: certificate, failoverPublicKey: publicKeyPem
    });
    stores.push(reopened);
    expect(reopened.getGeneration()).toBe(1);
    await reopened.close();

    await expect(CredentialStore.open("", statePath, {
      role: "replica", clusterId: "omega-failover", nodeId: "edge-01",
      authorityNodeId: "vps-authority", authorityEpoch: 0
    })).rejects.toThrow();
  });

  it("demotes the old authority and prevents its old identity from reopening", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-failover-old-leader-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");
    const keys = generateKeyPairSync("ed25519");
    const privateKeyPem = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

    const oldAuthority = await CredentialStore.open(credentials, statePath, {
      role: "authority",
      clusterId: "omega-failover",
      nodeId: "vps-authority",
      authorityNodeId: "vps-authority",
      authorityEpoch: 0
    });
    stores.push(oldAuthority);
    await oldAuthority.close();

    const certificate = createCredentialFailoverCertificate({
      clusterId: "omega-failover",
      previousAuthorityNodeId: "vps-authority",
      newAuthorityNodeId: "edge-01",
      previousEpoch: 0,
      newEpoch: 1,
      promotedGeneration: 7
    }, privateKeyPem);

    const demoted = await CredentialStore.open("", statePath, {
      role: "replica",
      clusterId: "omega-failover",
      nodeId: "vps-authority",
      authorityNodeId: "edge-01",
      authorityEpoch: 1,
      failoverCertificate: certificate,
      failoverPublicKey: publicKeyPem
    });
    stores.push(demoted);
    expect(demoted.getRole()).toBe("replica");
    expect(demoted.getAuthorityEpoch()).toBe(1);
    expect(demoted.getGeneration()).toBe(0);
    expect(demoted.list()).toHaveLength(0);
    expect(() => demoted.getCredentialsForAuthentication()).toThrow();
    await demoted.close();

    await expect(CredentialStore.open("", statePath, {
      role: "authority",
      clusterId: "omega-failover",
      nodeId: "vps-authority",
      authorityNodeId: "vps-authority",
      authorityEpoch: 0
    })).rejects.toThrow();
  });

  it("resets follower credentials on epoch adoption and rejects old epoch snapshots", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-failover-follower-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");
    const keys = generateKeyPairSync("ed25519");
    const privateKeyPem = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

    const replica = await CredentialStore.open("", statePath, {
      role: "replica", clusterId: "omega-failover", nodeId: "edge-02",
      authorityNodeId: "vps-authority", authorityEpoch: 0
    });
    stores.push(replica);
    await replica.applyReplicatedSnapshot(credentials, 7, 0, Math.floor(Date.now() / 1000) + 60);
    await replica.close();

    const certificate = createCredentialFailoverCertificate({
      clusterId: "omega-failover",
      previousAuthorityNodeId: "vps-authority",
      newAuthorityNodeId: "edge-01",
      previousEpoch: 0,
      newEpoch: 1,
      promotedGeneration: 7
    }, privateKeyPem);

    const adopted = await CredentialStore.open("", statePath, {
      role: "replica", clusterId: "omega-failover", nodeId: "edge-02",
      authorityNodeId: "edge-01", authorityEpoch: 1,
      failoverCertificate: certificate, failoverPublicKey: publicKeyPem
    });
    stores.push(adopted);
    expect(adopted.getGeneration()).toBe(0);
    expect(adopted.list()).toHaveLength(0);
    expect(() => adopted.getCredentialsForAuthentication()).toThrow();

    const lease = Math.floor(Date.now() / 1000) + 60;
    await expect(adopted.applyReplicatedSnapshot(credentials, 8, 0, lease)).rejects.toThrow(/authority epoch/);
    await adopted.applyReplicatedSnapshot(credentials, 1, 1, lease);
    expect(adopted.getCredentialsForAuthentication()).toHaveLength(1);
    await adopted.close();
  });
});
