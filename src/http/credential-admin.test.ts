import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createOmegaMcpServer } from "../server.js";
import { MemoryTelemetry } from "../core/telemetry.js";
import type { HttpRuntimeConfig } from "./config.js";
import { parseClientCredentials } from "./clients.js";
import { CredentialStore } from "./credential-store.js";
import { configureHttpServerLimits, createProtectedHttpServer } from "./server.js";

const adminToken = "omega-credential-admin-integration-token-at-least-32";
const readonlyToken = "omega-credential-readonly-integration-token-32chars";

interface CredentialAdminFixture {
  readonly admin: Client;
  readonly readonlyClient: Client;
  readonly clients: Client[];
  readonly store: CredentialStore;
  readonly statePath: string;
  readonly server: Server;
  readonly handlerClose: () => Promise<void>;
  readonly directory: string;
}

const fixtures: CredentialAdminFixture[] = [];

function parseTextResult(result: {
  readonly content: readonly { readonly type: string; readonly text?: string }[];
}): Record<string, unknown> {
  const block = result.content.find(
    (item): item is { readonly type: "text"; readonly text: string } =>
      item.type === "text" && "text" in item && typeof item.text === "string"
  );
  if (block === undefined) {
    throw new Error("MCP tool did not return a text payload");
  }
  return JSON.parse(block.text) as Record<string, unknown>;
}

async function startFixture(): Promise<CredentialAdminFixture> {
  const directory = await mkdtemp(join(tmpdir(), "omega-credential-admin-"));
  const statePath = join(directory, "state", "clients.json");
  const now = Math.floor(Date.now() / 1000);
  const credentials = parseClientCredentials(JSON.stringify([
    {
      clientId: "bootstrap-admin",
      token: adminToken,
      scopes: ["system.health", "runtime.read", "runtime.probe", "credentials.manage"],
      expiresAt: now + 3600,
      maxConcurrentRequests: 8,
      maxRequestsPerMinute: 120
    },
    {
      clientId: "readonly-client",
      token: readonlyToken,
      scopes: ["system.health", "runtime.read"],
      expiresAt: now + 3600,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    }
  ]), now);
  const store = await CredentialStore.open(credentials, statePath);
  const telemetry = new MemoryTelemetry();
  const config: HttpRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    maxRequestBodyBytes: 16 * 1024,
    credentialStorePath: statePath,
    bootstrapClientCredentialsJson: "",
    replication: { role: "standalone", leaseSeconds: 45, authorityEpoch: 0, peers: [] },
    security: {
      clients: credentials,
      allowedHostnames: new Set(["127.0.0.1"]),
      allowedOrigins: new Set()
    }
  };

  const mcpHandler = createMcpHandler(
    context => createOmegaMcpServer("streamable-http", context.authInfo, store),
    {
      maxRequestBodySize: config.maxRequestBodyBytes,
      onerror: () => telemetry.emit({ event: "credential_admin_mcp_error", outcome: "error" })
    }
  );
  const nodeHandler = toNodeHandler(mcpHandler, {
    maxRequestBodySize: config.maxRequestBodyBytes,
    onerror: () => telemetry.emit({ event: "credential_admin_node_error", outcome: "error" })
  });
  const server = createProtectedHttpServer(
    config,
    nodeHandler,
    telemetry,
    undefined,
    undefined,
    () => store.getCredentials()
  );
  configureHttpServerLimits(server);

  const clients: Client[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Credential admin server did not bind a TCP port");
    }
    const endpoint = new URL("http://127.0.0.1:" + (address as AddressInfo).port + "/mcp");

    const connect = async (token: string): Promise<Client> => {
      const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: "Bearer " + token } },
        onInsufficientScope: "throw"
      });
      const client = new Client(
        { name: "omega-credential-admin-integration", version: "0.1.0" },
        { versionNegotiation: { mode: "auto" } }
      );
      clients.push(client);
      await client.connect(transport);
      return client;
    };

    const admin = await connect(adminToken);
    const readonlyClient = await connect(readonlyToken);
    const fixture: CredentialAdminFixture = {
      admin,
      readonlyClient,
      clients,
      store,
      statePath,
      server,
      handlerClose: () => mcpHandler.close(),
      directory
    };
    fixtures.push(fixture);
    return fixture;
  } catch (error) {
    await Promise.all(clients.map(client => client.close().catch(() => undefined)));
    if (server.listening) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    await mcpHandler.close().catch(() => undefined);
    await store.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function connectAdditionalClient(
  service: CredentialAdminFixture,
  token: string
): Promise<Client> {
  const address = service.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Credential admin server is no longer listening");
  }
  const transport = new StreamableHTTPClientTransport(
    new URL("http://127.0.0.1:" + (address as AddressInfo).port + "/mcp"),
    {
      requestInit: { headers: { Authorization: "Bearer " + token } },
      onInsufficientScope: "throw"
    }
  );
  const client = new Client(
    { name: "omega-managed-client", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" } }
  );
  await client.connect(transport);
  service.clients.push(client);
  return client;
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async fixture => {
    await Promise.all(fixture.clients.map(client => client.close().catch(() => undefined)));
    await new Promise<void>(resolve => {
      if (!fixture.server.listening) {
        resolve();
        return;
      }
      fixture.server.close(() => resolve());
    });
    await fixture.handlerClose();
    await fixture.store.close();
    await rm(fixture.directory, { recursive: true, force: true });
  }));
});

