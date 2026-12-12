import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryTelemetry } from "../core/telemetry.js";
import { BoundedRuntimeMetrics } from "../core/metrics.js";
import type { HttpRuntimeConfig } from "./config.js";
import { parseClientCredentials } from "./clients.js";
import { CredentialStore } from "./credential-store.js";
import {
  createCredentialReplicationHttpHandler,
  createCredentialReplicationSnapshot,
  verifyCredentialReplicationAck,
  type CredentialReplicationIdentity
} from "./replication.js";
import { configureHttpServerLimits, createProtectedHttpServer } from "./server.js";

const authoritySecret = "omega-replica-http-pairwise-secret-at-least-32-chars";
const tokenA = "omega-replica-http-admin-token-with-at-least-32-chars";
const tokenB = "omega-replica-http-reader-token-with-at-least-32-chars";
const now = Math.floor(Date.now() / 1000);

const identity: CredentialReplicationIdentity = {
  clusterId: "omega-production",
  nodeId: "edge-01",
  authorityNodeId: "vps-authority",
  authorityEpoch: 0,
  leaseSeconds: 45
};

function authorityCredentials() {
  return parseClientCredentials(JSON.stringify([
    {
      clientId: "authority-admin",
      token: tokenA,
      scopes: ["system.health", "credentials.manage"],
      expiresAt: now + 3600,
      maxConcurrentRequests: 4,
      maxRequestsPerMinute: 120
    },
    {
      clientId: "reader",
      token: tokenB,
      scopes: ["system.health", "runtime.read"],
      expiresAt: now + 3600,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    }
  ]), now);
}

function postJson(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: string
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path,
      method: "POST",
      headers
    }, response => {
      let responseBody = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { responseBody += String(chunk); });
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        body: responseBody
      }));
    });
    request.once("error", reject);
    request.end(body);
  });
}

