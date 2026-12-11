import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryTelemetry } from "../core/telemetry.js";
import { BoundedRuntimeMetrics } from "../core/metrics.js";
import type { HttpRuntimeConfig } from "./config.js";
import { parseClientCredentials, type ClientCredential } from "./clients.js";
import { configureHttpServerLimits, createProtectedHttpServer } from "./server.js";

const token = "omega-protected-http-test-token-32-characters";
const tokenB = "omega-newdex-client-token-which-is-also-long-enough";
const now = 1_800_000_000;
const expiry = 4_102_444_000;

function createFixture(
  maxConcurrentRequests = 2,
  maxRequestsPerMinute = 60,
  handlerDelayMs = 0,
  includeSecondClient = false,
  credentialSource?: () => readonly ClientCredential[]
) {
  let handlerCalls = 0;
  let receivedAuth: unknown;
  let resolveHandlerStarted: (() => void) | undefined;
  const handlerStarted = new Promise<void>(resolve => {
    resolveHandlerStarted = resolve;
  });
  const telemetry = new MemoryTelemetry();
  const metrics = new BoundedRuntimeMetrics(32);
  const credentialRows = [{
    clientId: "newgpt-edge",
    token,
    scopes: ["system.health", "runtime.read"],
    expiresAt: expiry,
    maxConcurrentRequests,
    maxRequestsPerMinute
  }];
  if (includeSecondClient) {
    credentialRows.push({
      clientId: "newdex-edge",
      token: tokenB,
      scopes: ["system.health"],
      expiresAt: expiry,
      maxConcurrentRequests,
      maxRequestsPerMinute
    });
  }
  const credentials = parseClientCredentials(JSON.stringify(credentialRows), now);
  const config: HttpRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    maxRequestBodyBytes: 8,
    credentialStorePath: ".test-state/unused.json",
    bootstrapClientCredentialsJson: "",
    replication: { role: "standalone", leaseSeconds: 45, peers: [] },
    security: {
      clients: credentials,
      allowedHostnames: new Set(["127.0.0.1"]),
      allowedOrigins: new Set(["https://console.example"])
    }
  };
  const server = createProtectedHttpServer(config, (request, response) => {
    handlerCalls += 1;
    resolveHandlerStarted?.();
    receivedAuth = request.auth;
    return new Promise<void>(resolve => {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("MCP handler reached");
        resolve();
      }, handlerDelayMs);
    });
  }, telemetry, undefined, metrics, credentialSource);
  configureHttpServerLimits(server);
  return {
    server,
    telemetry,
    metrics,
    getHandlerCalls: () => handlerCalls,
    getReceivedAuth: () => receivedAuth,
    waitForHandler: () => handlerStarted
  };
}

