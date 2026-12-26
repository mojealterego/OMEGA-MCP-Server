import { describe, expect, it } from "vitest";
import { parseClientCredentials } from "./clients.js";

const now = 1_800_000_000;
const tokenA = "client-a-token-which-has-more-than-32-characters";
const tokenB = "client-b-token-which-has-more-than-32-characters";

function rawClient(overrides: Record<string, unknown> = {}) {
  return {
    clientId: "newgpt-edge",
    token: tokenA,
    scopes: ["system.health", "runtime.read"],
    expiresAt: now + 3600,
    maxConcurrentRequests: 2,
    maxRequestsPerMinute: 60,
    ...overrides
  };
}

describe("HTTP client registry configuration", () => {
  it("parses bounded clients and derives secret digests", () => {
    const [client] = parseClientCredentials(JSON.stringify([rawClient()]), now);
    expect(client).toMatchObject({
      clientId: "newgpt-edge",
      scopes: ["mcp.invoke", "system.health", "runtime.read"],
      expiresAt: now + 3600,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    });
    expect(client?.scopes).toEqual(["mcp.invoke", "system.health", "runtime.read"]);
    expect(client?.tokenDigest).toHaveLength(64);
    expect(client?.tokenDigest).not.toContain(tokenA);
  });

  it("accepts bounded AETHER research and repository capability scopes", () => {
    const [client] = parseClientCredentials(JSON.stringify([
      rawClient({ scopes: ["research.read", "research.write", "research.repo.read", "research.repo.write"] })
    ]), now);
    expect(client?.scopes).toEqual([
      "mcp.invoke", "research.read", "research.write", "research.repo.read", "research.repo.write"
    ]);
  });

  it("accepts isolated GameDev and upstream fabric capability scopes", () => {
    const [client] = parseClientCredentials(JSON.stringify([
      rawClient({ scopes: ["fabric.read", "fabric.write", "fabric.execute"] })
    ]), now);
    expect(client?.scopes).toEqual(["mcp.invoke", "fabric.read", "fabric.write", "fabric.execute"]);
  });

  it("rejects malformed, oversized and empty registries", () => {
    expect(() => parseClientCredentials("", now)).toThrow();
    expect(() => parseClientCredentials("not-json", now)).toThrow();
    expect(() => parseClientCredentials("[]", now)).toThrow();
    expect(() => parseClientCredentials("x".repeat(256 * 1024 + 1), now)).toThrow();
  });

  it("rejects duplicate identities and tokens", () => {
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient(),
      rawClient({ clientId: "another-client", token: tokenB })
    ]), now)).not.toThrow();
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient(),
      rawClient({ clientId: "another-client" })
    ]), now)).toThrow(/tokens must be unique/);
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient(),
      rawClient({ token: tokenB })
    ]), now)).toThrow(/IDs must be unique/);
  });

  it("allows stale entries only when at least one active client remains", () => {
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient({ expiresAt: now }),
      rawClient({ clientId: "newdex", token: tokenB })
    ]), now)).not.toThrow();
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient({ expiresAt: now })
    ]), now)).toThrow(/at least one active client/);
  });

  it("rejects unknown scopes and invalid expiry values", () => {
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient({ expiresAt: 0 })
    ]), now)).toThrow(/Unix expiresAt/);
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient({ scopes: ["admin.*"] })
    ]), now)).toThrow(/unknown or duplicate scope/);
  });

  it("rejects a baseline-only scope set without a capability", () => {
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient({ scopes: ["mcp.invoke"] })
    ]), now)).toThrow(/at least one capability scope/);
  });

  it("rejects unsafe quotas and unknown configuration fields", () => {
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient({ maxConcurrentRequests: 65 })
    ]), now)).toThrow(/maxConcurrentRequests/);
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient({ maxRequestsPerMinute: 6001 })
    ]), now)).toThrow(/maxRequestsPerMinute/);
    expect(() => parseClientCredentials(JSON.stringify([
      rawClient({ isAdmin: true })
    ]), now)).toThrow(/unsupported field/);
  });
});
