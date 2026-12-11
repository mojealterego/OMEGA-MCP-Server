import { createHash, timingSafeEqual } from "node:crypto";

export interface HttpSecurityPolicy {
  readonly bearerToken: string;
  readonly allowedHostnames: ReadonlySet<string>;
  readonly allowedOrigins: ReadonlySet<string>;
}

export interface HttpHeaders {
  readonly host?: string | readonly string[] | undefined;
  readonly origin?: string | readonly string[] | undefined;
  readonly authorization?: string | readonly string[] | undefined;
}

export type HttpAccessDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly status: 401 | 403; readonly reason: "host" | "origin" | "authorization" };

function singleHeader(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function hostnameFromAuthority(authority: string): string | undefined {
  if (
    authority.length === 0 ||
    authority.length > 300 ||
    !/^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::[0-9]{1,5})?$/.test(authority)
  ) {
    return undefined;
  }

  try {
    const url = new URL("http://" + authority);
    if (
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      return undefined;
    }
    if (url.port !== "" && (Number(url.port) < 1 || Number(url.port) > 65535)) {
      return undefined;
    }
    return url.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function normalizedOrigin(origin: string): string | undefined {
  if (origin.length === 0 || origin.length > 512) return undefined;

  try {
    const url = new URL(origin);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== "" ||
      url.origin !== origin
    ) {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
}

function tokenMatches(candidate: string, expected: string): boolean {
  const candidateDigest = createHash("sha256").update(candidate, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(candidateDigest, expectedDigest);
}

export function authorizeHttpRequest(
  headers: HttpHeaders,
  policy: HttpSecurityPolicy
): HttpAccessDecision {
  const rawHost = singleHeader(headers.host);
  const hostname = rawHost === undefined ? undefined : hostnameFromAuthority(rawHost);
  if (hostname === undefined || !policy.allowedHostnames.has(hostname)) {
    return { allowed: false, status: 403, reason: "host" };
  }

  const rawOrigin = singleHeader(headers.origin);
  if (rawOrigin === undefined && headers.origin !== undefined) {
    return { allowed: false, status: 403, reason: "origin" };
  }
  if (rawOrigin !== undefined) {
    const origin = normalizedOrigin(rawOrigin);
    if (origin === undefined || !policy.allowedOrigins.has(origin)) {
      return { allowed: false, status: 403, reason: "origin" };
    }
  }

  const authorization = singleHeader(headers.authorization);
  const match = authorization === undefined
    ? null
    : /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(authorization);
  const candidate = match?.[1] ?? "";
  if (
    match === null ||
    candidate.length < 32 ||
    candidate.length > 4096 ||
    !tokenMatches(candidate, policy.bearerToken)
  ) {
    return { allowed: false, status: 401, reason: "authorization" };
  }

  return { allowed: true };
}

export function normalizeConfiguredHostname(value: string): string {
  const authority = value.includes(":") && !value.startsWith("[")
    ? "[" + value + "]"
    : value;
  const hostname = hostnameFromAuthority(authority);
  if (hostname === undefined) {
    throw new Error("Invalid OMEGA_HTTP_ALLOWED_HOSTS entry");
  }
  return hostname;
}

export function normalizeConfiguredOrigin(value: string): string {
  const origin = normalizedOrigin(value);
  if (origin === undefined) {
    throw new Error("Invalid OMEGA_HTTP_ALLOWED_ORIGINS entry");
  }
  return origin;
}