function send(
  port: number,
  headers: IncomingHttpHeaders,
  path = "/mcp",
  body = ""
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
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
        body: responseBody,
        headers: response.headers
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

async function startFixture(
  maxConcurrentRequests = 2,
  maxRequestsPerMinute = 60,
  handlerDelayMs = 0,
  includeSecondClient = false,
  credentialSource?: () => readonly ClientCredential[]
) {
  const fixture = createFixture(maxConcurrentRequests, maxRequestsPerMinute, handlerDelayMs, includeSecondClient, credentialSource);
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

const validHeaders = {
  host: "127.0.0.1",
  authorization: "Bearer " + token,
  origin: "https://console.example",
  "content-type": "application/json"
};

describe("protected HTTP server", () => {
  it("routes an authorized request with verified client identity attached", async () => {
    const fixture = await startFixture();
    const response = await send(fixture.port, validHeaders);
    expect(response.status).toBe(200);
    expect(fixture.getHandlerCalls()).toBe(1);
    expect(fixture.getReceivedAuth()).toMatchObject({
      clientId: "newgpt-edge",
      scopes: ["system.health", "runtime.read"],
      expiresAt: expiry
    });
    expect(fixture.metrics.snapshot()).toMatchObject({
      totalRequests: 1,
      inFlight: 0,
      outcomes: { success: 1, rejected: 0, error: 0, aborted: 0 }
    });
    expect(fixture.metrics.snapshot().latencyMs.p95).not.toBeNull();
  });

  it("rejects an invalid Host before MCP dispatch", async () => {
    const fixture = await startFixture();
    const response = await send(fixture.port, {
      ...validHeaders,
      host: "attacker.example"
    });
    expect(response.status).toBe(403);
    expect(fixture.getHandlerCalls()).toBe(0);
    expect(fixture.metrics.snapshot()).toMatchObject({
      totalRequests: 1,
      outcomes: { success: 0, rejected: 1, error: 0, aborted: 0 }
    });
  });

  it("rejects an untrusted Origin and missing authorization", async () => {
    const fixture = await startFixture();
    const originResponse = await send(fixture.port, {
      ...validHeaders,
      origin: "https://attacker.example"
    });
    const authResponse = await send(fixture.port, { host: "127.0.0.1" });
    expect(originResponse.status).toBe(403);
    expect(authResponse.status).toBe(401);
    expect(authResponse.headers["www-authenticate"]).toBe('Bearer realm="omega-mcp"');
    expect(fixture.getHandlerCalls()).toBe(0);
  });

  it("rejects unknown paths and oversized declared bodies", async () => {
    const fixture = await startFixture();
    const pathResponse = await send(fixture.port, validHeaders, "/admin");
    const bodyResponse = await send(fixture.port, {
      ...validHeaders,
      "content-length": "9"
    }, "/mcp", "123456789");
    expect(pathResponse.status).toBe(404);
    expect(bodyResponse.status).toBe(413);
    expect(fixture.getHandlerCalls()).toBe(0);
  });

  it("rejects concurrent requests above the per-client limit", async () => {
    const fixture = await startFixture(1, 60, 120);
    const firstRequest = send(fixture.port, validHeaders);
    await fixture.waitForHandler();
    const secondResponse = await send(fixture.port, validHeaders);
    const firstResponse = await firstRequest;
    expect(secondResponse.status).toBe(429);
    expect(secondResponse.headers["retry-after"]).toBe("1");
    expect(firstResponse.status).toBe(200);
    expect(fixture.getHandlerCalls()).toBe(1);
    expect(fixture.metrics.snapshot()).toMatchObject({
      totalRequests: 2,
      inFlight: 0,
      outcomes: { success: 1, rejected: 1, error: 0, aborted: 0 }
    });
  });

  it("rejects non-JSON POST media types but accepts JSON parameters", async () => {
    const fixture = await startFixture();
    const wrongType = await send(fixture.port, {
      ...validHeaders,
      "content-type": "text/plain; a=application/json"
    });
    const missingType = await send(fixture.port, {
      host: validHeaders.host,
      authorization: validHeaders.authorization,
      origin: validHeaders.origin
    });
    const jsonType = await send(fixture.port, {
      ...validHeaders,
      "content-type": "Application/Json; charset=utf-8"
    });
    expect(wrongType.status).toBe(415);
    expect(missingType.status).toBe(415);
    expect(jsonType.status).toBe(200);
    expect(fixture.getHandlerCalls()).toBe(1);
  });

  it("does not release concurrency when a client disconnects before server work settles", async () => {
    const telemetry = new MemoryTelemetry();
    const metrics = new BoundedRuntimeMetrics(32);
    let resolveWork: (() => void) | undefined;
    let handlerCallsForAbortTest = 0;
    let handlerStarted: (() => void) | undefined;
    const started = new Promise<void>(resolve => { handlerStarted = resolve; });
    const nonCooperativeServer = createProtectedHttpServer(
      {
        host: "127.0.0.1",
        port: 0,
        maxRequestBodyBytes: 1024,
        credentialStorePath: ".test-state/unused.json",
        bootstrapClientCredentialsJson: "",
        replication: { role: "standalone", leaseSeconds: 45, peers: [] },
    replication: { role: "standalone", leaseSeconds: 45, peers: [] },
        security: {
          clients: parseClientCredentials(JSON.stringify([{
            clientId: "newgpt-edge",
            token,
            scopes: ["system.health"],
            expiresAt: expiry,
            maxConcurrentRequests: 1,
            maxRequestsPerMinute: 60
          }]), now),
          allowedHostnames: new Set(["127.0.0.1"]),
          allowedOrigins: new Set(["https://console.example"])
        }
      },
      (_request, response) => {
        const dispatchNumber = handlerCallsForAbortTest++;
        if (dispatchNumber === 0) {
          handlerStarted?.();
          return new Promise<void>(resolve => { resolveWork = resolve; });
        }
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("released");
      },
      telemetry,
      undefined,
      metrics
    );
    fixtures.push({
      server: nonCooperativeServer,
      telemetry,
      metrics,
      getHandlerCalls: () => handlerCallsForAbortTest,
      getReceivedAuth: () => undefined,
      waitForHandler: () => started
    });
    await new Promise<void>((resolve, reject) => {
      nonCooperativeServer.once("error", reject);
      nonCooperativeServer.listen(0, "127.0.0.1", resolve);
    });
    const address = nonCooperativeServer.address();
    if (address === null || typeof address === "string") {
      throw new Error("Non-cooperative test server did not bind a TCP port");
    }
    const port = (address as AddressInfo).port;
    const request = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: validHeaders });
    request.once("error", () => {});
    request.end();
    await started;
    request.destroy();
    const denied = await send(port, validHeaders);
    expect(denied.status).toBe(429);
    expect(handlerCallsForAbortTest).toBe(1);
    expect(metrics.snapshot().inFlight).toBe(1);
    expect(metrics.snapshot().outcomes.aborted).toBe(0);
    resolveWork?.();
    const afterSettle = await send(port, validHeaders);
    expect(afterSettle.status).toBe(200);
    expect(handlerCallsForAbortTest).toBe(2);
    expect(metrics.snapshot().inFlight).toBe(0);
    expect(metrics.snapshot().outcomes.aborted).toBe(1);
  });

  it("isolates rate and concurrency quotas between distinct client identities", async () => {
    const fixture = await startFixture(1, 1, 0, true);
    const first = await send(fixture.port, validHeaders);
    const second = await send(fixture.port, {
      ...validHeaders,
      authorization: "Bearer " + tokenB
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(fixture.getReceivedAuth()).toMatchObject({
      clientId: "newdex-edge",
      scopes: ["system.health"]
    });
  });

  it("accepts live token rotation and rejects the previous token without restarting", async () => {
    let currentCredentials = parseClientCredentials(JSON.stringify([{
      clientId: "newgpt-edge",
      token,
      scopes: ["system.health", "runtime.read"],
      expiresAt: expiry,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    }]), now);
    const fixture = await startFixture(2, 60, 0, false, () => currentCredentials);

    const beforeRotation = await send(fixture.port, validHeaders);
    currentCredentials = parseClientCredentials(JSON.stringify([{
      clientId: "newgpt-edge",
      token: tokenB,
      scopes: ["system.health", "runtime.read"],
      expiresAt: expiry,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    }]), now);

    const oldToken = await send(fixture.port, validHeaders);
    const newToken = await send(fixture.port, {
      ...validHeaders,
      authorization: "Bearer " + tokenB
    });

    expect(beforeRotation.status).toBe(200);
    expect(oldToken.status).toBe(401);
    expect(newToken.status).toBe(200);
  });

  it("revokes a client immediately from the live HTTP credential snapshot", async () => {
    let currentCredentials = parseClientCredentials(JSON.stringify([{
      clientId: "newgpt-edge",
      token,
      scopes: ["system.health"],
      expiresAt: expiry,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    }]), now);
    const fixture = await startFixture(2, 60, 0, false, () => currentCredentials);

    const beforeRevoke = await send(fixture.port, validHeaders);
    currentCredentials = Object.freeze([]);
    const afterRevoke = await send(fixture.port, validHeaders);

    expect(beforeRevoke.status).toBe(200);
    expect(afterRevoke.status).toBe(401);
  });

  it("blocks new requests after revocation while admitted work settles normally", async () => {
    let currentCredentials = parseClientCredentials(JSON.stringify([{
      clientId: "newgpt-edge",
      token,
      scopes: ["system.health"],
      expiresAt: expiry,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    }]), now);
    const fixture = await startFixture(2, 60, 120, false, () => currentCredentials);

    const inFlightRequest = send(fixture.port, validHeaders);
    await fixture.waitForHandler();
    currentCredentials = Object.freeze([]);

    const afterRevoke = await send(fixture.port, validHeaders);
    const admittedResponse = await inFlightRequest;

    expect(afterRevoke.status).toBe(401);
    expect(admittedResponse.status).toBe(200);
    expect(fixture.getHandlerCalls()).toBe(1);
    expect(fixture.metrics.snapshot().inFlight).toBe(0);
  });

  it("applies a per-client token bucket rate limit", async () => {
    const fixture = await startFixture(2, 1, 0);
    const firstResponse = await send(fixture.port, validHeaders);
    const secondResponse = await send(fixture.port, validHeaders);
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(429);
    expect(fixture.telemetry.events.some(event => event.event === "http_client_limit_rate")).toBe(true);
  });
});
