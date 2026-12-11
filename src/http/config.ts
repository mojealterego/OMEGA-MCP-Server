import {
  normalizeConfiguredHostname,
  normalizeConfiguredOrigin
} from "./security.js";
import { parseClientCredentials, type ClientCredential } from "./clients.js";

export interface HttpRuntimeConfig {
  readonly host: string;
  readonly port: number;
  readonly maxRequestBodyBytes: number;
  readonly credentialStorePath: string;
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
  env: NodeJS.ProcessEnv = process.env,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): HttpRuntimeConfig {
  const host = env.OMEGA_HTTP_HOST?.trim() || "127.0.0.1";
  const port = integerEnv(env, "OMEGA_HTTP_PORT", 8787, 1, 65535);
  const maxRequestBodyBytes = integerEnv(env, "OMEGA_HTTP_MAX_BODY_BYTES", 1024 * 1024, 1024, 4 * 1024 * 1024);
  const credentialStorePath = env.OMEGA_HTTP_CREDENTIAL_STORE_PATH?.trim() || ".omega-state/http-clients.json";
  if (credentialStorePath.length > 1024 || credentialStorePath.includes("\\0")) {
    throw new Error("Invalid OMEGA_HTTP_CREDENTIAL_STORE_PATH");
  }
  const clientsRaw = env.OMEGA_HTTP_CLIENTS_JSON?.trim() ?? "";
  const clients = clientsRaw.length > 0
    ? parseClientCredentials(clientsRaw, nowEpochSeconds)
    : Object.freeze([] as ClientCredential[]);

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

  return Object.freeze({
    host,
    port,
    maxRequestBodyBytes,
    credentialStorePath,
    security: Object.freeze({ clients, allowedHostnames, allowedOrigins })
  });
}
