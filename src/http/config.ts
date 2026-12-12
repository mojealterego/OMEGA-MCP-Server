import {
  normalizeConfiguredHostname,
  normalizeConfiguredOrigin
} from "./security.js";
import type { ClientCredential } from "./clients.js";
import type { CredentialStoreRole } from "./credential-store.js";
import type { CredentialReplicationPeer } from "./replication.js";
import type { CredentialFailoverCertificate } from "./failover.js";

export interface HttpReplicationConfig {
  readonly role: CredentialStoreRole;
  readonly leaseSeconds: number;
  readonly authorityEpoch: number;
  readonly failoverCertificate?: CredentialFailoverCertificate;
  readonly failoverSecret?: string;
  readonly clusterId?: string;
  readonly nodeId?: string;
  readonly authorityNodeId?: string;
  readonly signingSecret?: string;
  readonly peers: readonly CredentialReplicationPeer[];
}

export interface HttpRuntimeConfig {
  readonly host: string;
  readonly port: number;
  readonly maxRequestBodyBytes: number;
  readonly credentialStorePath: string;
  readonly bootstrapClientCredentialsJson: string;
  readonly replication: HttpReplicationConfig;
  readonly security: {
    readonly clients: readonly ClientCredential[];
    readonly allowedHostnames: ReadonlySet<string>;
    readonly allowedOrigins: ReadonlySet<string>;
  };
}

function integerEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error("Invalid integer configuration: " + name);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("Configuration out of range: " + name);
  }
  return value;
}

