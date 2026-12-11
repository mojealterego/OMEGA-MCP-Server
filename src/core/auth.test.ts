import { describe, expect, it } from "vitest";
import { hasRequiredScopes, type McpCallerIdentity } from "./auth.js";

const caller: McpCallerIdentity = {
  token: "sensitive-token",
  clientId: "newgpt-edge",
  scopes: ["system.health", "runtime.read"]
};

describe("MCP scope authorization", () => {
  it("requires every declared scope", () => {
    expect(hasRequiredScopes(caller, ["system.health"])).toBe(true);
    expect(hasRequiredScopes(caller, ["system.health", "runtime.read"])).toBe(true);
    expect(hasRequiredScopes(caller, ["system.health", "runtime.probe"])).toBe(false);
  });

  it("fails closed without an authenticated HTTP caller", () => {
    expect(hasRequiredScopes(undefined, ["system.health"])).toBe(false);
    expect(hasRequiredScopes(caller, [])).toBe(false);
  });
});
