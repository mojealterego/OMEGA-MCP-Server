import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createOmegaMcpServer } from "./server.js";
import { loadHttpConfig, type HttpRuntimeConfig } from "./http/config.js";
import { configureHttpServerLimits, createProtectedHttpServer } from "./http/server.js";
import { StderrTelemetry } from "./core/telemetry.js";

const telemetry = new StderrTelemetry();

const config: HttpRuntimeConfig = (() => {
  try {
    return loadHttpConfig();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid HTTP configuration";
    process.stderr.write("OMEGA HTTP startup refused: " + message + "\n");
    process.exitCode = 1;
    throw error;
  }
})();

const mcpHandler = createMcpHandler(
  context => createOmegaMcpServer("streamable-http", context.authInfo),
  {
    maxRequestBodySize: config.maxRequestBodyBytes,
    onerror: () => telemetry.emit({ event: "http_mcp_handler_error", outcome: "error" })
  }
);
const nodeHandler = toNodeHandler(mcpHandler, {
  maxRequestBodySize: config.maxRequestBodyBytes,
  onerror: () => telemetry.emit({ event: "http_node_adapter_error", outcome: "error" })
});

const httpServer = createProtectedHttpServer(config, nodeHandler, telemetry);
configureHttpServerLimits(httpServer);

httpServer.on("error", () => {
  telemetry.emit({ event: "http_server_error", outcome: "error" });
  process.exitCode = 1;
});

httpServer.listen(config.port, config.host, () => {
  process.stderr.write(
    "OMEGA MCP Streamable HTTP listening on " + config.host + ":" + config.port + "/mcp\n"
  );
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stderr.write("OMEGA MCP HTTP shutting down (" + signal + ")\n");
  await new Promise<void>(resolve => httpServer.close(() => resolve()));
  await mcpHandler.close();
}
process.once("SIGINT", () => { void shutdown("SIGINT"); });
process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
