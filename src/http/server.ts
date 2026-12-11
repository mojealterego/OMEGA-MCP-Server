import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { HttpRuntimeConfig } from "./config.js";
import { authorizeHttpRequest } from "./security.js";
import type { TelemetrySink } from "../core/telemetry.js";

export type NodeMcpRequestHandler = (
  request: IncomingMessage,
  response: ServerResponse
) => void | Promise<void>;

function reject(response: ServerResponse, status: number, message: string): void {
  const body = message + "\n";
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(body))
  });
  response.end(body);
}

export function createProtectedHttpServer(
  config: HttpRuntimeConfig,
  nodeHandler: NodeMcpRequestHandler,
  telemetry: TelemetrySink
): Server {
  return createServer((request, response) => {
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
}

export function configureHttpServerLimits(server: Server): void {
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  server.maxConnections = 128;
}
