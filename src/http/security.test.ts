import { describe, expect, it } from "vitest";
import { loadHttpConfig } from "./config.js";
import { parseClientCredentials } from "./clients.js";
import { authorizeHttpRequest } from "./security.js";

const tokenA = "omega-http-client-a-token-which-is-at-least-32-characters";
const tokenB = "omega-http-client-b-token-which-is-at-least-32-characters";
const now = 1_800_000_000;
const expiry = now + 3600;

function registry(token = tokenA, overrides: Record<string, unknown> = {}) {
  return JSON.stringify([{
    clientId: "newgpt-edge",
    token,
    scopes: ["mcp.invoke", "system.health", "runtime.read"],
    expiresAt: expiry,
    maxConcurrentRequests: 2,
    maxRequestsPerMinute: 60,
    ...overrides
  }]);
}

function policy(token = tokenA, overrides: Record<string, unknown> = {}) {
  return {
    clients: parseClientCredentials(registry(token, overrides)),
    allowedHostnames: new Set(["127.0.0.1", "localhost"]),
    allowedOrigins: new Set(["https://console.example"])
  };
}

describe("HTTP request security", () => {
  it("authenticates a client and returns only its declared identity and scopes", () => {
    const decision = authorizeHttpRequest({
      host: "127.0.0.1:8787",
      origin: "https://console.example",
      authorization: "Bearer " + tokenA
    }, policy());
    expect(decision).toMatchObject({
      allowed: true,
      authInfo: {
        clientId: "newgpt-edge",
        scopes: ["mcp.invoke", "system.health", "runtime.read"],
        expiresAt: expiry
      }
    });
  });

  it("allows native clients that omit Origin", () => {
    expect(authorizeHttpRequest({
      host: "localhost",
      authorization: "Bearer " + tokenA
    }, policy()).allowed).toBe(true);
  });

  it("rejects DNS rebinding and malformed Host values", () => {
    for (const host of ["attacker.example", "127.0.0.1.attacker.example", "user@127.0.0.1", "127.0.0.1,evil"]) {
      expect(authorizeHttpRequest({
        host, authorization: "Bearer " + tokenA
      }, policy())).toMatchObject({ allowed: false, status: 403, reason: "host" });
    }
  });

  it("rejects unlisted, malformed and duplicated Origin headers", () => {
    for (const origin of ["https://evil.example", "null", "https://console.example/path"]) {
      expect(authorizeHttpRequest({
        host: "127.0.0.1", origin, authorization: "Bearer " + tokenA
      }, policy())).toMatchObject({ allowed: false, status: 403, reason: "origin" });
    }
    expect(authorizeHttpRequest({
      host: "127.0.0.1",
      origin: ["https://console.example", "https://evil.example"],
      authorization: "Bearer " + tokenA
    }, policy())).toMatchObject({ allowed: false, status: 403, reason: "origin" });
  });

  it("rejects unknown and expired client tokens", () => {
    expect(authorizeHttpRequest({
      host: "127.0.0.1", authorization: "Bearer " + tokenB
    }, policy())).toMatchObject({ allowed: false, status: 401, reason: "authorization" });

    expect(authorizeHttpRequest({
      host: "127.0.0.1", authorization: "Bearer " + tokenA
    }, policy(tokenA), expiry)).toMatchObject({
      allowed: false, status: 401, reason: "authorization"
    });
  });

  it("rejects missing, malformed and duplicated bearer headers", () => {
    for (const authorization of [undefined, "Basic abc", "Bearer short", "Bearer " + tokenA + " extra"]) {
      expect(authorizeHttpRequest({
        host: "127.0.0.1", authorization
      }, policy())).toMatchObject({ allowed: false, status: 401, reason: "authorization" });
    }
    expect(authorizeHttpRequest({
      host: "127.0.0.1",
      authorization: ["Bearer " + tokenA, "Bearer " + tokenB]
    }, policy())).toMatchObject({ allowed: false, status: 401, reason: "authorization" });
  });
});

describe("HTTP configuration", () => {
  it("defers bootstrap JSON parsing until the durable store is created", () => {
    const withBootstrap = loadHttpConfig({ OMEGA_HTTP_CLIENTS_JSON: registry() });
    const withoutBootstrap = loadHttpConfig({});
    expect(withBootstrap.bootstrapClientCredentialsJson).toContain("newgpt-edge");
    expect(withBootstrap.security.clients).toHaveLength(0);
    expect(withoutBootstrap.bootstrapClientCredentialsJson).toBe("");
    expect(withoutBootstrap.host).toBe("127.0.0.1");
  });

  it("fails closed for non-loopback binds without proxy and allowlist settings", () => {
    expect(() => loadHttpConfig({
      OMEGA_HTTP_HOST: "0.0.0.0",
      OMEGA_HTTP_CLIENTS_JSON: registry()
    })).toThrow(/Non-loopback HTTP bind/);
  });

  it("supports IPv6 loopback without widening the Host allowlist", () => {
    const config = loadHttpConfig({
      OMEGA_HTTP_HOST: "::1",
      OMEGA_HTTP_CLIENTS_JSON: registry()
    });
    expect(config.security.allowedHostnames.has("[::1]")).toBe(true);
  });

  it("accepts a remote bind only with explicit TLS proxy and allowlists", () => {
    const config = loadHttpConfig({
      OMEGA_HTTP_HOST: "0.0.0.0",
      OMEGA_HTTP_CLIENTS_JSON: registry(),
      OMEGA_HTTP_ALLOWED_HOSTS: "mcp.example",
      OMEGA_HTTP_ALLOWED_ORIGINS: "https://console.example",
      OMEGA_HTTP_TLS_TERMINATED: "true"
    });
    expect(config.security.allowedHostnames.has("mcp.example")).toBe(true);
    expect(config.security.allowedOrigins.has("https://console.example")).toBe(true);
  });

  it("rejects invalid origin and invalid body limit configuration", () => {
    expect(() => loadHttpConfig({
      OMEGA_HTTP_CLIENTS_JSON: registry(),
      OMEGA_HTTP_ALLOWED_ORIGINS: "https://example.test/path"
    })).toThrow(/OMEGA_HTTP_ALLOWED_ORIGINS/);
    expect(() => loadHttpConfig({
      OMEGA_HTTP_CLIENTS_JSON: registry(),
      OMEGA_HTTP_MAX_BODY_BYTES: "0"
    })).toThrow(/OMEGA_HTTP_MAX_BODY_BYTES/);
  });
});
