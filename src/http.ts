import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createOmegaMcpServer } from "./server.js";
import { loadHttpConfig, type HttpRuntimeConfig } from "./http/config.js";
import { CredentialStore } from "./http/credential-store.js";
import {
  CredentialReplicationPublisher,
  createCredentialReplicationHttpHandler
} from "./http/replication.js";
import { configureHttpServerLimits, createProtectedHttpServer } from "./http/server.js";
import { StderrTelemetry } from "./core/telemetry.js";

const telemetry = new StderrTelemetry();

function requireReplicationValue(value: string | undefined, label: string): string {
  if (value === undefined || value.length === 0) {
    throw new Error("Missing required replication setting: " + label);
  }
  return value;
}

async function main(): Promise<void> {
  const config: HttpRuntimeConfig = (() => {
    try {
      return loadHttpConfig();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid HTTP configuration";
      process.stderr.write("OMEGA HTTP startup refused: " + message + "\n");
      throw error;
    }
  })();

  const credentialStore = await CredentialStore.open(
    config.bootstrapClientCredentialsJson,
    config.credentialStorePath,
    config.replication.role === "standalone"
      ? { role: "standalone" }
      : {
          role: config.replication.role,
          clusterId: requireReplicationValue(config.replication.clusterId, "clusterId"),
          nodeId: requireReplicationValue(config.replication.nodeId, "nodeId"),
          authorityNodeId: requireReplicationValue(config.replication.authorityNodeId, "authorityNodeId"),
          authorityEpoch: config.replication.authorityEpoch,
          ...(config.replication.failoverCertificate === undefined
            ? {}
            : { failoverCertificate: config.replication.failoverCertificate }),
          ...(config.replication.failoverPublicKey === undefined
            ? {}
            : { failoverPublicKey: config.replication.failoverPublicKey })
        }
  );

  let publisher: CredentialReplicationPublisher | undefined;
  let closeMcpHandler: () => Promise<void> = async () => undefined;

  try {
    const replicationIdentity = config.replication.role === "standalone"
      ? undefined
      : {
          clusterId: requireReplicationValue(config.replication.clusterId, "clusterId"),
          nodeId: requireReplicationValue(config.replication.nodeId, "nodeId"),
          authorityNodeId: requireReplicationValue(config.replication.authorityNodeId, "authorityNodeId"),
          authorityEpoch: config.replication.authorityEpoch,
          leaseSeconds: config.replication.leaseSeconds
        };

    if (
      config.replication.role === "authority" &&
      replicationIdentity !== undefined &&
      config.replication.peers.length > 0
    ) {
      publisher = new CredentialReplicationPublisher(
        replicationIdentity,
        config.replication.peers,
        credentialStore
      );
    }

    const replicationHandler = config.replication.role === "replica" && replicationIdentity !== undefined
      ? createCredentialReplicationHttpHandler({
          identity: replicationIdentity,
          secret: requireReplicationValue(config.replication.signingSecret, "signingSecret")
        }, credentialStore)
      : undefined;

    const mcpHandler = createMcpHandler(
      context => createOmegaMcpServer(
        "streamable-http",
        context.authInfo,
        credentialStore,
        publisher
      ),
      {
        maxRequestBodySize: config.maxRequestBodyBytes,
        onerror: () => telemetry.emit({ event: "http_mcp_handler_error", outcome: "error" })
      }
    );
    closeMcpHandler = () => mcpHandler.close();

    const nodeHandler = toNodeHandler(mcpHandler, {
      maxRequestBodySize: config.maxRequestBodyBytes,
      onerror: () => telemetry.emit({ event: "http_node_adapter_error", outcome: "error" })
    });

    const httpServer = createProtectedHttpServer(
      config,
      nodeHandler,
      telemetry,
      undefined,
      undefined,
      () => credentialStore.getCredentialsForAuthentication(),
      replicationHandler
    );
    configureHttpServerLimits(httpServer);

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(config.port, config.host, resolve);
    });

    publisher?.start();

    process.stderr.write(
      "OMEGA MCP Streamable HTTP listening on " + config.host + ":" + config.port + "/mcp\n"
    );
    process.stderr.write(
      "Credential node role: " + config.replication.role +
      "; authority " + (config.replication.authorityNodeId ?? "standalone") +
      "; epoch " + credentialStore.getAuthorityEpoch() +
      "; generation " + credentialStore.getGeneration() + ".\n"
    );

    let shuttingDown = false;
    async function shutdown(signal: string): Promise<void> {
      if (shuttingDown) return;
      shuttingDown = true;
      process.stderr.write("OMEGA MCP HTTP shutting down (" + signal + ")\n");
      publisher?.stop();

      await new Promise<void>(resolve => {
        if (!httpServer.listening) {
          resolve();
          return;
        }
        httpServer.close(() => resolve());
      });
      await closeMcpHandler();
      await credentialStore.close();
    }

    httpServer.on("error", () => {
      telemetry.emit({ event: "http_server_error", outcome: "error" });
      process.exitCode = 1;
      void shutdown("HTTP_ERROR").catch(() => {
        process.stderr.write("OMEGA MCP HTTP shutdown encountered an error.\n");
      });
    });

    process.once("SIGINT", () => {
      void shutdown("SIGINT").catch(() => {
        process.stderr.write("OMEGA MCP HTTP shutdown encountered an error.\n");
      });
    });
    process.once("SIGTERM", () => {
      void shutdown("SIGTERM").catch(() => {
        process.stderr.write("OMEGA MCP HTTP shutdown encountered an error.\n");
      });
    });
  } catch (error) {
    publisher?.stop();
    await closeMcpHandler().catch(() => undefined);
    await credentialStore.close().catch(() => undefined);
    throw error;
  }
}

void main().catch(error => {
  const message = error instanceof Error ? error.message : "Unknown startup error";
  process.stderr.write("OMEGA MCP HTTP startup failed: " + message + "\n");
  process.exitCode = 1;
});
