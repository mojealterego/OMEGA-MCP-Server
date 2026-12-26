import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { BoundedScheduler } from "../core/scheduler.js";
import type { TelemetrySink } from "../core/telemetry.js";
import {
  FABRIC_ADAPTERS,
  getFabricCatalog,
  getMcpProjectPin,
  isFabricAdapterId,
  isFabricToolAllowed,
  hasProjectPinnedMcpPath,
  validateMcpEndpoint,
  type FabricAdapterDefinition,
  type FabricToolAccess
} from "./fabric-catalog.js";

const MAX_TOOL_COUNT = 256;
const MAX_TOOL_SCHEMA_BYTES = 512 * 1024;
const MAX_TOOL_ARGUMENT_BYTES = 256 * 1024;
const MAX_TOOL_RESULT_BYTES = 1024 * 1024;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
const SAFE_BASE_ENV = ["PATH", "HOME", "USERPROFILE", "TMP", "TEMP", "SYSTEMROOT", "WINDIR"] as const;
const FORBIDDEN_FORWARDED_ENV = new Set(["NODE_OPTIONS", "PYTHONPATH", "PYTHONHOME", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "BASH_ENV", "ENV", "SHELL"]);

export interface FabricToolSummary {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

interface UpstreamClient {
  readonly client: Client;
  readonly close: () => Promise<void>;
}

function boundedJson(value: unknown, maximum: number, label: string): string {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new Error(`${label} is not JSON serializable`);
  }
  if (typeof encoded !== "string" || Buffer.byteLength(encoded, "utf8") > maximum) {
    throw new Error(`${label} exceeds the configured size limit`);
  }
  return encoded;
}

function adapterDefinition(id: string): FabricAdapterDefinition {
  if (!isFabricAdapterId(id)) throw new Error("Unknown fabric adapter");
  const definition = FABRIC_ADAPTERS.find(item => item.id === id);
  if (!definition) throw new Error("Unknown fabric adapter");
  return definition;
}

export function allowedAgentEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = { PYTHONUNBUFFERED: "1" };
  for (const name of SAFE_BASE_ENV) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0 && value.length <= 8192) result[name] = value;
  }
  const requested = env.OMEGA_GAMEDEV_AGENT_FORWARD_ENV ?? "";
  if (requested.length > 2048) throw new Error("GameDev Agent environment allowlist is too long");
  const names = requested.split(",").map(item => item.trim()).filter(Boolean);
  if (names.length > 64 || new Set(names).size !== names.length || names.some(name => !ENV_NAME.test(name) || FORBIDDEN_FORWARDED_ENV.has(name))) {
    throw new Error("GameDev Agent environment allowlist is invalid");
  }
  for (const name of names) {
    if (SAFE_BASE_ENV.includes(name as (typeof SAFE_BASE_ENV)[number]) || name === "PYTHONUNBUFFERED") continue;
    const value = env[name];
    if (typeof value === "string" && value.length <= 8192) result[name] = value;
  }
  return result;
}