function listEnv(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return [];
  const values = raw.split(",").map(value => value.trim());
  if (values.some(value => value.length === 0)) throw new Error("Invalid list configuration: " + name);
  return [...new Set(values)];
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function loadHttpConfig(
  env: NodeJS.ProcessEnv = process.env
): HttpRuntimeConfig {
  const host = env.OMEGA_HTTP_HOST?.trim() || "127.0.0.1";
  const port = integerEnv(env, "OMEGA_HTTP_PORT", 8787, 1, 65535);
  const maxRequestBodyBytes = integerEnv(env, "OMEGA_HTTP_MAX_BODY_BYTES", 1024 * 1024, 1024, 4 * 1024 * 1024);
  const credentialStorePath = env.OMEGA_HTTP_CREDENTIAL_STORE_PATH?.trim() || ".omega-state/http-clients.json";
  if (credentialStorePath.length > 1024 || credentialStorePath.includes(String.fromCharCode(0))) {
    throw new Error("Invalid OMEGA_HTTP_CREDENTIAL_STORE_PATH");
  }
  const bootstrapClientCredentialsJson = env.OMEGA_HTTP_CLIENTS_JSON?.trim() ?? "";
  const clients = Object.freeze([] as ClientCredential[]);

  const configuredHosts = listEnv(env, "OMEGA_HTTP_ALLOWED_HOSTS");
  const configuredOrigins = listEnv(env, "OMEGA_HTTP_ALLOWED_ORIGINS");
  const remoteBind = !isLoopback(host);

  if (remoteBind) {
    if (
      configuredHosts.length === 0 ||
      configuredOrigins.length === 0 ||
      env.OMEGA_HTTP_TLS_TERMINATED !== "true"
    ) {
      throw new Error("Non-loopback HTTP bind requires explicit host/origin allowlists and OMEGA_HTTP_TLS_TERMINATED=true");
    }
  }

  const allowedHostnames = new Set(
    (configuredHosts.length > 0 ? configuredHosts : [host]).map(normalizeConfiguredHostname)
  );
  const allowedOrigins = new Set(configuredOrigins.map(normalizeConfiguredOrigin));

  if (allowedHostnames.size === 0) throw new Error("HTTP host allowlist cannot be empty");

  const roleRaw = env.OMEGA_CREDENTIAL_NODE_ROLE?.trim() || "standalone";
  if (roleRaw !== "standalone" && roleRaw !== "authority" && roleRaw !== "replica") {
    throw new Error("OMEGA_CREDENTIAL_NODE_ROLE must be standalone, authority or replica");
  }
  const role = roleRaw as CredentialStoreRole;
  const leaseSeconds = integerEnv(
    env,
    "OMEGA_CREDENTIAL_REPLICATION_LEASE_SECONDS",
    45,
    15,
    300
  );
  const authorityEpoch = integerEnv(
    env,
    "OMEGA_CREDENTIAL_AUTHORITY_EPOCH",
    0,
    0,
    Number.MAX_SAFE_INTEGER
  );
  const failoverCertificateRaw = env.OMEGA_CREDENTIAL_FAILOVER_CERT_JSON?.trim() || "";
  const failoverSecret = env.OMEGA_CREDENTIAL_FAILOVER_SECRET?.trim() || "";
  let failoverCertificate: CredentialFailoverCertificate | undefined;
  if ((failoverCertificateRaw.length > 0) !== (failoverSecret.length > 0)) {
    throw new Error("Failover certificate and OMEGA_CREDENTIAL_FAILOVER_SECRET must be configured together");
  }
  if (failoverSecret.length > 0 && (Buffer.byteLength(failoverSecret, "utf8") < 32 ||
      Buffer.byteLength(failoverSecret, "utf8") > 4096)) {
    throw new Error("OMEGA_CREDENTIAL_FAILOVER_SECRET must contain 32–4096 UTF-8 bytes");
  }
  if (failoverCertificateRaw.length > 0) {
    if (Buffer.byteLength(failoverCertificateRaw, "utf8") > 16 * 1024) {
      throw new Error("OMEGA_CREDENTIAL_FAILOVER_CERT_JSON exceeds 16 KiB");
    }
    try {
      const parsed: unknown = JSON.parse(failoverCertificateRaw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Certificate must be a JSON object");
      }
      failoverCertificate = parsed as CredentialFailoverCertificate;
    } catch {
      throw new Error("OMEGA_CREDENTIAL_FAILOVER_CERT_JSON is not a valid JSON certificate");
    }
  }
  const clusterIdRaw = env.OMEGA_CREDENTIAL_CLUSTER_ID?.trim() || "";
  const nodeIdRaw = env.OMEGA_CREDENTIAL_NODE_ID?.trim() || "";
  const configuredAuthorityNodeId = env.OMEGA_CREDENTIAL_AUTHORITY_NODE_ID?.trim() ?? "";
  const authorityNodeIdRaw = configuredAuthorityNodeId || nodeIdRaw;
  const nodePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;
  const peersRaw = env.OMEGA_CREDENTIAL_REPLICA_PEERS_JSON?.trim() || "";
  const signingSecret = env.OMEGA_CREDENTIAL_REPLICATION_SECRET?.trim() || "";

  if (role === "replica" && bootstrapClientCredentialsJson.length > 0) {
    throw new Error("Replica nodes must not configure OMEGA_HTTP_CLIENTS_JSON; credentials arrive only from the authority");
  }

  let peers: CredentialReplicationPeer[] = [];
  if (role === "standalone") {
    if (
      clusterIdRaw.length > 0 ||
      nodeIdRaw.length > 0 ||
      configuredAuthorityNodeId.length > 0 ||
      peersRaw.length > 0 ||
      signingSecret.length > 0 ||
      authorityEpoch !== 0 ||
      failoverCertificateRaw.length > 0 ||
      failoverSecret.length > 0
    ) {
      throw new Error("Replication identity and secrets require authority or replica role");
    }
  } else {
    if (!nodePattern.test(clusterIdRaw) || !nodePattern.test(nodeIdRaw) || !nodePattern.test(authorityNodeIdRaw)) {
      throw new Error("Credential replication requires valid cluster, node and authority IDs");
    }
    if (role === "authority" && authorityNodeIdRaw !== nodeIdRaw) {
      throw new Error("Authority node ID must equal the configured authority ID");
    }
    if (role === "replica" && authorityNodeIdRaw === nodeIdRaw) {
      throw new Error("Replica node ID must differ from the authority node ID");
    }

    if (role === "replica" && (signingSecret.length < 32 || signingSecret.length > 4096)) {
      throw new Error("Replica requires OMEGA_CREDENTIAL_REPLICATION_SECRET with 32–4096 characters");
    }
    if (role === "authority" && signingSecret.length > 0) {
      throw new Error("Authority uses one pairwise secret per replica, not a shared inbound secret");
    }

    if (role === "authority") {
      if (peersRaw.length === 0) {
        peers = [];
      } else {
        if (Buffer.byteLength(peersRaw, "utf8") > 64 * 1024) {
          throw new Error("OMEGA_CREDENTIAL_REPLICA_PEERS_JSON exceeds 64 KiB");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(peersRaw) as unknown;
        } catch {
          throw new Error("OMEGA_CREDENTIAL_REPLICA_PEERS_JSON is not valid JSON");
        }
        if (!Array.isArray(parsed) || parsed.length > 8) {
          throw new Error("Authority may configure at most eight replica peers");
        }
        const peerIds = new Set<string>();
        const peerSecrets = new Set<string>();
        peers = parsed.map(value => {
          if (value === null || typeof value !== "object" || Array.isArray(value)) {
            throw new Error("Each credential replica peer must be an object");
          }
          const record = value as Record<string, unknown>;
          if (
            Object.keys(record).length !== 3 ||
            Object.keys(record).some(key => !["nodeId", "url", "secret"].includes(key))
          ) {
            throw new Error("Credential replica peer contains unsupported fields");
          }
          if (typeof record.nodeId !== "string" || !nodePattern.test(record.nodeId) ||
              record.nodeId === nodeIdRaw || peerIds.has(record.nodeId)) {
            throw new Error("Credential replica node IDs must be unique and cannot equal the authority");
          }
          if (typeof record.url !== "string" || record.url.length > 2048) {
            throw new Error("Credential replica URL is invalid");
          }
          let url: URL;
          try {
            url = new URL(record.url);
          } catch {
            throw new Error("Credential replica URL is invalid");
          }
          if (
            url.protocol !== "https:" ||
            url.username !== "" ||
            url.password !== "" ||
            url.pathname !== "/internal/credentials/replicate" ||
            url.search !== "" ||
            url.hash !== ""
          ) {
            throw new Error("Credential replica URL must be HTTPS and target the exact replication endpoint");
          }
          if (
            typeof record.secret !== "string" ||
            record.secret.length < 32 ||
            record.secret.length > 4096 ||
            peerSecrets.has(record.secret)
          ) {
            throw new Error("Each credential replica requires a unique 32–4096 character pairwise secret");
          }
          peerIds.add(record.nodeId);
          peerSecrets.add(record.secret);
          return Object.freeze({
            nodeId: record.nodeId,
            url: url.toString(),
            secret: record.secret
          });
        });
      }
    } else if (peersRaw.length > 0) {
      throw new Error("Replica nodes cannot configure downstream replica peers");
    }
  }

  const replication: HttpReplicationConfig = Object.freeze({
    role,
    leaseSeconds,
    authorityEpoch,
    ...(failoverCertificate === undefined ? {} : { failoverCertificate }),
    ...(failoverSecret.length === 0 ? {} : { failoverSecret }),
    ...(role === "standalone" ? {} : {
      clusterId: clusterIdRaw,
      nodeId: nodeIdRaw,
      authorityNodeId: authorityNodeIdRaw
    }),
    ...(role === "replica" ? { signingSecret } : {}),
    peers: Object.freeze(peers)
  });

  return Object.freeze({
    host,
    port,
    maxRequestBodyBytes,
    credentialStorePath,
    bootstrapClientCredentialsJson,
    replication,
    security: Object.freeze({ clients, allowedHostnames, allowedOrigins })
  });
}
