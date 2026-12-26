import { describe, expect, it } from "vitest";
import {
  FABRIC_ADAPTERS,
  getFabricCatalog,
  hasProjectPinnedMcpPath,
  isFabricToolAllowed,
  validateMcpEndpoint
} from "./fabric-catalog.js";

describe("fabric adapter catalog", () => {
  it("keeps all integrations inactive until both endpoint and required authentication are configured", () => {
    const catalog = getFabricCatalog({});
    expect(catalog).toHaveLength(10);
    expect(catalog.every(item => item.status === "not_configured")).toBe(true);
    expect(catalog.find(item => item.id === "gamedev-agent")?.kind).toBe("local-stdio");
    expect(catalog.find(item => item.id === "math-engine")?.kind).toBe("local-stdio");
    expect(catalog.find(item => item.id === "math-remote")?.kind).toBe("streamable-http");
  });

  it("accepts HTTPS and loopback HTTP while rejecting unsafe endpoints", () => {
    expect(validateMcpEndpoint("https://mcp.example/mcp")).toBe("https://mcp.example/mcp");
    expect(validateMcpEndpoint("http://127.0.0.1:8080/mcp")).toBe("http://127.0.0.1:8080/mcp");
    expect(validateMcpEndpoint("http://192.0.2.1:8080/mcp")).toBeUndefined();
    expect(validateMcpEndpoint("file:///etc/passwd")).toBeUndefined();
    expect(validateMcpEndpoint("https://user:pass@mcp.example/mcp")).toBeUndefined();
    expect(validateMcpEndpoint("https://mcp.example/mcp?token=secret")).toBeUndefined();
    expect(validateMcpEndpoint("https://mcp.example/mcp#fragment")).toBeUndefined();
    expect(hasProjectPinnedMcpPath("http://127.0.0.1:8080/p/0123abcd")).toBe(true);
    expect(hasProjectPinnedMcpPath("https://mcp.example/p/0123abcd")).toBe(true);
    expect(hasProjectPinnedMcpPath("http://127.0.0.1:8080/")).toBe(false);
    expect(hasProjectPinnedMcpPath("http://127.0.0.1:8080/p/not-a-pin")).toBe(false);
    expect(hasProjectPinnedMcpPath("https://user:pass@mcp.example/p/0123abcd")).toBe(false);
  });

  it("never exposes endpoint or credential values in its catalog", () => {
    const catalog = getFabricCatalog({
      OMEGA_GAMEDEV_MCP_URL: "https://private.example/p/0123abcd",
      OMEGA_GAMEDEV_MCP_TOKEN: "private-token-value-that-is-at-least-32-chars"
    });
    const serialized = JSON.stringify(catalog);
    expect(catalog.find(item => item.id === "gamedev-shared")?.status).toBe("configured_unverified");
    expect(serialized).not.toContain("private.example");
    expect(serialized).not.toContain("private-token");
  });

  it("has unique adapter identifiers and explicit domain boundaries", () => {
    const ids = FABRIC_ADAPTERS.map(item => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(FABRIC_ADAPTERS.some(item => item.domain === "math")).toBe(true);
    expect(FABRIC_ADAPTERS.some(item => item.domain === "assets")).toBe(true);
    expect(FABRIC_ADAPTERS.filter(item => item.domain === "math")).toHaveLength(2);
  });
});

describe("upstream tool policy", () => {
  it("requires read-only annotation for read scope", () => {
    expect(isFabricToolAllowed("read", { readOnlyHint: true })).toBe(true);
    expect(isFabricToolAllowed("read", {})).toBe(false);
    expect(isFabricToolAllowed("read", { readOnlyHint: true, destructiveHint: true })).toBe(false);
  });

  it("requires explicit non-destructive annotations for write scope", () => {
    expect(isFabricToolAllowed("write", { readOnlyHint: false, destructiveHint: false })).toBe(true);
    expect(isFabricToolAllowed("write", { readOnlyHint: false })).toBe(false);
    expect(isFabricToolAllowed("write", {})).toBe(false);
    expect(isFabricToolAllowed("write", { readOnlyHint: false, destructiveHint: true })).toBe(false);
    expect(isFabricToolAllowed("write", { readOnlyHint: true, destructiveHint: false })).toBe(false);
  });

  it("isolates open-world external operations from ordinary writes", () => {
    const external = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
    expect(isFabricToolAllowed("write", external)).toBe(false);
    expect(isFabricToolAllowed("external", external)).toBe(false);
    expect(isFabricToolAllowed("external", external, true)).toBe(true);
    expect(isFabricToolAllowed("external", { readOnlyHint: false, destructiveHint: false }, true)).toBe(false);
    expect(isFabricToolAllowed("external", { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, true)).toBe(false);
  });

  it("requires the destructive annotation and explicit confirmation for execute", () => {
    expect(isFabricToolAllowed("execute", { destructiveHint: true })).toBe(false);
    expect(isFabricToolAllowed("execute", { destructiveHint: true }, true)).toBe(true);
    expect(isFabricToolAllowed("execute", { readOnlyHint: false }, true)).toBe(false);
    expect(isFabricToolAllowed("execute", { readOnlyHint: true, destructiveHint: true }, true)).toBe(false);
  });
});
