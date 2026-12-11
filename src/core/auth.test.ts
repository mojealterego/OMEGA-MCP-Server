import { describe, expect, it } from "vitest";
import { hasRequiredScopes, type McpCallerIdentity } from "./auth.js";

const caller: McpCallerIdentity = {
  token: "sensitive-token",
  clientId: "newgpt-edge",
  scopes: ["mcp.invoke", "system.health", "runtime.read"]
};

describe("MCP scope authorization", () => {
  it("requires every declared scope", () => {
    expect(hasRequiredScopes(caller, ["mcp.invoke", "system.health"])).toBe(true);
    expect(hasRequiredScopes(caller, ["mcp.invoke", "runtime.read"])).toBe(true);
    expect(hasRequiredScopes(caller, ["mcp.invoke", "runtime.probe"])).toBe(false);
    expect(hasRequiredScopes(caller, ["runtime.read"])).toBe(true);

    const callerWithoutBase = { ...caller, scopes: ["runtime.read"] };
    expect(hasRequiredScopes(callerWithoutBase, ["mcp.invoke", "runtime.read"])).toBe(false);
  });

  it("fails closed without an authenticated HTTP caller", () => {
    expect(hasRequiredScopes(undefined, ["system.health"])).toBe(false);
    expect(hasRequiredScopes(caller, [])).toBe(false);
  });
});
