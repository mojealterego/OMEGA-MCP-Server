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

const config = loadConfig();
const telemetry = new StderrTelemetry();
const scheduler = new BoundedScheduler(config.maxConcurrent, config.maxQueue);
const cache = new ReadThroughCache<unknown>(config.cacheTtlMs, config.cacheMaxEntries);
const adapters = new AdapterRegistry();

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
    description: "List verified game-engine MCP integrations, their host topology, capability families and endpoint configuration state. This is discovery only; it does not claim that an editor session is connected.",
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

  return server;
}
