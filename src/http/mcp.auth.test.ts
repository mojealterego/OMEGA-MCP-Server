import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createOmegaMcpServer } from "../server.js";
import { MemoryTelemetry } from "../core/telemetry.js";
import type { HttpRuntimeConfig } from "./config.js";
import { parseClientCredentials } from "./clients.js";
import { createProtectedHttpServer, configureHttpServerLimits } from "./server.js";

const tokenReadOnly = "omega-mcp-read-only-client-test-token-32chars";
const tokenOperator = "omega-mcp-operator-client-test-token-32-chars";
const now = Math.floor(Date.now() / 1000);

interface TestServer {
  readonly server: Server;
  readonly closeMcp: () => Promise<void>;
  readonly port: number;
}

async function startMcpServer(): Promise<TestServer> {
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
    await mcpHandler.close();
    throw new Error("MCP integration test server did not bind a TCP port");
  }

  return {
    server,
    closeMcp: () => mcpHandler.close(),
    port: (address as AddressInfo).port
  };
}

function callSchedulerProbe(port: number, token: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "omega_scheduler_probe",
        arguments: { delayMs: 0 }
      }
    });
    const request = createRequest(port, token, body, resolve, reject);
    request.end(body);
  });
}

function createRequest(
  port: number,
  token: string,
  body: string,
  resolve: (value: { status: number; body: string }) => void,
  reject: (error: Error) => void
) {
  const { request } = requireHttp();
  return request({
    host: "127.0.0.1",
    port,
    path: "/mcp",
    method: "POST",
    headers: {
      host: "127.0.0.1",
      authorization: "Bearer " + token,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "content-length": String(Buffer.byteLength(body))
    }
  }, response => {
    let responseBody = "";
    response.setEncoding("utf8");
    response.on("data", chunk => { responseBody += String(chunk); });
    response.on("end", () => resolve({
      status: response.statusCode ?? 0,
      body: responseBody
    }));
  }).on("error", reject);
}

function requireHttp(): typeof import("node:http") {
  return httpModule;
}

import * as httpModule from "node:http";

const running: TestServer[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map(async item => {
    await new Promise<void>((resolve, reject) => {
      item.server.close(error => error ? reject(error) : resolve());
    });
    await item.closeMcp();
  }));
});

describe("MCP tool scope enforcement through the HTTP adapter", () => {
  it("denies runtime.probe to read-only identity before tool execution", async () => {
    const service = await startMcpServer();
    running.push(service);

    const response = await callSchedulerProbe(service.port, tokenReadOnly);

    expect(response.status).toBe(403);
    expect(response.body).toContain("insufficient_scope");
    expect(response.body).toContain("runtime.probe");
  });

  it("allows runtime.probe to an operator identity with the required scope", async () => {
    const service = await startMcpServer();
    running.push(service);

    const response = await callSchedulerProbe(service.port, tokenOperator);

    expect(response.status).toBe(200);
    expect(response.body).toContain("success");
    expect(response.body).toContain("scheduler_probe");
  });
});
