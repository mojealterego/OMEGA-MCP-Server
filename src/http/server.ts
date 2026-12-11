import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isJsonContentType } from "@modelcontextprotocol/server";
import type { HttpRuntimeConfig } from "./config.js";
import { authorizeHttpRequest, isAllowedHostnameHeader, type AuthenticatedClient } from "./security.js";
import { ClientRequestLimiter } from "./limiter.js";
import type { TelemetrySink } from "../core/telemetry.js";
import type { ClientCredential } from "./clients.js";
import { runtimeMetrics, type BoundedRuntimeMetrics, type RequestMetricOutcome } from "../core/metrics.js";

export type NodeMcpRequestHandler = (
  request: IncomingMessage & { auth?: AuthenticatedClient },
  response: ServerResponse
) => void | Promise<void>;

export type NodeCredentialReplicationHandler = (
  request: IncomingMessage,
  response: ServerResponse
) => void | Promise<void>;

function reject(
  response: ServerResponse,
  status: number,
  message: string,
  retryAfterSeconds?: number,
  challenge = false
): void {
  const body = message + "\n";
  const headers: Record<string, string> = {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(body))
  };
  if (retryAfterSeconds !== undefined) headers["retry-after"] = String(retryAfterSeconds);
  if (challenge) headers["www-authenticate"] = 'Bearer realm="omega-mcp"';
  response.writeHead(status, headers);
  response.end(body);
}

export function createProtectedHttpServer(
  config: HttpRuntimeConfig,
  nodeHandler: NodeMcpRequestHandler,
  telemetry: TelemetrySink,
  limiter = new ClientRequestLimiter(config.security.clients),
  metrics: BoundedRuntimeMetrics = runtimeMetrics,
  credentialSource: () => readonly ClientCredential[] = () => config.security.clients,
  replicationHandler?: NodeCredentialReplicationHandler
): Server {
  let replicationInFlight = 0;
  return createServer((request, response) => {
    const finishMetric = metrics.begin();
    let metricFinished = false;
    let dispatched = false;
    let handlerSettled = false;
    let responseSettled = false;
    let responseOutcome: RequestMetricOutcome | undefined;
    const completeMetric = (outcome: RequestMetricOutcome): void => {
      if (metricFinished) return;
      metricFinished = true;
      finishMetric(outcome);
    };
    const tryCompleteMetric = (): void => {
      if (responseSettled && responseOutcome !== undefined && (!dispatched || handlerSettled)) {
        completeMetric(responseOutcome);
      }
    };
    response.once("finish", () => {
      responseSettled = true;
      const status = response.statusCode;
      responseOutcome = status >= 500 ? "error" : status >= 400 ? "rejected" : "success";
      tryCompleteMetric();
    });
    response.once("close", () => {
      if (!response.writableFinished) {
        responseSettled = true;
        responseOutcome = "aborted";
        tryCompleteMetric();
      }
    });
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

    if (pathname === "/internal/credentials/replicate") {
      if (requestTarget !== "/internal/credentials/replicate") {
        reject(response, 400, "Invalid replication request target");
        return;
      }
      if (replicationHandler === undefined) {
        reject(response, 404, "Not found");
        return;
      }
      if (request.method?.toUpperCase() !== "POST") {
        reject(response, 405, "Method not allowed");
        return;
      }
      if (!isAllowedHostnameHeader(request.headers.host, config.security.allowedHostnames)) {
        reject(response, 403, "Forbidden");
        return;
      }
      if (request.headers.origin !== undefined) {
        reject(response, 403, "Forbidden");
        return;
      }
      if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        reject(response, 415, "Content-Type must be application/json");
        return;
      }
      if (replicationInFlight >= 8) {
        reject(response, 429, "Replication concurrency limit exceeded", 1);
        return;
      }
      const replicationLength = request.headers["content-length"];
      if (replicationLength !== undefined) {
        if (!/^[0-9]+$/.test(replicationLength)) {
          reject(response, 400, "Invalid Content-Length");
          return;
        }
        if (Number(replicationLength) > 256 * 1024) {
          reject(response, 413, "Replication body too large");
          return;
        }
      }

      replicationInFlight += 1;
      dispatched = true;
      void Promise.resolve(replicationHandler(request, response))
        .catch(() => {
          telemetry.emit({ event: "credential_replication_http_error", outcome: "error" });
          if (!response.headersSent) reject(response, 500, "Replication failed");
          else response.destroy();
        })
        .finally(() => {
          replicationInFlight = Math.max(0, replicationInFlight - 1);
          handlerSettled = true;
          tryCompleteMetric();
        });
      return;
    }

    if (pathname !== "/mcp") {
      reject(response, 404, "Not found");
      return;
    }

    let currentCredentials: readonly ClientCredential[];
    try {
      currentCredentials = credentialSource();
    } catch {
      reject(response, 503, "Credential registry unavailable");
      telemetry.emit({ event: "http_credential_registry_unavailable", outcome: "error" });
      return;
    }
    limiter.sync(currentCredentials);
    const decision = authorizeHttpRequest(request.headers, {
      ...config.security,
      clients: currentCredentials
    });
    if (!decision.allowed) {
      reject(
        response,
        decision.status,
        decision.status === 401 ? "Unauthorized" : "Forbidden",
        undefined,
        decision.status === 401
      );
      telemetry.emit({ event: "http_auth_" + decision.reason, outcome: "rejected" });
      return;
    }

    if (
      request.method?.toUpperCase() === "POST" &&
      !isJsonContentType(request.headers["content-type"])
    ) {
      reject(response, 415, "Content-Type must be application/json");
      telemetry.emit({ event: "http_content_type_rejected", outcome: "rejected" });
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

    const lease = limiter.acquire(decision.authInfo.clientId);
    if (!lease.ok) {
      reject(response, 429, "Client request limit exceeded", lease.retryAfterSeconds);
      telemetry.emit({ event: "http_client_limit_" + lease.reason, outcome: "rejected" });
      return;
    }

    const authenticatedRequest = request as IncomingMessage & { auth?: AuthenticatedClient };
    authenticatedRequest.auth = decision.authInfo;

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      lease.release();
    };
    dispatched = true;
    try {
      void Promise.resolve(nodeHandler(authenticatedRequest, response))
        .then(() => {
          if (!response.writableEnded && !response.destroyed) {
            if (!response.headersSent) reject(response, 500, "MCP handler ended without a response");
            else response.destroy();
          }
        })
        .catch(() => {
          responseOutcome = "error";
          telemetry.emit({ event: "http_dispatch_error", outcome: "error" });
          if (!response.headersSent) {
            reject(response, 500, "Internal server error");
          } else {
            response.destroy();
          }
        })
        .finally(() => {
          handlerSettled = true;
          release();
          tryCompleteMetric();
        });
    } catch {
      responseOutcome = "error";
      telemetry.emit({ event: "http_dispatch_error", outcome: "error" });
      handlerSettled = true;
      release();
      if (!response.headersSent) reject(response, 500, "Internal server error");
      else response.destroy();
      tryCompleteMetric();
    }
  });
}

export function configureHttpServerLimits(server: Server): void {
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  server.maxConnections = 128;
}
