import { isIP } from "node:net";

export type FabricAdapterKind = "local-stdio" | "streamable-http";
export type FabricAdapterStatus =
  | "not_configured"
  | "configured_unverified"
  | "connected"
  | "connection_error";

export interface FabricAdapterDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly domain: "gamedev" | "engine" | "math" | "assets" | "knowledge";
  readonly kind: FabricAdapterKind;
  readonly endpointEnv?: string;
  readonly tokenEnv?: string;
  readonly rootEnv?: string;
  readonly notes: string;
}

export interface FabricAdapterView extends FabricAdapterDefinition {
  readonly status: FabricAdapterStatus;
  readonly endpointConfigured: boolean;
  readonly authConfigured: boolean;
}

export const FABRIC_ADAPTERS: readonly FabricAdapterDefinition[] = Object.freeze([
  Object.freeze({
    id: "gamedev-agent",
    displayName: "Awesome GameDev Agent",
    domain: "gamedev",
    kind: "local-stdio",
    rootEnv: "OMEGA_GAMEDEV_AGENT_ROOT",
    notes: "Starts only the pinned local Python package runtime through a fixed python3 command; does not spawn model-supplied commands."
  }),
  Object.freeze({
    id: "gamedev-shared",
    displayName: "Shared GameDev MCP host",
    domain: "engine",
    kind: "streamable-http",
    endpointEnv: "OMEGA_GAMEDEV_MCP_URL",
    tokenEnv: "OMEGA_GAMEDEV_MCP_TOKEN",
    notes: "mojealterego/GameDev-MCP-Server (Apache-2.0 fork of IvanMurzak/GameDev-MCP-Server). Local Streamable HTTP host; configure a strict /p/<8-hex-project-pin> path. Unity-MCP2, Unreal-MCP and the upstream Godot plugin connect over SignalR."
  }),
  Object.freeze({
    id: "unity-python",
    displayName: "Unity Python MCP",
    domain: "engine",
    kind: "streamable-http",
    endpointEnv: "OMEGA_UNITY_PYTHON_MCP_URL",
    tokenEnv: "OMEGA_UNITY_PYTHON_MCP_TOKEN",
    notes: "Independent FastMCP/WebSocket integration; kept separate from the shared SignalR host."
  }),
  Object.freeze({
    id: "blender",
    displayName: "Blender MCP",
    domain: "engine",
    kind: "streamable-http",
    endpointEnv: "OMEGA_BLENDER_MCP_URL",
    tokenEnv: "OMEGA_BLENDER_MCP_TOKEN",
    notes: "Optional independent MCP bridge; an endpoint entry does not prove a Blender session is connected."
  }),
  Object.freeze({
    id: "houdini",
    displayName: "Houdini MCP",
    domain: "engine",
    kind: "streamable-http",
    endpointEnv: "OMEGA_HOUDINI_MCP_URL",
    tokenEnv: "OMEGA_HOUDINI_MCP_TOKEN",
    notes: "Optional independent MCP bridge for procedural geometry and simulation."
  }),
  Object.freeze({
    id: "gdevelop",
    displayName: "GDevelop MCP",
    domain: "engine",
    kind: "streamable-http",
    endpointEnv: "OMEGA_GDEVELOP_MCP_URL",
    tokenEnv: "OMEGA_GDEVELOP_MCP_TOKEN",
    notes: "A dedicated GDevelop MCP server is not included in the supplied materials; configure only after deploying a real adapter."
  }),
  Object.freeze({
    id: "math-engine",
    displayName: "New Math Engine — local repository bridge",
    domain: "math",
    kind: "local-stdio",
    rootEnv: "OMEGA_NEW_MATH_ENGINE_ROOT",
    notes: "Starts the fixed integrations/omega-mcp/server.py bridge from the validated private New-Math-Engine checkout. Exposes exact v64/v65 status and the fixed offline v65 focused-test runner; it does not claim proof acceptance."
  }),
  Object.freeze({
    id: "math-remote",
    displayName: "External Mathematical MCP Service",
    domain: "math",
    kind: "streamable-http",
    endpointEnv: "OMEGA_MATH_MCP_URL",
    tokenEnv: "OMEGA_MATH_MCP_TOKEN",
    notes: "Optional independent remote mathematical MCP service; kept separate from the local New Math Engine repository bridge."
  }),
  Object.freeze({
    id: "asset-pipeline",
    displayName: "3D Asset Pipeline",
    domain: "assets",
    kind: "streamable-http",
    endpointEnv: "OMEGA_ASSET_MCP_URL",
    tokenEnv: "OMEGA_ASSET_MCP_TOKEN",
    notes: "Optional asset ingestion, provenance, conversion and validation service."
  }),
  Object.freeze({
    id: "knowledge-projects",
    displayName: "Knowledge & Projects P17",
    domain: "knowledge",
    kind: "streamable-http",
    endpointEnv: "OMEGA_KNOWLEDGE_MCP_URL",
    tokenEnv: "OMEGA_KNOWLEDGE_MCP_TOKEN",
    notes: "Optional knowledge/model-routing host; keep provider credentials local to the service."
  })
]);

