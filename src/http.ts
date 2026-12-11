import { createServer, type ServerResponse } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createOmegaMcpServer } from "./server.js";
import { loadHttpConfig, type HttpRuntimeConfig } from "./http/config.js";
import { authorizeHttpRequest } from "./http/security.js";
import { StderrTelemetry } from "./core/telemetry.js";

const telemetry = new StderrTelemetry();

function reject(response: ServerResponse, status: number, message: string): void {
  const body = message + "\n";
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(body))
  });
  response.end(body);
}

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
  () => createOmegaMcpServer("streamable-http"),
  {
    maxRequestBodySize: config.maxRequestBodyBytes,
    onerror: () => telemetry.emit({ event: "http_mcp_handler_error", outcome: "error" })
  }
);
const nodeHandler = toNodeHandler(mcpHandler, {
  maxRequestBodySize: config.maxRequestBodyBytes,
  onerror: () => telemetry.emit({ event: "http_node_adapter_error", outcome: "error" })
});

const httpServer = createServer((request, response) => {
  const requestTarget = request.url ?? "";
  if (!requestTarget.startsWith("/") || requestTarget.startsWith("//")) {
    reject(response, 400, "Invalid request target");
    telemetry.emit({ event: "http_request_rejected", outcome: "rejected" });
    return;
  }

  let pathname: string;
  try {
    pathname = new URL(requestTarget, "http://omega.invalid").pathname;
  } catch {
    reject(response, 400, "Invalid request target");
    telemetry.emit({ event: "http_request_rejected", outcome: "rejected" });
    return;
  }

  if (pathname !== "/mcp") {
    reject(response, 404, "Not found");
    return;
  }

  const decision = authorizeHttpRequest(request.headers, config.security);
  if (!decision.allowed) {
    reject(response, decision.status, decision.status === 401 ? "Unauthorized" : "Forbidden");
    telemetry.emit({ event: "http_auth_" + decision.reason, outcome: "rejected" });
    return;
  }

  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    if (!/^[0-9]+$/.test(contentLength)) {
      reject(response, 400, "Invalid Content-Length");
      telemetry.emit({ event: "http_content_length_invalid", outcome: "rejected" });
      return;
    }
    if (Number(contentLength) > config.maxRequestBodyBytes) {
      reject(response, 413, "Request body too large");
      telemetry.emit({ event: "http_body_too_large", outcome: "rejected" });
      return;
    }
  }

  void nodeHandler(request, response);
});

httpServer.headersTimeout = 15_000;
httpServer.requestTimeout = 30_000;
httpServer.keepAliveTimeout = 5_000;
httpServer.maxHeadersCount = 64;
httpServer.maxConnections = 128;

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