export async function validateNewMathEngineRoot(rawRoot: string | undefined): Promise<string> {
  if (!rawRoot || rawRoot.trim() === "" || rawRoot.length > 2048 || !isAbsolute(rawRoot)) {
    throw new Error("New Math Engine root must be configured as an absolute local path");
  }
  const root = await realpath(rawRoot);
  const required = [
    "README.md",
    "releases/v64/release.json",
    "releases/v65/EXECUTION_STATUS.md",
    "src/msc2020-00a05/v64_gate.json",
    "src/msc2020-00a05/run_v65_checks.py",
    "src/msc2020-00a05/pra65_task_queue.py",
    "src/msc2020-00a05/pra65_machine_obligations.py",
    "integrations/omega-mcp/server.py"
  ] as const;
  const resolved = await Promise.all(required.map(async relativePath => {
    const target = await realpath(resolve(root, relativePath));
    const rel = relative(root, target);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("New Math Engine package contains a path outside its root");
    }
    const metadata = await stat(target);
    if (!metadata.isFile() || metadata.size > 2 * 1024 * 1024) {
      throw new Error("New Math Engine package contains an invalid or oversized required artifact");
    }
    return { relativePath, target };
  }));
  const files = new Map(resolved.map(item => [item.relativePath, item.target]));
  const [readme, releaseText, gateText, acceptance] = await Promise.all([
    readFile(files.get("README.md")!, { encoding: "utf8" }),
    readFile(files.get("releases/v64/release.json")!, { encoding: "utf8" }),
    readFile(files.get("src/msc2020-00a05/v64_gate.json")!, { encoding: "utf8" }),
    readFile(files.get("releases/v65/EXECUTION_STATUS.md")!, { encoding: "utf8" })
  ]);
  if (Buffer.byteLength(readme, "utf8") > 256 * 1024 ||
      Buffer.byteLength(releaseText, "utf8") > 64 * 1024 ||
      Buffer.byteLength(gateText, "utf8") > 256 * 1024 ||
      Buffer.byteLength(acceptance, "utf8") > 256 * 1024) {
    throw new Error("New Math Engine package metadata exceeds its size limit");
  }
  let release: unknown;
  let gate: unknown;
  try {
    release = JSON.parse(releaseText);
    gate = JSON.parse(gateText);
  } catch {
    throw new Error("New Math Engine release metadata is malformed");
  }
  if (!readme.startsWith("# New Math Engine") ||
      release === null || typeof release !== "object" ||
      !("version" in release) || release.version !== 64 ||
      !("msc" in release) || release.msc !== "00A05" ||
      !("status" in release) || release.status !== "PARTIAL_G1" ||
      !("full_gate_exit" in release) || release.full_gate_exit !== 2 ||
      gate === null || typeof gate !== "object" ||
      !("full_acceptance" in gate) || gate.full_acceptance !== false ||
      !acceptance.includes("IN PROGRESS — NOT ACCEPTED") ||
      !acceptance.toLowerCase().includes("no machine proof certificate")) {
    throw new Error("New Math Engine release or open-proof acceptance state is not the reviewed version");
  }
  return root;
}

function allowedNewMathEngineEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = { PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" };
  for (const name of SAFE_BASE_ENV) {
    const value = env[name];
    if (typeof value === "string" && value.length > 0 && value.length <= 8192) result[name] = value;
  }
  return result;
}

export async function validateGameDevAgentRoot(rawRoot: string | undefined): Promise<string> {
  if (!rawRoot || rawRoot.trim() === "" || rawRoot.length > 2048 || !isAbsolute(rawRoot)) {
    throw new Error("GameDev Agent root must be configured as an absolute local path");
  }
  const root = await realpath(rawRoot);
  const manifestPath = await realpath(join(root, "plugin.json"));
  const serverPath = await realpath(join(root, "runtime", "server.py"));
  const registryPath = await realpath(join(root, "agents", "registry.json"));
  for (const target of [manifestPath, serverPath, registryPath]) {
    const rel = relative(root, target);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("GameDev Agent package contains a path outside its root");
    }
  }
  const [manifestStat, serverStat, registryStat] = await Promise.all([
    stat(manifestPath),
    stat(serverPath),
    stat(registryPath)
  ]);
  if (!manifestStat.isFile() || !serverStat.isFile() || !registryStat.isFile() ||
      manifestStat.size > 64 * 1024 || registryStat.size > 256 * 1024) {
    throw new Error("GameDev Agent package metadata or runtime entry is not a bounded regular file");
  }
  const [manifestText, registryText] = await Promise.all([
    readFile(manifestPath, { encoding: "utf8" }),
    readFile(registryPath, { encoding: "utf8" })
  ]);
  const manifest: unknown = JSON.parse(manifestText);
  const registry: unknown = JSON.parse(registryText);
  if (manifest === null || typeof manifest !== "object" || !("name" in manifest) || manifest.name !== "awesome-gamedev-agent") {
    throw new Error("GameDev Agent package identity is invalid");
  }
  if (registry === null || typeof registry !== "object" || !("agents" in registry) ||
      !Array.isArray(registry.agents) || registry.agents.length !== 24 ||
      registry.agents.some(agent => agent === null || typeof agent !== "object" || !("id" in agent) ||
        typeof agent.id !== "string" || !/^[a-z][a-z0-9_]{1,63}$/.test(agent.id))) {
    throw new Error("GameDev Agent role registry is invalid");
  }
  return root;
}

