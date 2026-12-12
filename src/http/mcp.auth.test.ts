import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createOmegaMcpServer } from "../server.js";
import { MemoryTelemetry } from "../core/telemetry.js";
import type { HttpRuntimeConfig } from "./config.js";
import { parseClientCredentials } from "./clients.js";
import { createProtectedHttpServer, configureHttpServerLimits } from "./server.js";

const tokenReadOnly = "omega-mcp-read-only-client-test-token-32chars";
const tokenOperator = "omega-mcp-operator-client-test-token-32-chars";

interface TestServer {
  readonly server: Server;
  readonly client: Client;
  readonly closeMcp: () => Promise<void>;
}

async function startMcpServer(token: string): Promise<TestServer> {
  const now = Math.floor(Date.now() / 1000);
  const credentials = parseClientCredentials(JSON.stringify([
    {
      clientId: "read-only-client",
      token: tokenReadOnly,
      scopes: ["system.health", "runtime.read"],
      expiresAt: now + 3600,
      maxConcurrentRequests: 4,
      maxRequestsPerMinute: 60
    },
    {
      clientId: "operator-client",
      token: tokenOperator,
      scopes: ["system.health", "runtime.read", "runtime.probe"],
      expiresAt: now + 3600,
      maxConcurrentRequests: 4,
      maxRequestsPerMinute: 60
    }
  ]), now);

  const config: HttpRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    maxRequestBodyBytes: 16 * 1024,
    credentialStorePath: ".test-state/unused.json",
    bootstrapClientCredentialsJson: "",
    replication: { role: "standalone", leaseSeconds: 45, authorityEpoch: 0, peers: [] },
    security: {
      clients: credentials,
      allowedHostnames: new Set(["127.0.0.1"]),
      allowedOrigins: new Set()
    }
  };

  const telemetry = new MemoryTelemetry();
  const mcpHandler = createMcpHandler(
    context => createOmegaMcpServer("streamable-http", context.authInfo),
    {
      maxRequestBodySize: config.maxRequestBodyBytes,
      onerror: () => telemetry.emit({ event: "mcp_handler_error", outcome: "error" })
    }
  );
  const nodeHandler = toNodeHandler(mcpHandler, {
    maxRequestBodySize: config.maxRequestBodyBytes,
    onerror: () => telemetry.emit({ event: "mcp_node_adapter_error", outcome: "error" })
  });

  const server = createProtectedHttpServer(config, nodeHandler, telemetry);
  configureHttpServerLimits(server);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    await mcpHandler.close();
    throw new Error("MCP integration test server did not bind a TCP port");
  }

  const transport = new StreamableHTTPClientTransport(
    new URL("http://127.0.0.1:" + (address as AddressInfo).port + "/mcp"),
    {
      requestInit: { headers: { Authorization: "Bearer " + token } },
      onInsufficientScope: "throw"
    }
  );
  const client = new Client(
    { name: "omega-auth-integration-test", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" } }
  );

  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => undefined);
    await new Promise<void>((resolve, reject) => {
      server.close(closeError => closeError ? reject(closeError) : resolve());
    });
    await mcpHandler.close();
    throw error;
  }

  return {
    server,
    client,
    closeMcp: () => mcpHandler.close()
  };
}

const running: TestServer[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map(async item => {
    await item.client.close();
    await new Promise<void>((resolve, reject) => {
      item.server.close(error => error ? reject(error) : resolve());
    });
    await item.closeMcp();
  }));
});

describe("MCP tool scope enforcement through the HTTP adapter", () => {
  it("allows runtime.read to read-only identity", async () => {
    const service = await startMcpServer(tokenReadOnly);
    running.push(service);

    const result = await service.client.callTool({
      name: "omega_runtime_stats",
      arguments: {}
    });

    expect(result.isError).not.toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).toContain("scheduler");
    expect(serialized).toContain("cache");
    expect(serialized).toContain("totalRequests");
    expect(serialized).toContain("p95");
    expect(serialized).toContain("p99");
  });

  it("denies runtime.probe to read-only identity before tool execution", async () => {
    const service = await startMcpServer(tokenReadOnly);
    running.push(service);

    await expect(service.client.callTool({
      name: "omega_scheduler_probe",
      arguments: { delayMs: 0 }
    })).rejects.toThrow(/403|scope|insufficient/i);
  });

  it("allows runtime.probe to an operator identity with the required scope", async () => {
    const service = await startMcpServer(tokenOperator);
    running.push(service);

    const result = await service.client.callTool({
      name: "omega_scheduler_probe",
      arguments: { delayMs: 0 }
    });

    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain("success");
    expect(JSON.stringify(result)).toContain("outcome");
  });
});
