import { describe, expect, it } from "vitest";
import { loadHttpConfig } from "./config.js";
import { authorizeHttpRequest } from "./security.js";

const token = "omega-test-token-which-is-at-least-32-characters";

function policy() {
  return {
    bearerToken: token,
    allowedHostnames: new Set(["127.0.0.1", "localhost"]),
    allowedOrigins: new Set(["https://console.example"])
  };
}

describe("HTTP request security", () => {
  it("allows a loopback host, exact trusted origin and valid bearer token", () => {
    expect(authorizeHttpRequest({
      host: "127.0.0.1:8787",
      origin: "https://console.example",
      authorization: `Bearer ${token}`
    }, policy())).toEqual({ allowed: true });
  });

  it("allows non-browser clients that omit Origin", () => {
    expect(authorizeHttpRequest({
      host: "localhost",
      authorization: `Bearer ${token}`
    }, policy())).toEqual({ allowed: true });
  });

  it("rejects DNS rebinding and malformed Host values", () => {
    for (const host of ["attacker.example", "127.0.0.1.attacker.example", "user@127.0.0.1", "127.0.0.1,evil"]) {
      expect(authorizeHttpRequest({ host, authorization: `Bearer ${token}` }, policy()))
        .toMatchObject({ allowed: false, status: 403, reason: "host" });
    }
  });

  it("rejects unlisted, malformed and duplicated Origin headers", () => {
    for (const origin of ["https://evil.example", "null", "https://console.example/path"]) {
      expect(authorizeHttpRequest({
        host: "127.0.0.1", origin, authorization: `Bearer ${token}`
      }, policy())).toMatchObject({ allowed: false, status: 403, reason: "origin" });
    }
    expect(authorizeHttpRequest({
      host: "127.0.0.1", origin: ["https://console.example", "https://evil.example"],
      authorization: `Bearer ${token}`
    }, policy())).toMatchObject({ allowed: false, status: 403, reason: "origin" });
  });

  it("rejects absent, malformed and incorrect bearer tokens", () => {
    for (const authorization of [undefined, "Basic abc", "Bearer short", `Bearer ${token} extra`]) {
      expect(authorizeHttpRequest({
        host: "127.0.0.1", authorization
      }, policy())).toMatchObject({ allowed: false, status: 401, reason: "authorization" });
    }
  });
});

describe("HTTP configuration", () => {
  it("defaults to loopback and requires a strong token", () => {
    expect(() => loadHttpConfig({ OMEGA_HTTP_BEARER_TOKEN: token })).not.toThrow();
    expect(() => loadHttpConfig({})).toThrow(/OMEGA_HTTP_BEARER_TOKEN/);
  });

  it("fails closed for non-loopback binds without proxy and allowlist settings", () => {
    expect(() => loadHttpConfig({
      OMEGA_HTTP_HOST: "0.0.0.0",
      OMEGA_HTTP_BEARER_TOKEN: token
    })).toThrow(/Non-loopback HTTP bind/);
  });

  it("supports IPv6 loopback without widening the Host allowlist", () => {
    const config = loadHttpConfig({
      OMEGA_HTTP_HOST: "::1",
      OMEGA_HTTP_BEARER_TOKEN: token
    });
    expect(config.security.allowedHostnames.has("[::1]")).toBe(true);
  });

  it("accepts a remote bind only with explicit TLS proxy and allowlists", () => {
    const config = loadHttpConfig({
      OMEGA_HTTP_HOST: "0.0.0.0",
      OMEGA_HTTP_BEARER_TOKEN: token,
      OMEGA_HTTP_ALLOWED_HOSTS: "mcp.example",
      OMEGA_HTTP_ALLOWED_ORIGINS: "https://console.example",
      OMEGA_HTTP_TLS_TERMINATED: "true"
    });
    expect(config.security.allowedHostnames.has("mcp.example")).toBe(true);
    expect(config.security.allowedOrigins.has("https://console.example")).toBe(true);
  });

  it("rejects invalid origin and invalid body limit configuration", () => {
    expect(() => loadHttpConfig({
      OMEGA_HTTP_BEARER_TOKEN: token,
      OMEGA_HTTP_ALLOWED_ORIGINS: "https://example.test/path"
    })).toThrow(/OMEGA_HTTP_ALLOWED_ORIGINS/);
    expect(() => loadHttpConfig({
      OMEGA_HTTP_BEARER_TOKEN: token,
      OMEGA_HTTP_MAX_BODY_BYTES: "0"
    })).toThrow(/OMEGA_HTTP_MAX_BODY_BYTES/);
  });
});