export class FabricGateway {
  private readonly connectionStates = new Map<string, "connected" | "connection_error">();

  constructor(
    private readonly scheduler: BoundedScheduler,
    private readonly telemetry: TelemetrySink,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly deadlineMs = 30_000
  ) {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 120_000) {
      throw new Error("Fabric gateway deadline must be between 1 and 120000 ms");
    }
  }

  catalog() {
    return getFabricCatalog(this.env, this.connectionStates);
  }

  async listTools(adapterId: string, projectId?: string) {
    return this.run(adapterId, projectId, async client => {
      const result = await client.listTools();
      if (!Array.isArray(result.tools) || result.tools.length > MAX_TOOL_COUNT) {
        throw new Error("Upstream tool catalog exceeds its item limit");
      }
      const tools: FabricToolSummary[] = result.tools.map(tool => ({
        name: tool.name,
        description: (tool.description ?? "").slice(0, 1000),
        inputSchema: tool.inputSchema,
        ...(tool.annotations === undefined ? {} : { annotations: {
          ...(tool.annotations.readOnlyHint === undefined ? {} : { readOnlyHint: tool.annotations.readOnlyHint }),
          ...(tool.annotations.destructiveHint === undefined ? {} : { destructiveHint: tool.annotations.destructiveHint }),
          ...(tool.annotations.idempotentHint === undefined ? {} : { idempotentHint: tool.annotations.idempotentHint }),
          ...(tool.annotations.openWorldHint === undefined ? {} : { openWorldHint: tool.annotations.openWorldHint })
        } })
      }));
      boundedJson(tools, MAX_TOOL_SCHEMA_BYTES, "Upstream tool catalog");
      return Object.freeze({ adapterId, count: tools.length, tools: Object.freeze(tools) });
    });
  }

  async callTool(input: {
    readonly adapterId: string;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
    readonly access: FabricToolAccess;
    readonly confirmDestructive?: boolean;
    readonly confirmExternal?: boolean;
    readonly projectId?: string;
  }) {
    if (!TOOL_NAME.test(input.toolName)) throw new Error("Invalid upstream tool name");
    boundedJson(input.arguments, MAX_TOOL_ARGUMENT_BYTES, "Upstream tool arguments");
    return this.run(input.adapterId, input.projectId, async client => {
      const catalog = await client.listTools();
      if (!Array.isArray(catalog.tools) || catalog.tools.length > MAX_TOOL_COUNT) {
        throw new Error("Upstream tool catalog exceeds its item limit");
      }
      boundedJson(catalog.tools, MAX_TOOL_SCHEMA_BYTES, "Upstream tool catalog");
      const matching = catalog.tools.filter(item => item.name === input.toolName);
      if (matching.length !== 1) throw new Error("Upstream tool was not uniquely discovered");
      const selected = matching[0];
      const confirmation = input.access === "external" ? input.confirmExternal === true : input.confirmDestructive === true;
      if (!selected || !isFabricToolAllowed(input.access, selected.annotations, confirmation)) {
        throw new Error("Upstream tool access is denied by its declared safety annotations");
      }
      const output = await client.callTool({ name: input.toolName, arguments: input.arguments });
      boundedJson(output, MAX_TOOL_RESULT_BYTES, "Upstream tool result");
      return output;
    });
  }

  private async run<T>(adapterId: string, projectId: string | undefined, operation: (client: Client) => Promise<T>): Promise<T> {
    const definition = adapterDefinition(adapterId);
    if (projectId !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(projectId))) {
      throw new Error("Invalid project identity");
    }
    let schedulingProjectId = projectId ?? "default";
    if (definition.id === "gamedev-shared") {
      const configuredPin = getMcpProjectPin(this.env[definition.endpointEnv ?? ""]);
      if (!configuredPin || projectId?.toLowerCase() !== configuredPin) {
        throw new Error("Shared GameDev MCP calls require projectId equal to the configured endpoint's project pin");
      }
      schedulingProjectId = configuredPin;
    }
    const started = performance.now();
    try {
      const value = await this.scheduler.schedule(async signal => {
        const upstream = await this.connect(definition, signal);
        try {
          if (signal.aborted) throw signal.reason ?? new Error("Fabric operation cancelled");
          return await operation(upstream.client);
        } finally {
          await upstream.close();
        }
      }, {
        deadlineMs: definition.id === "math-engine" ? 120_000 : this.deadlineMs,
        serialKey: `fabric:${adapterId}:${schedulingProjectId}`
      });
      this.connectionStates.set(adapterId, "connected");
      this.telemetry.emit({ event: "fabric_upstream_call", outcome: "success", durationMs: performance.now() - started });
      return value;
    } catch (error) {
      this.connectionStates.set(adapterId, "connection_error");
      this.telemetry.emit({ event: "fabric_upstream_call", outcome: "error", durationMs: performance.now() - started });
      if (error instanceof Error && /size limit|access is denied|tool name|project identity|uniquely discovered|unknown fabric adapter/i.test(error.message)) {
        throw error;
      }
      throw new Error("Fabric upstream operation failed; credentials and remote error details were suppressed");
    }
  }

  private async connect(definition: FabricAdapterDefinition, signal: AbortSignal): Promise<UpstreamClient> {
    const client = new Client({ name: "omega-fabric-gateway", version: "0.1.0" }, { versionNegotiation: { mode: "auto" } });
    if (definition.kind === "local-stdio") {
      const root = definition.id === "gamedev-agent"
        ? await validateGameDevAgentRoot(this.env[definition.rootEnv ?? ""])
        : definition.id === "math-engine"
          ? await validateNewMathEngineRoot(this.env[definition.rootEnv ?? ""])
          : (() => { throw new Error("No local process binding exists for this adapter"); })();
      const isGameDevAgent = definition.id === "gamedev-agent";
      const transport = new StdioClientTransport({
        command: process.platform === "win32" ? "python" : "python3",
        args: isGameDevAgent
          ? ["-B", "-m", "runtime.server"]
          : ["-B", "integrations/omega-mcp/server.py"],
        cwd: root,
        env: isGameDevAgent
          ? allowedAgentEnvironment(this.env)
          : allowedNewMathEngineEnvironment(this.env),
        stderr: "pipe"
      });
      transport.stderr?.on("data", () => {
        this.telemetry.emit({ event: "fabric_upstream_stderr", outcome: "error" });
      });
      const abortConnection = (): void => { void client.close().catch(() => undefined); };
      signal.addEventListener("abort", abortConnection, { once: true });
      try {
        await client.connect(transport);
        if (signal.aborted) throw signal.reason ?? new Error("Fabric operation cancelled");
        return { client, close: async () => {
          signal.removeEventListener("abort", abortConnection);
          await client.close();
        } };
      } catch (error) {
        signal.removeEventListener("abort", abortConnection);
        await client.close().catch(() => undefined);
        throw error;
      }
    }

    const rawEndpoint = this.env[definition.endpointEnv ?? ""];
    const endpoint = validateMcpEndpoint(rawEndpoint);
    if (!endpoint) throw new Error("Upstream endpoint is not configured or is unsafe");
    if (definition.id === "gamedev-shared" && !hasProjectPinnedMcpPath(endpoint)) {
      throw new Error("Shared GameDev MCP endpoint must contain a valid /p/<8-hex-project-pin> path");
    }
    const token = this.env[definition.tokenEnv ?? ""];
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") {
      throw new Error("Insecure upstream transport is blocked");
    }
    if (parsed.protocol === "https:" && (!token || token.length < 32 || token.length > 4096)) {
      throw new Error("Remote HTTPS MCP upstream requires an explicit bearer token");
    }
    if (token !== undefined && token.length > 4096) throw new Error("Upstream bearer token exceeds its size limit");
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    const transport = new StreamableHTTPClientTransport(parsed, {
      requestInit: { headers, signal },
      redirectPolicy: "same-origin"
    });
    try {
      await client.connect(transport);
      return { client, close: async () => { await client.close(); } };
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }
}
