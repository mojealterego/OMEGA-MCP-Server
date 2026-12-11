import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryTelemetry } from "../core/telemetry.js";
import type { HttpRuntimeConfig } from "./config.js";
import { configureHttpServerLimits, createProtectedHttpServer } from "./server.js";

const token = "omega-protected-http-test-token-32-characters";

function createFixture() {
  let handlerCalls = 0;
  const telemetry = new MemoryTelemetry();
  const config: HttpRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    maxRequestBodyBytes: 8,
    security: {
      bearerToken: token,
      allowedHostnames: new Set(["127.0.0.1"]),
      allowedOrigins: new Set(["https://console.example"])
    }
  };
  const server = createProtectedHttpServer(config, (_request, response) => {
    handlerCalls += 1;
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("MCP handler reached");
  }, telemetry);
  configureHttpServerLimits(server);
  return { server, telemetry, getHandlerCalls: () => handlerCalls };
}

function send(
  port: number,
  headers: IncomingHttpHeaders,
  path = "/mcp",
  body = ""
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

const fixtures: Array<ReturnType<typeof createFixture>> = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(({ server }) =>
    new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(error => error ? reject(error) : resolve());
    })
  ));
});

async function startFixture() {
  const fixture = createFixture();
  fixtures.push(fixture);
  await new Promise<void>((resolve, reject) => {
    fixture.server.once("error", reject);
    fixture.server.listen(0, "127.0.0.1", resolve);
  });
  const address = fixture.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Protected HTTP test server did not bind a TCP port");
  }
  return { ...fixture, port: (address as AddressInfo).port };
}

describe("protected HTTP server", () => {
  it("routes an authorized request to the MCP handler", async () => {
    const fixture = await startFixture();
    const response = await send(fixture.port, {
      host: "127.0.0.1",
      authorization: "Bearer " + token,
      origin: "https://console.example"
    });
    expect(response.status).toBe(200);
    expect(fixture.getHandlerCalls()).toBe(1);
  });

  it("rejects an invalid Host before MCP dispatch", async () => {
    const fixture = await startFixture();
    const response = await send(fixture.port, {
      host: "attacker.example",
      authorization: "Bearer " + token
    });
    expect(response.status).toBe(403);
    expect(fixture.getHandlerCalls()).toBe(0);
  });

  it("rejects an untrusted Origin and missing authorization", async () => {
    const fixture = await startFixture();
    const originResponse = await send(fixture.port, {
      host: "127.0.0.1",
      origin: "https://attacker.example",
      authorization: "Bearer " + token
    });
    const authResponse = await send(fixture.port, { host: "127.0.0.1" });
    expect(originResponse.status).toBe(403);
    expect(authResponse.status).toBe(401);
    expect(fixture.getHandlerCalls()).toBe(0);
  });

  it("rejects unknown paths and oversized declared bodies", async () => {
    const fixture = await startFixture();
    const headers = {
      host: "127.0.0.1",
      authorization: "Bearer " + token
    };
    const pathResponse = await send(fixture.port, headers, "/admin");
    const bodyResponse = await send(fixture.port, {
      ...headers,
      "content-length": "9"
    }, "/mcp", "123456789");
    expect(pathResponse.status).toBe(404);
    expect(bodyResponse.status).toBe(413);
    expect(fixture.getHandlerCalls()).toBe(0);
  });
});
