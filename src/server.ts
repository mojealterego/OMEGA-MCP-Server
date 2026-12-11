import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { loadConfig } from "./config.js";
import { BoundedScheduler } from "./core/scheduler.js";
import { ReadThroughCache } from "./core/cache.js";
import { AdapterRegistry } from "./adapters/registry.js";
import { StderrTelemetry } from "./core/telemetry.js";
import { hasRequiredScopes, type McpCallerIdentity } from "./core/auth.js";
import { runtimeMetrics } from "./core/metrics.js";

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
  authInfo?: McpCallerIdentity
): McpServer {
  const server = new McpServer({ name: "omega-mcp-server", version: "0.1.0" });

  server.registerTool("omega_health", {
    description: "Return OMEGA MCP Server liveness and implementation status.",
    inputSchema: {},
    ...(transportMode === "stdio" ? {} : {
      scopeChallenge: () => hasRequiredScopes(authInfo, ["system.health"])
        ? undefined
        : { scopes: ["system.health"] }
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
      scopeChallenge: () => hasRequiredScopes(authInfo, ["runtime.read"])
        ? undefined
        : { scopes: ["runtime.read"] }
    })
  }, async () => ({
    content: [{ type: "text", text: JSON.stringify({
      scheduler: scheduler.stats,
      cache: { entries: cache.size, maxEntries: config.cacheMaxEntries },
      http: runtimeMetrics.snapshot()
    }) }]
  }));

  server.registerTool("omega_scheduler_probe", {
    description: "Run a bounded no-side-effect scheduler probe for latency and cancellation diagnostics.",
    inputSchema: { delayMs: z.number().int().min(0).max(1000).default(0) },
    ...(transportMode === "stdio" ? {} : {
      scopeChallenge: () => hasRequiredScopes(authInfo, ["runtime.probe"])
        ? undefined
        : { scopes: ["runtime.probe"] }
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