describe("credential replication HTTP boundary", () => {
  let directory: string | undefined;
  let store: CredentialStore | undefined;
  let server: Server | undefined;

  afterEach(async () => {
    if (server?.listening) {
      await new Promise<void>(resolve => server?.close(() => resolve()));
    }
    await store?.close().catch(() => undefined);
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("accepts a signed authority snapshot and returns a signed acknowledgement", async () => {
    directory = await mkdtemp(join(tmpdir(), "omega-replication-http-"));
    const statePath = join(directory, "state", "clients.json");
    store = await CredentialStore.open("", statePath, {
      role: "replica",
      clusterId: identity.clusterId,
      nodeId: identity.nodeId,
      authorityNodeId: identity.authorityNodeId
    });

    const credentials = authorityCredentials();
    const snapshot = createCredentialReplicationSnapshot({
      clusterId: identity.clusterId,
      authorityNodeId: identity.authorityNodeId,
        authorityEpoch: identity.authorityEpoch,
      targetNodeId: identity.nodeId,
      generation: 0,
      credentials,
      leaseSeconds: identity.leaseSeconds
    }, authoritySecret, now);

    const telemetry = new MemoryTelemetry();
    const metrics = new BoundedRuntimeMetrics(32);
    const config: HttpRuntimeConfig = {
      host: "127.0.0.1",
      port: 0,
      maxRequestBodyBytes: 16 * 1024,
      credentialStorePath: statePath,
      bootstrapClientCredentialsJson: "",
      replication: {
        role: "replica",
        clusterId: identity.clusterId,
        nodeId: identity.nodeId,
        authorityNodeId: identity.authorityNodeId,
        authorityEpoch: identity.authorityEpoch,
        signingSecret: authoritySecret,
        leaseSeconds: identity.leaseSeconds,
        peers: []
      },
      security: {
        clients: [],
        allowedHostnames: new Set(["127.0.0.1"]),
        allowedOrigins: new Set()
      }
    };
    const handler = createCredentialReplicationHttpHandler({
      identity,
      secret: authoritySecret
    }, store);
    server = createProtectedHttpServer(
      config,
      (_request, response) => {
        response.writeHead(200);
        response.end("not used");
      },
      telemetry,
      undefined,
      metrics,
      () => store?.getCredentialsForAuthentication() ?? [],
      handler
    );
    configureHttpServerLimits(server);

    await new Promise<void>((resolve, reject) => {
      server?.once("error", reject);
      server?.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Replica HTTP server did not bind a TCP port");
    }

    const response = await postJson(
      (address as AddressInfo).port,
      "/internal/credentials/replicate",
      {
        host: "127.0.0.1",
        "content-type": "application/json"
      },
      JSON.stringify(snapshot)
    );

    expect(response.status).toBe(200);
    expect(store.getGeneration()).toBe(0);
    expect(store.getCredentialsForAuthentication()).toHaveLength(2);
    const ack = JSON.parse(response.body) as unknown;
    const verifiedAck = verifyCredentialReplicationAck(
      ack,
      {
        nodeId: identity.nodeId,
        url: "https://edge.example/internal/credentials/replicate",
        secret: authoritySecret
      },
      identity,
      0
    );
    expect(verifiedAck.status).toBe("applied");
  });

  it("returns 503 for MCP traffic when the replica lease has expired", async () => {
    directory = await mkdtemp(join(tmpdir(), "omega-replication-expired-http-"));
    const statePath = join(directory, "state", "clients.json");
    store = await CredentialStore.open("", statePath, {
      role: "replica",
      clusterId: identity.clusterId,
      nodeId: identity.nodeId,
      authorityNodeId: identity.authorityNodeId
    });
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    await store.applyReplicatedSnapshot(authorityCredentials(), 0, identity.authorityEpoch, expiresAt);

    let mcpHandlerCalls = 0;
    const config: HttpRuntimeConfig = {
      host: "127.0.0.1",
      port: 0,
      maxRequestBodyBytes: 16 * 1024,
      credentialStorePath: statePath,
      bootstrapClientCredentialsJson: "",
      replication: {
        role: "replica",
        clusterId: identity.clusterId,
        nodeId: identity.nodeId,
        authorityNodeId: identity.authorityNodeId,
        authorityEpoch: identity.authorityEpoch,
        signingSecret: authoritySecret,
        leaseSeconds: identity.leaseSeconds,
        peers: []
      },
      security: {
        clients: [],
        allowedHostnames: new Set(["127.0.0.1"]),
        allowedOrigins: new Set()
      }
    };
    server = createProtectedHttpServer(
      config,
      (_request, response) => {
        mcpHandlerCalls += 1;
        response.writeHead(200);
        response.end("MCP reached");
      },
      new MemoryTelemetry(),
      undefined,
      new BoundedRuntimeMetrics(16),
      () => store?.getCredentialsForAuthentication(expiresAt) ?? []
    );
    configureHttpServerLimits(server);
    await new Promise<void>((resolve, reject) => {
      server?.once("error", reject);
      server?.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Replica HTTP server did not bind a TCP port");
    }

    const response = await postJson(
      (address as AddressInfo).port,
      "/mcp",
      {
        host: "127.0.0.1",
        authorization: "Bearer " + tokenA,
        "content-type": "application/json"
      },
      "{}"
    );
    expect(response.status).toBe(503);
    expect(mcpHandlerCalls).toBe(0);
  });

  it("rejects a tampered snapshot and an untrusted Host before applying", async () => {
    directory = await mkdtemp(join(tmpdir(), "omega-replication-reject-"));
    const statePath = join(directory, "state", "clients.json");
    store = await CredentialStore.open("", statePath, {
      role: "replica",
      clusterId: identity.clusterId,
      nodeId: identity.nodeId,
      authorityNodeId: identity.authorityNodeId
    });

    const credentials = authorityCredentials();
    const snapshot = createCredentialReplicationSnapshot({
      clusterId: identity.clusterId,
      authorityNodeId: identity.authorityNodeId,
        authorityEpoch: identity.authorityEpoch,
      targetNodeId: identity.nodeId,
      generation: 0,
      credentials,
      leaseSeconds: identity.leaseSeconds
    }, authoritySecret, now);

    const config: HttpRuntimeConfig = {
      host: "127.0.0.1",
      port: 0,
      maxRequestBodyBytes: 16 * 1024,
      credentialStorePath: statePath,
      bootstrapClientCredentialsJson: "",
      replication: {
        role: "replica",
        clusterId: identity.clusterId,
        nodeId: identity.nodeId,
        authorityNodeId: identity.authorityNodeId,
        authorityEpoch: identity.authorityEpoch,
        signingSecret: authoritySecret,
        leaseSeconds: identity.leaseSeconds,
        peers: []
      },
      security: {
        clients: [],
        allowedHostnames: new Set(["127.0.0.1"]),
        allowedOrigins: new Set()
      }
    };
    server = createProtectedHttpServer(
      config,
      (_request, response) => response.end(),
      new MemoryTelemetry(),
      undefined,
      new BoundedRuntimeMetrics(16),
      () => store?.getCredentialsForAuthentication() ?? [],
      createCredentialReplicationHttpHandler({ identity, secret: authoritySecret }, store)
    );
    configureHttpServerLimits(server);
    await new Promise<void>((resolve, reject) => {
      server?.once("error", reject);
      server?.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Replica HTTP server did not bind a TCP port");
    }

    const tampered = await postJson(
      (address as AddressInfo).port,
      "/internal/credentials/replicate",
      { host: "127.0.0.1", "content-type": "application/json" },
      JSON.stringify({ ...snapshot, generation: 1 })
    );
    const invalidHost = await postJson(
      (address as AddressInfo).port,
      "/internal/credentials/replicate",
      { host: "attacker.example", "content-type": "application/json" },
      JSON.stringify(snapshot)
    );

    expect(tampered.status).toBe(401);
    expect(invalidHost.status).toBe(403);
    expect(store.getGeneration()).toBe(0);
    expect(() => store.getCredentialsForAuthentication()).toThrow(/lease is absent or expired/);
  });
});