const ADAPTER_IDS = new Set(FABRIC_ADAPTERS.map(item => item.id));

export function isFabricAdapterId(value: string): value is (typeof FABRIC_ADAPTERS)[number]["id"] {
  return ADAPTER_IDS.has(value);
}

export function getMcpProjectPin(value: string | undefined): string | undefined {
  const validated = validateMcpEndpoint(value);
  if (!validated) return undefined;
  const segments = new URL(validated).pathname.split("/").filter(Boolean);
  let pin: string | undefined;
  for (let index = 0; index + 1 < segments.length; index++) {
    if (segments[index]?.toLowerCase() === "p" && /^[a-fA-F0-9]{8}$/.test(segments[index + 1] ?? "")) {
      pin = (segments[index + 1] ?? "").toLowerCase();
    }
  }
  return pin;
}

export function hasProjectPinnedMcpPath(value: string | undefined): boolean {
  return getMcpProjectPin(value) !== undefined;
}

export function validateMcpEndpoint(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  if (value.length > 2048) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return undefined;
    if (parsed.protocol === "https:") return parsed.toString();
    if (parsed.protocol !== "http:") return undefined;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || (isIP(host) === 6 && host === "::1")) {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function getFabricCatalog(
  env: NodeJS.ProcessEnv = process.env,
  connectionStates: ReadonlyMap<string, "connected" | "connection_error"> = new Map()
): readonly FabricAdapterView[] {
  return Object.freeze(FABRIC_ADAPTERS.map(definition => {
    const endpoint = validateMcpEndpoint(env[definition.endpointEnv ?? ""]);
    const endpointConfigured = definition.kind === "local-stdio"
      ? typeof env[definition.rootEnv ?? ""] === "string" && (env[definition.rootEnv ?? ""] ?? "").trim() !== ""
      : definition.id === "gamedev-shared"
        ? hasProjectPinnedMcpPath(env[definition.endpointEnv ?? ""])
        : endpoint !== undefined;
    const token = env[definition.tokenEnv ?? ""];
    const authConfigured = definition.kind === "local-stdio" || (
      endpoint !== undefined &&
      (new URL(endpoint).protocol !== "https:"
        ? token === undefined || token.length <= 4096
        : typeof token === "string" && token.length >= 32 && token.length <= 4096)
    );
    const last = connectionStates.get(definition.id);
    const status: FabricAdapterStatus = endpointConfigured && authConfigured
      ? (last ?? "configured_unverified")
      : "not_configured";
    return Object.freeze({ ...definition, endpointConfigured, authConfigured, status });
  }));
}

export type FabricToolAccess = "read" | "write" | "external" | "execute";

export interface FabricToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly openWorldHint?: boolean;
}

export function isFabricToolAllowed(
  access: FabricToolAccess,
  annotations: FabricToolAnnotations | undefined,
  confirmDestructive = false
): boolean {
  if (access === "read") return annotations?.readOnlyHint === true && annotations.destructiveHint !== true;
  if (access === "execute") return annotations?.destructiveHint === true && annotations.readOnlyHint !== true && confirmDestructive;
  if (access === "external") {
    return annotations?.readOnlyHint === false &&
      annotations.destructiveHint === false &&
      annotations.openWorldHint === true &&
      confirmDestructive;
  }
  return access === "write" &&
    annotations?.readOnlyHint === false &&
    annotations.destructiveHint === false &&
    annotations.openWorldHint !== true;
}
