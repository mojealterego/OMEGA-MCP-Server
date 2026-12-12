import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseClientCredentials } from "./clients.js";
import { CredentialStore } from "./credential-store.js";
import { authorizeHttpRequest } from "./security.js";

const adminToken = "omega-bootstrap-admin-test-token-at-least-32-chars";
const clientToken = "omega-bootstrap-read-only-token-at-least-32-chars";
const expiry = Math.floor(Date.now() / 1000) + 3600;

function initialCredentials() {
  return parseClientCredentials(JSON.stringify([
    {
      clientId: "bootstrap-admin",
      token: adminToken,
      scopes: ["system.health", "runtime.read", "credentials.manage"],
      expiresAt: expiry,
      maxConcurrentRequests: 4,
      maxRequestsPerMinute: 60
    },
    {
      clientId: "read-only",
      token: clientToken,
      scopes: ["system.health", "runtime.read"],
      expiresAt: expiry,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 30
    }
  ]));
}

const directories: string[] = [];
const openStores: CredentialStore[] = [];

afterEach(async () => {
  await Promise.all(openStores.splice(0).map(store => store.close().catch(() => undefined)));
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function createStore() {
  const directory = await mkdtemp(join(tmpdir(), "omega-credential-store-"));
  directories.push(directory);
  const statePath = join(directory, "state", "clients.json");
  const store = await CredentialStore.open(initialCredentials(), statePath);
  openStores.push(store);
  return { store, statePath };
}

function authorize(store: CredentialStore, token: string): boolean {
  const result = authorizeHttpRequest({
    host: "localhost",
    authorization: "Bearer " + token
  }, {
    clients: store.getCredentials(),
    allowedHostnames: new Set(["localhost"]),
    allowedOrigins: new Set()
  });
  return result.allowed;
}

describe("durable credential store", () => {
  it("persists only token digests and can reopen after restart", async () => {
    const { store, statePath } = await createStore();
    expect(authorize(store, adminToken)).toBe(true);
    await store.close();
    await expect(access(statePath + ".lock")).rejects.toThrow();

    const persisted = await readFile(statePath, "utf8");
    const fileStat = await stat(statePath);
    const directoryStat = await stat(join(statePath, ".."));
    expect(fileStat.mode & 0o077).toBe(0);
    expect(directoryStat.mode & 0o077).toBe(0);
    expect(persisted).not.toContain(adminToken);
    expect(persisted).not.toContain(clientToken);
    expect(persisted).toContain("tokenDigest");

    const reopened = await CredentialStore.open("not valid json and intentionally stale", statePath);
    expect(authorize(reopened, adminToken)).toBe(true);
    await reopened.close();
  });

  it("rotates the bearer token atomically and invalidates the previous token", async () => {
    const { store } = await createStore();
    const rotated = await store.rotate("read-only");

    expect(rotated.token).not.toBe(clientToken);
    expect(authorize(store, clientToken)).toBe(false);
    expect(authorize(store, rotated.token)).toBe(true);
    await store.close();
  });

  it("requires a backup administrator before rotating the last active administrator", async () => {
    const { store } = await createStore();
    await expect(store.rotate("bootstrap-admin")).rejects.toThrow(/last active/);
    expect(store.getGeneration()).toBe(0);

    const backup = await store.issue({
      clientId: "backup-admin",
      scopes: ["system.health", "credentials.manage"],
      expiresInSeconds: 7200,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    });
    expect(authorize(store, backup.token)).toBe(true);
    expect(store.getGeneration()).toBe(1);

    const rotated = await store.rotate("bootstrap-admin");
    expect(authorize(store, adminToken)).toBe(false);
    expect(authorize(store, rotated.token)).toBe(true);
    expect(authorize(store, backup.token)).toBe(true);
    await store.close();
  });

  it("issues a scoped client and returns its token only from the issue result", async () => {
    const { store, statePath } = await createStore();
    const issued = await store.issue({
      clientId: "newgpt-edge",
      scopes: ["system.health", "runtime.read"],
      expiresInSeconds: 7200,
      maxConcurrentRequests: 3,
      maxRequestsPerMinute: 90
    });

    expect(authorize(store, issued.token)).toBe(true);
    expect(store.list().some(item =>
      item.clientId === "newgpt-edge" &&
      item.scopes.includes("mcp.invoke") &&
      item.scopes.includes("system.health")
    )).toBe(true);
    const persisted = await readFile(statePath, "utf8");
    expect(persisted).not.toContain(issued.token);
    await store.close();
  });

  it("revokes a client and prevents revoking the last active manager", async () => {
    const { store } = await createStore();
    await store.revoke("read-only");
    expect(authorize(store, clientToken)).toBe(false);
    await expect(store.revoke("bootstrap-admin")).rejects.toThrow(/last active/);
    await store.close();
  });

  it("increments the durable generation only after committed mutations", async () => {
    const { store } = await createStore();
    expect(store.getGeneration()).toBe(0);

    const issued = await store.issue({
      clientId: "generation-client",
      scopes: ["system.health"],
      expiresInSeconds: 1800,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    });
    expect(store.getGeneration()).toBe(1);

    await store.rotate(issued.clientId);
    expect(store.getGeneration()).toBe(2);

    await store.revoke(issued.clientId);
    expect(store.getGeneration()).toBe(3);

    await expect(store.revoke("missing-client")).rejects.toThrow(/not found/i);
    expect(store.getGeneration()).toBe(3);
    await store.close();
  });

  it("snapshots mutable issue input before queueing the mutation", async () => {
    const { store } = await createStore();
    const input = {
      clientId: "snapshot-client",
      scopes: ["system.health"] as ("system.health" | "runtime.read")[],
      expiresInSeconds: 1800,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    };

    const pending = store.issue(input);
    input.clientId = "mutated-client";
    input.scopes.push("runtime.read");
    input.expiresInSeconds = 300;

    const issued = await pending;
    const listed = store.list().find(item => item.clientId === "snapshot-client");
    expect(issued.clientId).toBe("snapshot-client");
    expect(listed?.scopes).toEqual(["mcp.invoke", "system.health"]);
    expect(issued.expiresAt - Math.floor(Date.now() / 1000)).toBeGreaterThan(1700);
    expect(store.list().some(item => item.clientId === "mutated-client")).toBe(false);
    await store.close();
  });

  it("serializes concurrent issue operations and prevents duplicate IDs", async () => {
    const { store } = await createStore();
    const input = {
      clientId: "parallel-client",
      scopes: ["system.health"] as const,
      expiresInSeconds: 7200,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    };

    const results = await Promise.allSettled([
      store.issue(input),
      store.issue(input)
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(store.list().filter(item => item.clientId === "parallel-client")).toHaveLength(1);
    await store.close();
  });

  it("starts replicas without local bootstrap credentials and applies authority snapshots", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-replica-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");
    const replica = await CredentialStore.open("", statePath, {
      role: "replica",
      clusterId: "omega-test",
      nodeId: "edge-test-01",
      authorityNodeId: "vps-test-authority"
    });
    openStores.push(replica);

    expect(replica.getRole()).toBe("replica");
    expect(() => replica.getCredentialsForAuthentication()).toThrow(/lease is absent or expired/);
    expect(() => replica.issue({
      clientId: "local-write",
      scopes: ["system.health"],
      expiresInSeconds: 1800,
      maxConcurrentRequests: 1,
      maxRequestsPerMinute: 60
    })).toThrow(/disabled on replica/);

    const credentials = initialCredentials();
    const leaseExpiresAt = Math.floor(Date.now() / 1000) + 60;
    const applied = await replica.applyReplicatedSnapshot(credentials, 0, 0, leaseExpiresAt);
    expect(applied).toBe("applied");
    expect(replica.getCredentialsForAuthentication()).toHaveLength(2);

    const refreshed = await replica.applyReplicatedSnapshot(credentials, 0, 0, leaseExpiresAt + 1);
    expect(refreshed).toBe("unchanged");
    expect(replica.getGeneration()).toBe(0);
    await replica.close();
  });

  it("rejects local bootstrap credentials on a replica store", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-replica-bootstrap-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");

    await expect(CredentialStore.open(initialCredentials(), statePath, {
      role: "replica",
      clusterId: "omega-test",
      nodeId: "edge-test-01",
      authorityNodeId: "vps-test-authority"
    })).rejects.toThrow(/cannot use local bootstrap credentials/);
  });

  it("rejects stale and conflicting authority snapshots on a replica", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-replica-conflict-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");
    const replica = await CredentialStore.open("", statePath, {
      role: "replica",
      clusterId: "omega-test",
      nodeId: "edge-test-01",
      authorityNodeId: "vps-test-authority"
    });
    openStores.push(replica);

    const now = Math.floor(Date.now() / 1000);
    const credentials = initialCredentials();
    await replica.applyReplicatedSnapshot(credentials, 0, 0, now + 60);
    await replica.applyReplicatedSnapshot(credentials, 1, 0, now + 60);

    await expect(replica.applyReplicatedSnapshot(credentials, 0, 0, now + 60))
      .rejects.toThrow(/Stale credential replication generation/);

    const conflicting = parseClientCredentials(JSON.stringify([
      {
        clientId: "bootstrap-admin",
        token: "omega-bootstrap-admin-replacement-token-over-32-chars",
        scopes: ["system.health", "runtime.read", "credentials.manage"],
        expiresAt: expiry,
        maxConcurrentRequests: 4,
        maxRequestsPerMinute: 60
      },
      {
        clientId: "read-only",
        token: clientToken,
        scopes: ["system.health", "runtime.read"],
        expiresAt: expiry,
        maxConcurrentRequests: 2,
        maxRequestsPerMinute: 30
      }
    ]));
    await expect(replica.applyReplicatedSnapshot(conflicting, 1, 0, now + 60))
      .rejects.toThrow(/generation conflict/);
    expect(replica.getGeneration()).toBe(1);
    await replica.close();
  });

  it("fails closed when a replica lease expires and persists the expiry across restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-replica-lease-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");
    const replica = await CredentialStore.open("", statePath, {
      role: "replica",
      clusterId: "omega-test",
      nodeId: "edge-test-01",
      authorityNodeId: "vps-test-authority"
    });
    openStores.push(replica);

    const now = Math.floor(Date.now() / 1000);
    await replica.applyReplicatedSnapshot(initialCredentials(), 0, 0, now + 15);
    expect(replica.getCredentialsForAuthentication(now + 14)).toHaveLength(2);
    expect(() => replica.getCredentialsForAuthentication(now + 15)).toThrow(/lease is absent or expired/);
    await replica.close();

    const reopened = await CredentialStore.open("", statePath, {
      role: "replica",
      clusterId: "omega-test",
      nodeId: "edge-test-01",
      authorityNodeId: "vps-test-authority"
    });
    openStores.push(reopened);
    expect(() => reopened.getCredentialsForAuthentication(now + 15)).toThrow(/lease is absent or expired/);
    await reopened.close();
  });

  it("rejects opening a replica's durable store under a different replica node ID", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-replica-node-id-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");
    const replicaOptions = {
      role: "replica" as const,
      clusterId: "omega-prod",
      nodeId: "edge-01",
      authorityNodeId: "vps-authority"
    };
    const replica = await CredentialStore.open("", statePath, replicaOptions);
    openStores.push(replica);
    await replica.applyReplicatedSnapshot(initialCredentials(), 0, 0, Math.floor(Date.now() / 1000) + 60);
    await replica.close();

    await expect(CredentialStore.open("", statePath, {
      ...replicaOptions,
      nodeId: "edge-02"
    })).rejects.toThrow(/identity mismatch/);
  });

  it("binds the durable store to its role and cluster identity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-store-identity-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");

    const standalone = await CredentialStore.open(initialCredentials(), statePath);
    openStores.push(standalone);
    expect(standalone.getRole()).toBe("standalone");
    await standalone.close();

    const authorityOptions = {
      role: "authority" as const,
      clusterId: "omega-prod",
      nodeId: "vps-authority",
      authorityNodeId: "vps-authority"
    };
    const authority = await CredentialStore.open(initialCredentials(), statePath, authorityOptions);
    openStores.push(authority);
    expect(authority.getRole()).toBe("authority");
    expect(authority.getGeneration()).toBe(1);
    await authority.close();

    await expect(CredentialStore.open(initialCredentials(), statePath, {
      role: "replica",
      clusterId: "omega-prod",
      nodeId: "edge-01",
      authorityNodeId: "vps-authority"
    })).rejects.toThrow(/role mismatch/);

    await expect(CredentialStore.open(initialCredentials(), statePath, {
      role: "authority",
      clusterId: "omega-staging",
      nodeId: "vps-authority",
      authorityNodeId: "vps-authority"
    })).rejects.toThrow(/identity mismatch/);

    await expect(CredentialStore.open("", statePath, {
      role: "replica",
      clusterId: "omega-prod",
      nodeId: "edge-02",
      authorityNodeId: "vps-authority"
    })).rejects.toThrow(/role mismatch/);
  });

  it("migrates legacy v1 credentials to the baseline mcp.invoke scope atomically", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-scope-migration-"));
    directories.push(directory);
    const stateDirectory = join(directory, "state");
    await mkdir(stateDirectory, { mode: 0o700 });
    const statePath = join(stateDirectory, "clients.json");

    const legacyCredentials = initialCredentials().map(credential => ({
      ...credential,
      scopes: credential.scopes.filter(scope => scope !== "mcp.invoke")
    }));
    await writeFile(statePath, JSON.stringify({
      version: 1,
      generation: 7,
      credentials: legacyCredentials
    }), { encoding: "utf8", mode: 0o600 });
    await chmod(statePath, 0o600);

    const migrated = await CredentialStore.open("", statePath);
    openStores.push(migrated);
    expect(migrated.getGeneration()).toBe(8);
    expect(migrated.list().every(credential => credential.scopes.includes("mcp.invoke"))).toBe(true);

    const persisted = JSON.parse(await readFile(statePath, "utf8")) as {
      generation: number;
      credentials: Array<{ scopes: string[] }>;
    };
    expect(persisted.generation).toBe(8);
    expect(persisted.credentials.every(credential => credential.scopes.includes("mcp.invoke"))).toBe(true);
    await migrated.close();
  });

  it("requires bootstrap JSON only when the durable state file does not exist", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-bootstrap-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");

    await expect(CredentialStore.open("", statePath)).rejects.toThrow(/OMEGA_HTTP_CLIENTS_JSON/);
    const first = await CredentialStore.open(initialCredentials(), statePath);
    openStores.push(first);
    await first.close();

    const reopenedWithoutBootstrap = await CredentialStore.open("", statePath);
    openStores.push(reopenedWithoutBootstrap);
    expect(authorize(reopenedWithoutBootstrap, adminToken)).toBe(true);
    await reopenedWithoutBootstrap.close();
  });

  it("requires an active credentials.manage bootstrap identity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-no-admin-"));
    directories.push(directory);
    const statePath = join(directory, "state", "clients.json");
    const noAdmin = parseClientCredentials(JSON.stringify([{
      clientId: "read-only",
      token: clientToken,
      scopes: ["system.health", "runtime.read"],
      expiresAt: expiry,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    }]));

    await expect(CredentialStore.open(noAdmin, statePath)).rejects.toThrow(/credentials.manage/);
    await expect(access(statePath + ".lock")).rejects.toThrow();
  });

  it("refuses a credential store directory with group or other permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-credential-insecure-dir-"));
    directories.push(directory);
    const stateDirectory = join(directory, "state");
    await mkdir(stateDirectory, { mode: 0o700 });
    await chmod(stateDirectory, 0o755);

    await expect(CredentialStore.open(
      initialCredentials(),
      join(stateDirectory, "clients.json")
    )).rejects.toThrow(/directory permissions/);
  });

  it("rejects a second writer using the same state file", async () => {
    const { store, statePath } = await createStore();
    await expect(CredentialStore.open(initialCredentials(), statePath)).rejects.toThrow();
    await store.close();
  });

  it("does not return token digests or plaintext tokens from list", async () => {
    const { store } = await createStore();
    const listed = JSON.stringify(store.list());
    expect(listed).not.toContain(adminToken);
    expect(listed).not.toContain("tokenDigest");
    await store.close();
  });
});
