import { createHash } from "node:crypto";

export const OMEGA_HTTP_SCOPES = [
  "mcp.invoke",
  "system.health",
  "runtime.read",
  "runtime.probe",
  "credentials.manage",
  "research.read",
  "research.write",
  "research.repo.read",
  "research.repo.write",
  "fabric.read",
  "fabric.write",
  "fabric.execute"
] as const;

export type OmegaHttpScope = (typeof OMEGA_HTTP_SCOPES)[number];

export interface ClientCredential {
  readonly clientId: string;
  readonly tokenDigest: string;
  readonly scopes: readonly OmegaHttpScope[];
  readonly expiresAt: number;
  readonly maxConcurrentRequests: number;
  readonly maxRequestsPerMinute: number;
}

const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;
const TOKEN_PATTERN = /^(?=.{32,4096}$)[A-Za-z0-9._~+/-]+=*$/;
const SCOPE_SET = new Set<string>(OMEGA_HTTP_SCOPES);

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max;
}

export function parseClientCredentials(
  raw: string,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): readonly ClientCredential[] {
  if (raw.length === 0 || raw.length > 256 * 1024) {
    throw new Error("OMEGA_HTTP_CLIENTS_JSON must contain 1–256 KiB of client configuration");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("OMEGA_HTTP_CLIENTS_JSON is not valid JSON");
  }

  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 64) {
    throw new Error("OMEGA_HTTP_CLIENTS_JSON must contain 1–64 clients");
  }

  const clientIds = new Set<string>();
  const tokenDigests = new Set<string>();
  const clients: ClientCredential[] = [];

  for (const item of parsed) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each OMEGA HTTP client must be an object");
    }

    const record = item as Record<string, unknown>;
    const allowedKeys = new Set([
      "clientId",
      "token",
      "scopes",
      "expiresAt",
      "maxConcurrentRequests",
      "maxRequestsPerMinute"
    ]);
    if (Object.keys(record).some(key => !allowedKeys.has(key))) {
      throw new Error("OMEGA HTTP client contains an unsupported field");
    }

    const clientId = record.clientId;
    const token = record.token;
    const scopes = record.scopes;
    const expiresAt = record.expiresAt;
    const maxConcurrentRequests = record.maxConcurrentRequests ?? 4;
    const maxRequestsPerMinute = record.maxRequestsPerMinute ?? 120;

    if (typeof clientId !== "string" || !CLIENT_ID_PATTERN.test(clientId) || clientIds.has(clientId)) {
      throw new Error("OMEGA HTTP client IDs must be unique valid identifiers");
    }
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
      throw new Error("Every OMEGA HTTP client token must contain 32–4096 bearer-safe characters");
    }
    if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > OMEGA_HTTP_SCOPES.length) {
      throw new Error("Every OMEGA HTTP client must have 1–12 scopes");
    }
    if (scopes.some(scope => typeof scope !== "string" || !SCOPE_SET.has(scope)) ||
        new Set(scopes).size !== scopes.length) {
      throw new Error("OMEGA HTTP client contains an unknown or duplicate scope");
    }
    if (!boundedInteger(expiresAt, 1, 4_102_444_800)) {
      throw new Error("Every OMEGA HTTP client requires a valid Unix expiresAt timestamp");
    }
    if (!boundedInteger(maxConcurrentRequests, 1, 64)) {
      throw new Error("maxConcurrentRequests must be an integer from 1 to 64");
    }
    if (!boundedInteger(maxRequestsPerMinute, 1, 6000)) {
      throw new Error("maxRequestsPerMinute must be an integer from 1 to 6000");
    }

    if (!scopes.some(scope => scope !== "mcp.invoke")) {
      throw new Error("Every OMEGA HTTP client must have at least one capability scope");
    }

    const effectiveScopes = ["mcp.invoke", ...scopes.filter(scope => scope !== "mcp.invoke")];
    const tokenDigest = createHash("sha256").update(token, "utf8").digest("hex");
    if (tokenDigests.has(tokenDigest)) {
      throw new Error("OMEGA HTTP client tokens must be unique");
    }

    clientIds.add(clientId);
    tokenDigests.add(tokenDigest);
    clients.push(Object.freeze({
      clientId,
      tokenDigest,
      scopes: Object.freeze(effectiveScopes) as readonly OmegaHttpScope[],
      expiresAt,
      maxConcurrentRequests,
      maxRequestsPerMinute
    }));
  }

  if (!clients.some(client => client.expiresAt > nowEpochSeconds)) {
    throw new Error("OMEGA_HTTP_CLIENTS_JSON must contain at least one active client");
  }

  return Object.freeze(clients);
}
