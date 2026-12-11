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
