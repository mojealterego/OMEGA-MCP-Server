import { hasProjectPinnedMcpPath, validateMcpEndpoint } from "./fabric-catalog.js";

export type EngineId = "unity" | "unreal" | "godot" | "gdevelop" | "blender" | "houdini";

export type EngineAdapterStatus =
  | "shared_host_configured_unverified"
  | "independent_host_configured_unverified"
  | "plugin_missing"
  | "endpoint_not_configured";

export interface EngineAdapterRecord {
  readonly id: EngineId;
  readonly displayName: string;
  readonly host: "gamedev-mcp-server" | "unity-mcp-python" | "gdevelop-adapter" | "blender-mcp" | "houdini-mcp";
  readonly status: EngineAdapterStatus;
  readonly endpointConfigured: boolean;
  readonly canonicalPluginRepository: string | null;
  readonly alternatePluginRepositories: readonly string[];
  readonly capabilities: readonly string[];
  readonly notes: string;
}

const ENGINE_DEFINITIONS: readonly Omit<EngineAdapterRecord, "status" | "endpointConfigured">[] = [
  {
    id: "unity",
    displayName: "Unity",
    host: "gamedev-mcp-server",
    canonicalPluginRepository: "https://github.com/mojealterego/Unity-MCP2",
    alternatePluginRepositories: ["https://github.com/mojealterego/unity-mcp"],
    capabilities: ["editor", "scenes", "gameobjects", "components", "assets", "scripts", "tests", "profiler", "screenshots"],
    notes: "Unity-MCP2 is the account fork of IvanMurzak/Unity-MCP and consumes the shared GameDev MCP host. The Python unity-mcp fork is a separate FastMCP architecture and must remain a separately selected adapter."
  },
  {
    id: "unreal",
    displayName: "Unreal Engine",
    host: "gamedev-mcp-server",
    canonicalPluginRepository: "https://github.com/mojealterego/Unreal-MCP",
    alternatePluginRepositories: [],
    capabilities: ["editor", "actors", "components", "levels", "assets", "blueprints", "source", "screenshots", "runtime-opt-in"],
    notes: "Unreal-MCP is the account fork of IvanMurzak/Unreal-MCP; its C++ editor plugin and .NET sidecar connect through the shared GameDev MCP host."
  },
  {
    id: "godot",
    displayName: "Godot",
    host: "gamedev-mcp-server",
    canonicalPluginRepository: "https://github.com/IvanMurzak/Godot-MCP",
    alternatePluginRepositories: ["https://github.com/mojealterego/Godot-AI-Tools-Template"],
    capabilities: ["editor", "scenes", "nodes", "resources", "visual-scripting"],
    notes: "The runtime plugin is the external IvanMurzak/Godot-MCP upstream. The account-owned Godot-AI-Tools-Template is only a source-only extension-authoring template, not the server. Godot Orchestrator is a separate visual-scripting addon."
  },
  {
    id: "blender",
    displayName: "Blender",
    host: "blender-mcp",
    canonicalPluginRepository: null,
    alternatePluginRepositories: [],
    capabilities: ["scene-inspection", "objects", "meshes", "materials", "modifiers", "geometry-nodes", "rigging", "animation", "rendering", "asset-export"],
    notes: "Independent Blender MCP endpoint. Configuration alone does not prove an installed plugin or active editor session."
  },
  {
    id: "houdini",
    displayName: "Houdini",
    host: "houdini-mcp",
    canonicalPluginRepository: null,
    alternatePluginRepositories: [],
    capabilities: ["scene-inspection", "nodes", "procedural-geometry", "simulation", "vfx", "rendering", "asset-export"],
    notes: "Independent Houdini MCP endpoint. Configuration alone does not prove a running Houdini session."
  },
  {
    id: "gdevelop",
    displayName: "GDevelop",
    host: "gdevelop-adapter",
    canonicalPluginRepository: null,
    alternatePluginRepositories: ["https://github.com/mojealterego/GDevelop"],
    capabilities: ["project-inspection", "events", "objects", "layouts", "extensions", "preview"],
    notes: "The owned GDevelop repository is the engine source fork. No owned GDevelop MCP plugin/server was found; a dedicated adapter is required before live routing."
  }
];

export function getEngineCatalog(env: NodeJS.ProcessEnv = process.env): readonly EngineAdapterRecord[] {
  const sharedEndpoint = hasProjectPinnedMcpPath(env.OMEGA_GAMEDEV_MCP_URL);
  const unityPythonEndpoint = validateMcpEndpoint(env.OMEGA_UNITY_PYTHON_MCP_URL) !== undefined;

  return Object.freeze(ENGINE_DEFINITIONS.map(definition => {
    const endpointConfigured = definition.id === "unity"
      ? sharedEndpoint || unityPythonEndpoint
      : definition.id === "gdevelop"
        ? validateMcpEndpoint(env.OMEGA_GDEVELOP_MCP_URL) !== undefined
        : definition.id === "blender"
          ? validateMcpEndpoint(env.OMEGA_BLENDER_MCP_URL) !== undefined
          : definition.id === "houdini"
            ? validateMcpEndpoint(env.OMEGA_HOUDINI_MCP_URL) !== undefined
            : sharedEndpoint;

    let status: EngineAdapterStatus;
    if (definition.id === "gdevelop" && !env.OMEGA_GDEVELOP_MCP_URL) {
      status = "plugin_missing";
    } else if (definition.id === "unity" && unityPythonEndpoint && !sharedEndpoint) {
      status = "independent_host_configured_unverified";
    } else if (endpointConfigured && definition.host === "gamedev-mcp-server") {
      status = "shared_host_configured_unverified";
    } else if (endpointConfigured) {
      status = "independent_host_configured_unverified";
    } else {
      status = "endpoint_not_configured";
    }

    return Object.freeze({
      ...definition,
      alternatePluginRepositories: Object.freeze([...definition.alternatePluginRepositories]),
      capabilities: Object.freeze([...definition.capabilities]),
      endpointConfigured,
      status
    });
  }));
}
