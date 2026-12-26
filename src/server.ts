import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { loadConfig } from "./config.js";
import { BoundedScheduler } from "./core/scheduler.js";
import { ReadThroughCache } from "./core/cache.js";
import { AdapterRegistry } from "./adapters/registry.js";
import { getEngineCatalog } from "./adapters/engine-catalog.js";
import { StderrTelemetry } from "./core/telemetry.js";
import { hasRequiredScopes, type McpCallerIdentity } from "./core/auth.js";
import { runtimeMetrics } from "./core/metrics.js";
import { OMEGA_HTTP_SCOPES } from "./http/clients.js";
import type { CredentialManagementPort } from "./http/credential-store.js";
import type { CredentialReplicationSyncPort } from "./http/replication.js";
import { AetherResearchEngine, JsonResearchStore, RESEARCH_PHASES } from "./research/engine.js";
import { createGitHubRepositoryAdapter } from "./research/github.js";
import { renderResearchReportMarkdown } from "./research/report.js";
import { createGitLabRepositoryAdapter } from "./research/gitlab.js";
import { FabricGateway } from "./adapters/fabric-gateway.js";
import { loadMathRepositoryCatalog, searchMathRepositoryCatalog } from "./adapters/math-repository-catalog.js";

const config = loadConfig();
const telemetry = new StderrTelemetry();
const scheduler = new BoundedScheduler(config.maxConcurrent, config.maxQueue);
const cache = new ReadThroughCache<unknown>(config.cacheTtlMs, config.cacheMaxEntries);
const adapters = new AdapterRegistry();
const researchEngine = new AetherResearchEngine(new JsonResearchStore(process.env.AETHER_RESEARCH_STORE_PATH ?? ".omega-state/aether-research.json"));
const repositoryAdapter = createGitHubRepositoryAdapter();
const gitLabRepositoryAdapter = createGitLabRepositoryAdapter();
const fabricGateway = new FabricGateway(scheduler, telemetry, process.env, config.defaultDeadlineMs);
const fabricAdapterIds = ["gamedev-agent", "gamedev-shared", "unity-python", "blender", "houdini", "gdevelop", "math-engine", "math-remote", "asset-pipeline", "knowledge-projects"] as const;

for (const id of ["server-cas", "ocaf", "knowledge-projects", "omega-x", "newgpt", "omnicore"]) {
  adapters.register({ id, capabilities: [], enabled: false, status: "not_implemented" });
}

export type TransportMode = "stdio" | "streamable-http";