describe("credential management through MCP Streamable HTTP", () => {
  it("denies credential administration to a read-only identity", async () => {
    const service = await startFixture();

    await expect(service.readonlyClient.callTool({
      name: "omega_credentials_list",
      arguments: {}
    })).rejects.toThrow(/403|scope|insufficient/i);
  });

  it("issues, rotates and revokes a token without restarting the HTTP server", async () => {
    const service = await startFixture();

    const initialList = parseTextResult(await service.admin.callTool({
      name: "omega_credentials_list",
      arguments: {}
    }));
    expect(initialList.generation).toBe(0);
    expect(initialList.role).toBe("standalone");
    expect(initialList.authorityEpoch).toBe(0);
    expect(JSON.stringify(initialList)).not.toContain(adminToken);
    expect(JSON.stringify(initialList)).not.toContain("tokenDigest");

    const issued = parseTextResult(await service.admin.callTool({
      name: "omega_credentials_issue",
      arguments: {
        clientId: "newgpt-edge",
        scopes: ["system.health", "runtime.read"],
        expiresInSeconds: 1800,
        maxConcurrentRequests: 3,
        maxRequestsPerMinute: 90
      }
    }));
    expect(issued.clientId).toBe("newgpt-edge");
    expect(typeof issued.token).toBe("string");
    expect((issued.token as string).length).toBeGreaterThanOrEqual(32);

    const issuedToken = issued.token as string;
    const issuedClient = await connectAdditionalClient(service, issuedToken);
    await expect(issuedClient.callTool({
      name: "omega_credentials_list",
      arguments: {}
    })).rejects.toThrow(/403|scope|insufficient/i);

    const healthBeforeRotation = await issuedClient.callTool({
      name: "omega_health",
      arguments: {}
    });
    expect(healthBeforeRotation.isError).not.toBe(true);

    const rotated = parseTextResult(await service.admin.callTool({
      name: "omega_credentials_rotate",
      arguments: { clientId: "newgpt-edge" }
    }));
    expect(rotated.clientId).toBe("newgpt-edge");
    expect(typeof rotated.token).toBe("string");
    const rotatedToken = rotated.token as string;
    expect(rotatedToken).not.toBe(issuedToken);

    await expect(issuedClient.callTool({
      name: "omega_health",
      arguments: {}
    })).rejects.toThrow(/401|Unauthorized/i);

    const rotatedClient = await connectAdditionalClient(service, rotatedToken);
    const healthAfterRotation = await rotatedClient.callTool({
      name: "omega_health",
      arguments: {}
    });
    expect(healthAfterRotation.isError).not.toBe(true);

    const revokeResult = parseTextResult(await service.admin.callTool({
      name: "omega_credentials_revoke",
      arguments: { clientId: "newgpt-edge" }
    }));
    expect(revokeResult.status).toBe("revoked");
    expect(typeof revokeResult.generation).toBe("number");
    expect((revokeResult.generation as number)).toBeGreaterThan(0);

    await expect(rotatedClient.callTool({
      name: "omega_health",
      arguments: {}
    })).rejects.toThrow(/401|Unauthorized/i);

    const persisted = await readFile(service.statePath, "utf8");
    expect(persisted).not.toContain(adminToken);
    expect(persisted).not.toContain(issuedToken);
    expect(persisted).not.toContain(rotatedToken);
    expect(persisted).not.toContain("newgpt-edge");
  });
});
