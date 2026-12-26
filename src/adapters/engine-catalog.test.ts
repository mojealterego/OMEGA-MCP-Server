import { describe, expect, it } from "vitest";
import { getEngineCatalog } from "./engine-catalog.js";

describe("getEngineCatalog", () => {
  it("reports all supported engine families without claiming unconfigured endpoints are live", () => {
    const catalog = getEngineCatalog({});
    expect(catalog.map(engine => engine.id)).toEqual(["unity", "unreal", "godot", "blender", "houdini", "gdevelop"]);
    expect(catalog.find(engine => engine.id === "unity")?.status).toBe("endpoint_not_configured");
    expect(catalog.find(engine => engine.id === "gdevelop")?.status).toBe("plugin_missing");
    expect(catalog.find(engine => engine.id === "blender")?.status).toBe("endpoint_not_configured");
    expect(catalog.find(engine => engine.id === "houdini")?.status).toBe("endpoint_not_configured");
    expect(catalog.every(engine => engine.endpointConfigured === false)).toBe(true);
  });

  it("maps Unity, Unreal and Godot to the shared GameDev MCP host", () => {
    const catalog = getEngineCatalog({ OMEGA_GAMEDEV_MCP_URL: "http://127.0.0.1:8080/p/0123abcd" });
    for (const id of ["unity", "unreal", "godot"] as const) {
      expect(catalog.find(engine => engine.id === id)?.status).toBe("shared_host_configured_unverified");
    }
    expect(catalog.find(engine => engine.id === "gdevelop")?.status).toBe("plugin_missing");
  });

  it("rejects a shared engine host without a project pin", () => {
    const catalog = getEngineCatalog({ OMEGA_GAMEDEV_MCP_URL: "http://127.0.0.1:8080/" });
    for (const id of ["unity", "unreal", "godot"] as const) {
      expect(catalog.find(engine => engine.id === id)?.status).toBe("endpoint_not_configured");
    }
  });

  it("supports the separate Unity Python MCP host without conflating it with the shared host", () => {
    const catalog = getEngineCatalog({ OMEGA_UNITY_PYTHON_MCP_URL: "http://localhost:9000/mcp" });
    expect(catalog.find(engine => engine.id === "unity")?.status).toBe("independent_host_configured_unverified");
    expect(catalog.find(engine => engine.id === "unreal")?.status).toBe("endpoint_not_configured");
  });

  it("rejects insecure non-loopback HTTP and credentials embedded in endpoint URLs", () => {
    const catalog = getEngineCatalog({
      OMEGA_GAMEDEV_MCP_URL: "http://192.0.2.10:8080/mcp",
      OMEGA_UNITY_PYTHON_MCP_URL: "https://user:password@example.com/mcp"
    });
    expect(catalog.every(engine => engine.endpointConfigured === false)).toBe(true);
  });

  it("accepts HTTPS endpoints and a separately configured GDevelop MCP adapter", () => {
    const catalog = getEngineCatalog({
      OMEGA_GAMEDEV_MCP_URL: "https://engine-gateway.example/p/0123abcd",
      OMEGA_GDEVELOP_MCP_URL: "https://gdevelop-gateway.example/mcp"
    });
    expect(catalog.find(engine => engine.id === "unreal")?.endpointConfigured).toBe(true);
    expect(catalog.find(engine => engine.id === "gdevelop")?.status).toBe("independent_host_configured_unverified");
  });

  it("configures Blender and Houdini through separate host endpoints", () => {
    const catalog = getEngineCatalog({
      OMEGA_BLENDER_MCP_URL: "https://blender-gateway.example/mcp",
      OMEGA_HOUDINI_MCP_URL: "http://localhost:9002/mcp"
    });
    expect(catalog.find(engine => engine.id === "blender")?.endpointConfigured).toBe(true);
    expect(catalog.find(engine => engine.id === "houdini")?.endpointConfigured).toBe(true);
    expect(catalog.find(engine => engine.id === "unity")?.endpointConfigured).toBe(false);
  });

  it("returns immutable catalog records", () => {
    const catalog = getEngineCatalog({});
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog[0])).toBe(true);
    expect(Object.isFrozen(catalog[0]?.capabilities)).toBe(true);
  });
});