export function createOmegaMcpServer(
  transportMode: TransportMode,
  authInfo?: McpCallerIdentity,
  credentialManager?: CredentialManagementPort,
  credentialReplication?: CredentialReplicationSyncPort
): McpServer {
  const server = new McpServer({ name: "omega-mcp-server", version: "0.1.0" });
  const credentialManagerPort = credentialManager;
  const credentialReplicationPort = credentialReplication;

  const triggerCredentialReplication = (): void => {
    if (credentialReplication === undefined) return;
    void credentialReplication.syncNow().then(result => {
      telemetry.emit({
        event: "credential_replication_publish",
        outcome: result.peers.every(peer => peer.status === "synced") ? "success" : "error"
      });
    }).catch(() => {
      telemetry.emit({ event: "credential_replication_publish", outcome: "error" });
    });
  };

  server.registerTool("omega_health", {
    description: "Return OMEGA MCP Server liveness and implementation status.",
    inputSchema: {},
    ...(transportMode === "stdio" ? {} : {
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "system.health"])
        ? undefined
        : { scopes: ["mcp.invoke", "system.health"] as const }
    })
  }, async () => ({
    content: [{ type: "text", text: JSON.stringify({
      status: "ok",
      service: "omega-mcp-server",
      version: "0.1.0",
      transport: transportMode,
      adapters: adapters.list().map(({ id, status }) => ({ id, status }))
    }) }]
  }));

  server.registerTool("omega_runtime_stats", {
    description: "Return bounded scheduler, cache and HTTP latency statistics. No payloads or credentials are exposed.",
    inputSchema: {},
    ...(transportMode === "stdio" ? {} : {
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "runtime.read"])
        ? undefined
        : { scopes: ["mcp.invoke", "runtime.read"] as const }
    })
  }, async () => ({
    content: [{ type: "text", text: JSON.stringify({
      scheduler: scheduler.stats,
      cache: { entries: cache.size, maxEntries: config.cacheMaxEntries },
      http: runtimeMetrics.snapshot()
    }) }]
  }));

  server.registerTool("omega_engine_catalog", {
    description: "List game-engine adapter metadata and syntactically configured endpoints. This is discovery only; no endpoint or editor session is claimed connected.",
    inputSchema: {},
    ...(transportMode === "stdio" ? {} : {
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "runtime.read"])
        ? undefined
        : { scopes: ["mcp.invoke", "runtime.read"] as const }
    })
  }, async () => ({
    content: [{ type: "text", text: JSON.stringify({
      engines: getEngineCatalog().map(engine => ({
        id: engine.id,
        displayName: engine.displayName,
        host: engine.host,
        status: engine.status,
        endpointConfigured: engine.endpointConfigured,
        canonicalPluginRepository: engine.canonicalPluginRepository,
        alternatePluginRepositories: engine.alternatePluginRepositories,
        capabilities: engine.capabilities,
        notes: engine.notes
      }))
    }) }]
  }));


  const fabricReadScope = () => hasRequiredScopes(authInfo, ["mcp.invoke", "fabric.read"])
    ? undefined : { scopes: ["mcp.invoke", "fabric.read"] as const };
  const fabricWriteScope = () => hasRequiredScopes(authInfo, ["mcp.invoke", "fabric.write"])
    ? undefined : { scopes: ["mcp.invoke", "fabric.write"] as const };
  const fabricExecuteScope = () => hasRequiredScopes(authInfo, ["mcp.invoke", "fabric.execute"])
    ? undefined : { scopes: ["mcp.invoke", "fabric.execute"] as const };

  server.registerTool("omega_fabric_catalog", {
    description: "Return the unified adapter and engine catalog. Only configuration status is shown; endpoint URLs and credentials are never disclosed and configured endpoints are not represented as connected.",
    inputSchema: {},
    ...(transportMode === "stdio" ? {} : { scopeChallenge: fabricReadScope })
  }, async () => ({
    content: [{ type: "text", text: JSON.stringify({
      adapters: fabricGateway.catalog(),
      engines: getEngineCatalog().map(engine => ({
        id: engine.id,
        displayName: engine.displayName,
        host: engine.host,
        status: engine.status,
        endpointConfigured: engine.endpointConfigured,
        canonicalPluginRepository: engine.canonicalPluginRepository,
        alternatePluginRepositories: engine.alternatePluginRepositories,
        capabilities: engine.capabilities,
        notes: engine.notes
      }))
    }) }]
  }));

  server.registerTool("omega_fabric_list_tools", {
    description: "Discover tools from a configured and authenticated upstream MCP adapter. Tool names and schemas are bounded; listing does not execute tools.",
    inputSchema: {
      adapterId: z.enum(fabricAdapterIds),
      projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/).optional().describe("For gamedev-shared, required and must exactly match the eight-hex project pin in OMEGA_GAMEDEV_MCP_URL /p/<pin>.")
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: fabricReadScope })
  }, async ({ adapterId, projectId }) => {
    try {
      const result = await fabricGateway.listTools(adapterId, projectId);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch {
      telemetry.emit({ event: "fabric_tool_discovery", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Upstream MCP tool discovery failed or was denied by policy." }] };
    }
  });

  server.registerTool("omega_fabric_read_tool", {
    description: "Call an upstream MCP tool only when it declares readOnlyHint=true and is not destructive. Arguments and results are size-limited.",
    inputSchema: {
      adapterId: z.enum(fabricAdapterIds),
      toolName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
      arguments: z.record(z.string(), z.unknown()).default({}),
      projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/).optional().describe("For gamedev-shared, required and must exactly match the eight-hex project pin in OMEGA_GAMEDEV_MCP_URL /p/<pin>.")
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: fabricReadScope })
  }, async ({ adapterId, toolName, arguments: toolArguments, projectId }) => {
    try {
      const result = await fabricGateway.callTool({
        adapterId, toolName, arguments: toolArguments, access: "read", ...(projectId ? { projectId } : {})
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch {
      telemetry.emit({ event: "fabric_tool_read", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Upstream MCP read failed or was denied by policy." }] };
    }
  });

  server.registerTool("omega_fabric_write_tool", {
    description: "Call an upstream MCP tool only when it explicitly declares readOnlyHint=false and destructiveHint=false. This scope includes bounded non-destructive GameDev Agent actions; destructive tools are denied.",
    inputSchema: {
      adapterId: z.enum(fabricAdapterIds),
      toolName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
      arguments: z.record(z.string(), z.unknown()).default({}),
      projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/).optional().describe("For gamedev-shared, required and must exactly match the eight-hex project pin in OMEGA_GAMEDEV_MCP_URL /p/<pin>.")
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: fabricWriteScope })
  }, async ({ adapterId, toolName, arguments: toolArguments, projectId }) => {
    try {
      const result = await fabricGateway.callTool({
        adapterId, toolName, arguments: toolArguments, access: "write", ...(projectId ? { projectId } : {})
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch {
      telemetry.emit({ event: "fabric_tool_write", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Upstream MCP write failed or was denied by policy." }] };
    }
  });


  server.registerTool("omega_fabric_external_tool", {
    description: "Call a non-destructive upstream MCP tool marked openWorldHint=true. This includes model-provider probes and agent runs; it requires the high-risk scope and explicit confirmExternal=true.",
    inputSchema: {
      adapterId: z.enum(fabricAdapterIds),
      toolName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
      arguments: z.record(z.string(), z.unknown()).default({}),
      confirmExternal: z.boolean().default(false),
      projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/).optional().describe("For gamedev-shared, required and must exactly match the eight-hex project pin in OMEGA_GAMEDEV_MCP_URL /p/<pin>.")
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: fabricExecuteScope })
  }, async ({ adapterId, toolName, arguments: toolArguments, confirmExternal, projectId }) => {
    try {
      const result = await fabricGateway.callTool({
        adapterId, toolName, arguments: toolArguments, access: "external",
        confirmExternal, ...(projectId ? { projectId } : {})
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch {
      telemetry.emit({ event: "fabric_tool_external", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Upstream MCP external operation failed or was denied by policy." }] };
    }
  });

  server.registerTool("omega_fabric_execute_tool", {
    description: "Call a declared destructive upstream MCP tool only with destructiveHint=true and explicit confirmDestructive=true. Use this for high-risk build, delete, publish or runtime actions.",
    inputSchema: {
      adapterId: z.enum(fabricAdapterIds),
      toolName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
      arguments: z.record(z.string(), z.unknown()).default({}),
      confirmDestructive: z.boolean().default(false),
      projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/).optional().describe("For gamedev-shared, required and must exactly match the eight-hex project pin in OMEGA_GAMEDEV_MCP_URL /p/<pin>.")
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: fabricExecuteScope })
  }, async ({ adapterId, toolName, arguments: toolArguments, confirmDestructive, projectId }) => {
    try {
      const result = await fabricGateway.callTool({
        adapterId, toolName, arguments: toolArguments, access: "execute",
        confirmDestructive, ...(projectId ? { projectId } : {})
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch {
      telemetry.emit({ event: "fabric_tool_execute", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Upstream MCP execution failed or was denied by policy." }] };
    }
  });

  server.registerTool("omega_math_repository_catalog", {
    description: "Search the exact user-supplied mathematics repository catalog (144 entries). All entries remain catalog-only and unaudited until their source repositories are inspected and tested.",
    inputSchema: {
      query: z.string().trim().max(160).optional(),
      section: z.string().trim().max(160).optional(),
      membership: z.enum(["owned_candidate", "external"]).optional(),
      mathematicalScope: z.enum(["direct", "support", "unclassified"]).optional(),
      limit: z.number().int().min(1).max(100).default(25)
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: fabricReadScope })
  }, async input => {
    try {
      const catalog = await loadMathRepositoryCatalog();
      const result = searchMathRepositoryCatalog(catalog, input);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch {
      telemetry.emit({ event: "math_repository_catalog", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Mathematical repository catalog could not be loaded or validated." }] };
    }
  });

  if (transportMode === "streamable-http" && credentialManagerPort !== undefined) {
    server.registerTool("omega_credentials_list", {
      description: "List credential identities, scopes, quotas and expiry. Never returns token material or token digests.",
      inputSchema: {},
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "credentials.manage"])
        ? undefined
        : { scopes: ["mcp.invoke", "credentials.manage"] as const }
    }, async () => {
      try {
        return {
          content: [{ type: "text", text: JSON.stringify({
            generation: credentialManagerPort.getGeneration(),
            ...(credentialManagerPort.getRole === undefined ? {} : {
              role: credentialManagerPort.getRole()
            }),
            ...(credentialManagerPort.getAuthorityEpoch === undefined ? {} : {
              authorityEpoch: credentialManagerPort.getAuthorityEpoch()
            }),
            credentials: credentialManagerPort.list().map(item => ({
              ...item,
              status: item.expiresAt > Math.floor(Date.now() / 1000) ? "active" : "expired"
            }))
          }) }]
        };
      } catch {
        telemetry.emit({ event: "credential_list", outcome: "error" });
        return { isError: true, content: [{ type: "text", text: "Credential listing failed." }] };
      }
    });

    server.registerTool("omega_credentials_issue", {
      description: "Issue a client bearer token with bounded scopes, expiry and quotas. The plaintext token is returned once and never stored.",
      inputSchema: {
        clientId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/),
        scopes: z.array(z.enum(OMEGA_HTTP_SCOPES))
          .min(1)
          .max(OMEGA_HTTP_SCOPES.length)
          .refine(values => values.some(scope => scope !== "mcp.invoke"), {
            message: "At least one capability scope is required."
          }),
        expiresInSeconds: z.number().int().min(300).max(366 * 24 * 60 * 60).default(30 * 24 * 60 * 60),
        maxConcurrentRequests: z.number().int().min(1).max(64).default(4),
        maxRequestsPerMinute: z.number().int().min(1).max(6000).default(120)
      },
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "credentials.manage"])
        ? undefined
        : { scopes: ["mcp.invoke", "credentials.manage"] as const }
    }, async ({ clientId, scopes, expiresInSeconds, maxConcurrentRequests, maxRequestsPerMinute }) => {
      try {
        const issued = await credentialManagerPort.issue({
          clientId,
          scopes,
          expiresInSeconds,
          maxConcurrentRequests,
          maxRequestsPerMinute
        });
        triggerCredentialReplication();
        telemetry.emit({ event: "credential_issue", outcome: "success" });
        return {
          content: [{ type: "text", text: JSON.stringify({
            clientId: issued.clientId,
            token: issued.token,
            expiresAt: issued.expiresAt,
            warning: "This plaintext token is shown once. Store it securely now."
          }) }]
        };
      } catch {
        telemetry.emit({ event: "credential_issue", outcome: "error" });
        return { isError: true, content: [{ type: "text", text: "Credential issuance failed. Verify the client ID, limits and registry capacity." }] };
      }
    });

    server.registerTool("omega_credentials_rotate", {
      description: "Rotate an existing client's bearer token. The previous token is invalidated as soon as the durable replacement is committed. The new plaintext token is returned once.",
      inputSchema: {
        clientId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/)
      },
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "credentials.manage"])
        ? undefined
        : { scopes: ["mcp.invoke", "credentials.manage"] as const }
    }, async ({ clientId }) => {
      try {
        const issued = await credentialManagerPort.rotate(clientId);
        triggerCredentialReplication();
        telemetry.emit({ event: "credential_rotate", outcome: "success" });
        return {
          content: [{ type: "text", text: JSON.stringify({
            clientId: issued.clientId,
            token: issued.token,
            expiresAt: issued.expiresAt,
            warning: "The previous token is now invalid. This plaintext token is shown once."
          }) }]
        };
      } catch {
        telemetry.emit({ event: "credential_rotate", outcome: "error" });
        return { isError: true, content: [{ type: "text", text: "Credential rotation failed. The client may be absent or expired." }] };
      }
    });

    server.registerTool("omega_credentials_revoke", {
      description: "Revoke a client credential immediately and persist the updated registry. The last active credentials.manage client cannot be revoked.",
      inputSchema: {
        clientId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/)
      },
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "credentials.manage"])
        ? undefined
        : { scopes: ["mcp.invoke", "credentials.manage"] as const }
    }, async ({ clientId }) => {
      try {
        const revoked = await credentialManagerPort.revoke(clientId);
        triggerCredentialReplication();
        telemetry.emit({ event: "credential_revoke", outcome: "success" });
        return {
          content: [{ type: "text", text: JSON.stringify({
            clientId: revoked.clientId,
            generation: revoked.generation,
            status: "revoked"
          }) }]
        };
      } catch {
        telemetry.emit({ event: "credential_revoke", outcome: "error" });
        return { isError: true, content: [{ type: "text", text: "Credential revocation failed. The client may be absent or the last active administrator." }] };
      }
    });
  }

  if (transportMode === "streamable-http" && credentialReplicationPort !== undefined) {
    server.registerTool("omega_credentials_sync", {
      description: "Publish the latest signed full credential snapshot to every configured replica. Failed peers remain pending and are retried by the authority worker.",
      inputSchema: {},
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "credentials.manage"])
        ? undefined
        : { scopes: ["mcp.invoke", "credentials.manage"] as const }
    }, async () => {
      try {
        const result = await credentialReplicationPort.syncNow();
        const pending = result.peers.filter(peer => peer.status === "pending").length;
        telemetry.emit({
          event: "credential_replication_manual",
          outcome: pending === 0 ? "success" : "error"
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              generation: result.generation,
              status: pending === 0 ? "synchronized" : "partially_synchronized",
              replicas: result.peers
            })
          }]
        };
      } catch {
        telemetry.emit({ event: "credential_replication_manual", outcome: "error" });
        return {
          isError: true,
          content: [{ type: "text", text: "Credential replication could not be started." }]
        };
      }
    });
  }

  if (
    transportMode === "streamable-http" &&
    credentialReplicationPort?.getStatus !== undefined
  ) {
    server.registerTool("omega_credentials_replication_status", {
      description: "Return redacted per-replica delivery health: last attempt, last success, generation and consecutive failures. Never exposes peer URLs, signing secrets, tokens or exception text.",
      inputSchema: {},
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "credentials.manage"])
        ? undefined
        : { scopes: ["mcp.invoke", "credentials.manage"] as const }
    }, async () => {
      try {
        const status = credentialReplicationPort.getStatus?.();
        if (status === undefined) {
          return {
            isError: true,
            content: [{ type: "text", text: "Credential replication status is unavailable." }]
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(status) }]
        };
      } catch {
        telemetry.emit({ event: "credential_replication_status", outcome: "error" });
        return {
          isError: true,
          content: [{ type: "text", text: "Credential replication status is unavailable." }]
        };
      }
    });
  }

  server.registerTool("omega_scheduler_probe", {
    description: "Run a bounded no-side-effect scheduler probe for latency and cancellation diagnostics.",
    inputSchema: { delayMs: z.number().int().min(0).max(1000).default(0) },
    ...(transportMode === "stdio" ? {} : {
      scopeChallenge: () => hasRequiredScopes(authInfo, ["mcp.invoke", "runtime.probe"])
        ? undefined
        : { scopes: ["mcp.invoke", "runtime.probe"] as const }
    })
  }, async ({ delayMs }) => {
    const started = performance.now();
    try {
      await scheduler.schedule(async () => {
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
        return true;
      }, { deadlineMs: config.defaultDeadlineMs });
      const durationMs = performance.now() - started;
      telemetry.emit({ event: "scheduler_probe", outcome: "success", durationMs,
        queueDepth: scheduler.stats.queued });
      return { content: [{ type: "text", text: JSON.stringify({ outcome: "success",
        durationMs: Math.round(durationMs), stats: scheduler.stats }) }] };
    } catch {
      telemetry.emit({ event: "scheduler_probe", outcome: "error",
        durationMs: performance.now() - started, queueDepth: scheduler.stats.queued });
      return { isError: true, content: [{ type: "text", text: "Scheduler probe failed or exceeded its deadline." }] };
    }
  });

  const researchReadScope = () => hasRequiredScopes(authInfo, ["mcp.invoke", "research.read"])
    ? undefined : { scopes: ["mcp.invoke", "research.read"] as const };
  const researchWriteScope = () => hasRequiredScopes(authInfo, ["mcp.invoke", "research.write"])
    ? undefined : { scopes: ["mcp.invoke", "research.write"] as const };
  const repoReadScope = () => hasRequiredScopes(authInfo, ["mcp.invoke", "research.repo.read"])
    ? undefined : { scopes: ["mcp.invoke", "research.repo.read"] as const };
  const repoWriteScope = () => hasRequiredScopes(authInfo, ["mcp.invoke", "research.repo.write"])
    ? undefined : { scopes: ["mcp.invoke", "research.repo.write"] as const };

  server.registerTool("aether_research_create", {
    description: "Create or resume an idempotent AETHER Ultra research session. Tracks evidence, claims, ordered phases and auditable reports; it does not fabricate source material.",
    inputSchema: { goal: z.string().trim().min(1).max(2000), scope: z.string().trim().min(1).max(4000), idempotencyKey: z.string().trim().min(1).max(128) },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: researchWriteScope })
  }, async input => {
    try {
      const session = await researchEngine.create(input);
      return { content: [{ type: "text", text: JSON.stringify({ id: session.id, goal: session.goal, scope: session.scope, status: session.status, currentPhase: session.currentPhase, completedPhases: session.completedPhases }) }] };
    } catch {
      telemetry.emit({ event: "aether_research_create", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "AETHER research session could not be created." }] };
    }
  });

  server.registerTool("aether_research_get", {
    description: "Read a research session state, evidence and claims.",
    inputSchema: { sessionId: z.string().trim().min(1).max(64) },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: researchReadScope })
  }, async ({ sessionId }) => {
    try { return { content: [{ type: "text", text: JSON.stringify(await researchEngine.get(sessionId)) }] }; }
    catch { return { isError: true, content: [{ type: "text", text: "AETHER research session was not found or could not be read." }] }; }
  });

  server.registerTool("aether_research_add_evidence", {
    description: "Register traceable evidence. Repeating an identical evidence ID is idempotent; conflicting reuse is rejected.",
    inputSchema: {
      sessionId: z.string().trim().min(1).max(64), evidenceId: z.string().trim().min(1).max(128),
      kind: z.enum(["documentation", "repository", "paper", "test", "measurement", "interview", "other"]),
      title: z.string().trim().min(1).max(300), reference: z.string().trim().min(1).max(2048), excerpt: z.string().max(2000).default("")
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: researchWriteScope })
  }, async input => {
    try {
      const session = await researchEngine.addEvidence(input.sessionId, input);
      return { content: [{ type: "text", text: JSON.stringify({ sessionId: session.id, evidenceCount: session.evidence.length }) }] };
    } catch {
      telemetry.emit({ event: "aether_research_evidence", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Evidence could not be registered. Check the session and evidence ID." }] };
    }
  });

  server.registerTool("aether_research_add_claim", {
    description: "Register a claim with explicit verdict, linked evidence and confidence. Supported claims require known evidence.",
    inputSchema: {
      sessionId: z.string().trim().min(1).max(64), claimId: z.string().trim().min(1).max(128),
      statement: z.string().trim().min(1).max(2000), verdict: z.enum(["supported", "contradicted", "unverified"]),
      evidenceIds: z.array(z.string().trim().min(1).max(128)).max(100),
      rationale: z.string().trim().min(1).max(2000), confidence: z.number().min(0).max(1)
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: researchWriteScope })
  }, async input => {
    try {
      const session = await researchEngine.addClaim(input.sessionId, input);
      return { content: [{ type: "text", text: JSON.stringify({ sessionId: session.id, claimCount: session.claims.length }) }] };
    } catch {
      telemetry.emit({ event: "aether_research_claim", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Claim could not be registered. Check evidence references and confidence." }] };
    }
  });

  server.registerTool("aether_research_complete_phase", {
    description: "Complete the current AETHER research phase. Phases are strictly ordered and cannot be skipped.",
    inputSchema: { sessionId: z.string().trim().min(1).max(64), phase: z.enum(RESEARCH_PHASES) },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: researchWriteScope })
  }, async ({ sessionId, phase }) => {
    try {
      const session = await researchEngine.completePhase(sessionId, phase);
      return { content: [{ type: "text", text: JSON.stringify({ sessionId: session.id, status: session.status, currentPhase: session.currentPhase, completedPhases: session.completedPhases }) }] };
    } catch {
      telemetry.emit({ event: "aether_research_phase", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Research phase transition was rejected." }] };
    }
  });

  server.registerTool("aether_research_report", {
    description: "Generate an evidence-based Ultra report with supported, contradicted and unverified claims, gaps, next actions and phase completion. Returns JSON or safe Markdown.",
    inputSchema: { sessionId: z.string().trim().min(1).max(64), format: z.enum(["json", "markdown"]).default("markdown") },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: researchReadScope })
  }, async ({ sessionId, format }) => {
    try {
      const report = await researchEngine.report(sessionId);
      return { content: [{ type: "text", text: format === "markdown" ? renderResearchReportMarkdown(report) : JSON.stringify(report) }] };
    } catch {
      telemetry.emit({ event: "aether_research_report", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "AETHER report could not be generated." }] };
    }
  });

  server.registerTool("aether_repo_read_file", {
    description: "Read a text file from an explicitly allowlisted GitHub repository on the configured branch. Arbitrary URLs and repositories are denied.",
    inputSchema: { repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/), path: z.string().trim().min(1).max(512) },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: repoReadScope })
  }, async ({ repository, path }) => {
    if (repositoryAdapter === null) return { isError: true, content: [{ type: "text", text: "GitHub integration is not configured. Set AETHER_GITHUB_TOKEN and AETHER_GITHUB_ALLOWED_REPOS." }] };
    try { return { content: [{ type: "text", text: JSON.stringify(await repositoryAdapter.readFile(repository, path)) }] }; }
    catch {
      telemetry.emit({ event: "aether_repo_read", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Repository read failed or was denied by policy." }] };
    }
  });

  server.registerTool("aether_repo_write_file", {
    description: "Create or update a UTF-8 text file in an allowlisted GitHub repository on the configured branch using optimistic SHA concurrency. Each successful operation creates a Git commit.",
    inputSchema: {
      repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
      path: z.string().trim().min(1).max(512), content: z.string().max(4 * 1024 * 1024),
      message: z.string().trim().min(5).max(200)
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: repoWriteScope })
  }, async ({ repository, path, content: fileContent, message }) => {
    if (repositoryAdapter === null) return { isError: true, content: [{ type: "text", text: "GitHub integration is not configured. Set AETHER_GITHUB_TOKEN and AETHER_GITHUB_ALLOWED_REPOS." }] };
    try {
      const result = await repositoryAdapter.writeFile(repository, path, fileContent, message);
      telemetry.emit({ event: "aether_repo_write", outcome: "success" });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch {
      telemetry.emit({ event: "aether_repo_write", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "Repository write failed or was denied by policy." }] };
    }
  });

  server.registerTool("aether_gitlab_repo_read_file", {
    description: "Read a text file from an explicitly allowlisted GitLab.com project on the configured branch. Arbitrary URLs and projects are denied.",
    inputSchema: { project: z.string().min(3).max(255), path: z.string().trim().min(1).max(512) },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: repoReadScope })
  }, async ({ project, path }) => {
    if (gitLabRepositoryAdapter === null) return { isError: true, content: [{ type: "text", text: "GitLab integration is not configured. Set AETHER_GITLAB_TOKEN and AETHER_GITLAB_ALLOWED_PROJECTS." }] };
    try { return { content: [{ type: "text", text: JSON.stringify(await gitLabRepositoryAdapter.readFile(project, path)) }] }; }
    catch {
      telemetry.emit({ event: "aether_gitlab_repo_read", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "GitLab repository read failed or was denied by policy." }] };
    }
  });

  server.registerTool("aether_gitlab_repo_write_file", {
    description: "Create or update a UTF-8 text file in an allowlisted GitLab.com project on the configured branch. Each successful operation creates a Git commit.",
    inputSchema: {
      project: z.string().min(3).max(255), path: z.string().trim().min(1).max(512),
      content: z.string().max(4 * 1024 * 1024), message: z.string().trim().min(5).max(200)
    },
    ...(transportMode === "stdio" ? {} : { scopeChallenge: repoWriteScope })
  }, async ({ project, path, content: fileContent, message }) => {
    if (gitLabRepositoryAdapter === null) return { isError: true, content: [{ type: "text", text: "GitLab integration is not configured. Set AETHER_GITLAB_TOKEN and AETHER_GITLAB_ALLOWED_PROJECTS." }] };
    try {
      const result = await gitLabRepositoryAdapter.writeFile(project, path, fileContent, message);
      telemetry.emit({ event: "aether_gitlab_repo_write", outcome: "success" });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch {
      telemetry.emit({ event: "aether_gitlab_repo_write", outcome: "error" });
      return { isError: true, content: [{ type: "text", text: "GitLab repository write failed or was denied by policy." }] };
    }
  });

  return server;
}
