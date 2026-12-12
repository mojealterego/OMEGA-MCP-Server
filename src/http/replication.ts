import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ClientCredential } from "./clients.js";
import type { CredentialStore } from "./credential-store.js";

const ENVELOPE_VERSION = 2;
const MAX_CREDENTIALS = 64;
const MAX_REPLICATION_BODY_BYTES = 256 * 1024;
const MAX_ACK_BODY_BYTES = 8 * 1024;
const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const VALID_SCOPES = new Set([
  "mcp.invoke",
  "system.health",
  "runtime.read",
  "runtime.probe",
  "credentials.manage"
]);

export interface CredentialReplicationIdentity {
  readonly clusterId: string;
  readonly nodeId: string;
  readonly authorityNodeId: string;
  readonly authorityEpoch: number;
  readonly leaseSeconds: number;
}

export interface CredentialReplicationStateSnapshot {
  readonly generation: number;
  readonly credentials: readonly ClientCredential[];
}

export interface CredentialReplicationPeer {
  readonly nodeId: string;
  readonly url: string;
  readonly secret: string;
}

export interface CredentialReplicationSnapshot {
  readonly version: 2;
  readonly clusterId: string;
  readonly authorityNodeId: string;
  readonly authorityEpoch: number;
  readonly targetNodeId: string;
  readonly generation: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly credentials: readonly ClientCredential[];
  readonly signature: string;
}

export interface CredentialReplicationAck {
  readonly version: 2;
  readonly clusterId: string;
  readonly nodeId: string;
  readonly authorityNodeId: string;
  readonly authorityEpoch: number;
  readonly generation: number;
  readonly status: "applied" | "unchanged";
  readonly issuedAt: number;
  readonly signature: string;
}

export interface CredentialReplicationSnapshotSource {
  getReplicationSnapshot(): CredentialReplicationStateSnapshot;
}

export interface CredentialReplicationPeerStatus {
  readonly nodeId: string;
  readonly status: "never_synced" | "synced" | "pending";
  readonly lastAttemptAtMs?: number;
  readonly lastAttemptGeneration?: number;
  readonly lastSuccessAtMs?: number;
  readonly lastGeneration?: number;
  readonly lastDurationMs?: number;
  readonly consecutiveFailures: number;
}

export interface CredentialReplicationHealthSnapshot {
  readonly running: boolean;
  readonly authorityNodeId: string;
  readonly authorityEpoch: number;
  readonly configuredPeers: number;
  readonly syncedPeers: number;
  readonly pendingPeers: number;
  readonly latestGeneration?: number;
  readonly lastSyncAtMs?: number;
  readonly lastDurationMs?: number;
  readonly peers: readonly CredentialReplicationPeerStatus[];
}

export interface CredentialReplicationSyncPort {
  syncNow(): Promise<CredentialReplicationResult>;
  getStatus?(): CredentialReplicationHealthSnapshot;
}

export interface CredentialReplicationApplyPort {
  applyReplicatedSnapshot(
    credentials: unknown,
    generation: number,
    authorityEpoch: number,
    leaseExpiresAt: number
  ): Promise<"applied" | "unchanged">;
}

export interface CredentialReplicationResult {
  readonly generation: number;
  readonly peers: readonly {
    readonly nodeId: string;
    readonly status: "synced" | "pending";
  }[];
}

export interface CredentialReplicationTransport {
  send(
    url: string,
    snapshot: CredentialReplicationSnapshot,
    signal: AbortSignal
  ): Promise<unknown>;
}

export class CredentialReplicationProtocolError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 409 | 410 | 413 | 500 | 502,
    message: string
  ) {
    super(message);
    this.name = "CredentialReplicationProtocolError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max;
}

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !NODE_ID_PATTERN.test(value)) {
    throw new CredentialReplicationProtocolError(400, "Invalid " + label);
  }
  return value;
}

function requireSecret(secret: string): Buffer {
  const bytes = Buffer.from(secret, "utf8");
  if (bytes.length < 32 || bytes.length > 4096) {
    throw new CredentialReplicationProtocolError(500, "Replication secret configuration is invalid");
  }
  return bytes;
}

function canonicalCredentials(input: unknown): readonly ClientCredential[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_CREDENTIALS) {
    throw new CredentialReplicationProtocolError(400, "Invalid credential snapshot size");
  }

  const clientIds = new Set<string>();
  const tokenDigests = new Set<string>();
  const credentials = input.map((item, index) => {
    if (!isRecord(item)) {
      throw new CredentialReplicationProtocolError(400, "Invalid credential snapshot entry");
    }
    const expectedKeys = [
      "clientId",
      "tokenDigest",
      "scopes",
      "expiresAt",
      "maxConcurrentRequests",
      "maxRequestsPerMinute"
    ];
    if (
      Object.keys(item).length !== expectedKeys.length ||
      Object.keys(item).some(key => !expectedKeys.includes(key))
    ) {
      throw new CredentialReplicationProtocolError(400, "Credential snapshot contains unsupported fields");
    }

    const clientId = requireIdentifier(item.clientId, "credential client ID");
    if (clientIds.has(clientId)) {
      throw new CredentialReplicationProtocolError(400, "Duplicate credential client ID");
    }
    if (typeof item.tokenDigest !== "string" || !DIGEST_PATTERN.test(item.tokenDigest)) {
      throw new CredentialReplicationProtocolError(400, "Invalid credential digest");
    }
    if (tokenDigests.has(item.tokenDigest)) {
      throw new CredentialReplicationProtocolError(400, "Duplicate credential digest");
    }
    if (
      !Array.isArray(item.scopes) ||
      item.scopes.length < 2 ||
      item.scopes.length > VALID_SCOPES.size ||
      item.scopes.some(scope => typeof scope !== "string" || !VALID_SCOPES.has(scope)) ||
      new Set(item.scopes).size !== item.scopes.length ||
      !item.scopes.includes("mcp.invoke") ||
      !item.scopes.some(scope => scope !== "mcp.invoke")
    ) {
      throw new CredentialReplicationProtocolError(400, "Invalid credential capability scopes");
    }
    if (!boundedInteger(item.expiresAt, 1, 4_102_444_800)) {
      throw new CredentialReplicationProtocolError(400, "Invalid credential expiry");
    }
    if (!boundedInteger(item.maxConcurrentRequests, 1, 64)) {
      throw new CredentialReplicationProtocolError(400, "Invalid credential concurrency limit");
    }
    if (!boundedInteger(item.maxRequestsPerMinute, 1, 6000)) {
      throw new CredentialReplicationProtocolError(400, "Invalid credential rate limit");
    }

    clientIds.add(clientId);
    tokenDigests.add(item.tokenDigest);
    return Object.freeze({
      clientId,
      tokenDigest: item.tokenDigest,
      scopes: Object.freeze([...item.scopes].sort()) as ClientCredential["scopes"],
      expiresAt: item.expiresAt,
      maxConcurrentRequests: item.maxConcurrentRequests,
      maxRequestsPerMinute: item.maxRequestsPerMinute
    });
  });

  credentials.sort((left, right) => left.clientId.localeCompare(right.clientId));
  return Object.freeze(credentials);
}

function snapshotPayload(input: {
  readonly version: 2;
  readonly clusterId: string;
  readonly authorityNodeId: string;
  readonly authorityEpoch: number;
  readonly targetNodeId: string;
  readonly generation: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly credentials: readonly ClientCredential[];
}): string {
  return JSON.stringify({
    version: input.version,
    clusterId: input.clusterId,
    authorityNodeId: input.authorityNodeId,
    authorityEpoch: input.authorityEpoch,
    targetNodeId: input.targetNodeId,
    generation: input.generation,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    credentials: input.credentials
  });
}

function hmac(secret: string, value: string): string {
  return createHmac("sha256", requireSecret(secret)).update(value, "utf8").digest("hex");
}

function signatureMatches(secret: string, value: string, signature: unknown): boolean {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const expected = Buffer.from(hmac(secret, value), "hex");
  const supplied = Buffer.from(signature, "hex");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export function createCredentialReplicationSnapshot(
  input: {
    readonly clusterId: string;
    readonly authorityNodeId: string;
    readonly authorityEpoch: number;
    readonly targetNodeId: string;
    readonly generation: number;
    readonly credentials: readonly ClientCredential[];
    readonly leaseSeconds: number;
  },
  secret: string,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): CredentialReplicationSnapshot {
  const clusterId = requireIdentifier(input.clusterId, "cluster ID");
  const authorityNodeId = requireIdentifier(input.authorityNodeId, "authority node ID");
  const targetNodeId = requireIdentifier(input.targetNodeId, "target node ID");
  if (!boundedInteger(input.authorityEpoch, 0, Number.MAX_SAFE_INTEGER)) {
    throw new CredentialReplicationProtocolError(400, "Invalid authority epoch");
  }
  if (!boundedInteger(input.generation, 0, Number.MAX_SAFE_INTEGER)) {
    throw new CredentialReplicationProtocolError(400, "Invalid credential generation");
  }
  if (!boundedInteger(input.leaseSeconds, 15, 300)) {
    throw new CredentialReplicationProtocolError(500, "Replication lease must be 15–300 seconds");
  }

  const credentials = canonicalCredentials(input.credentials);
  const payload = {
    version: ENVELOPE_VERSION as 2,
    clusterId,
    authorityNodeId,
    authorityEpoch: input.authorityEpoch,
    targetNodeId,
    generation: input.generation,
    issuedAt: nowEpochSeconds,
    expiresAt: nowEpochSeconds + input.leaseSeconds,
    credentials
  };
  return Object.freeze({
    ...payload,
    signature: hmac(secret, snapshotPayload(payload))
  });
}

export function verifyCredentialReplicationSnapshot(
  input: unknown,
  identity: CredentialReplicationIdentity,
  secret: string,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): CredentialReplicationSnapshot {
  if (!isRecord(input)) {
    throw new CredentialReplicationProtocolError(400, "Invalid replication envelope");
  }
  const expectedKeys = [
    "version",
    "clusterId",
    "authorityNodeId",
    "authorityEpoch",
    "targetNodeId",
    "generation",
    "issuedAt",
    "expiresAt",
    "credentials",
    "signature"
  ];
  if (
    Object.keys(input).length !== expectedKeys.length ||
    Object.keys(input).some(key => !expectedKeys.includes(key))
  ) {
    throw new CredentialReplicationProtocolError(400, "Replication envelope has unsupported fields");
  }

  if (input.version !== ENVELOPE_VERSION) {
    throw new CredentialReplicationProtocolError(400, "Unsupported replication envelope version");
  }
  const clusterId = requireIdentifier(input.clusterId, "cluster ID");
  const authorityNodeId = requireIdentifier(input.authorityNodeId, "authority node ID");
  const targetNodeId = requireIdentifier(input.targetNodeId, "target node ID");

  if (clusterId !== identity.clusterId ||
      authorityNodeId !== identity.authorityNodeId ||
      input.authorityEpoch !== identity.authorityEpoch) {
    throw new CredentialReplicationProtocolError(403, "Replication cluster, authority or epoch mismatch");
  }
  if (!boundedInteger(input.authorityEpoch, 0, Number.MAX_SAFE_INTEGER)) {
    throw new CredentialReplicationProtocolError(400, "Invalid authority epoch");
  }
  if (targetNodeId !== identity.nodeId) {
    throw new CredentialReplicationProtocolError(403, "Replication target mismatch");
  }
  if (!boundedInteger(input.generation, 0, Number.MAX_SAFE_INTEGER)) {
    throw new CredentialReplicationProtocolError(400, "Invalid replication generation");
  }
  if (!boundedInteger(input.issuedAt, 1, 4_102_444_800) ||
      !boundedInteger(input.expiresAt, 1, 4_102_444_800)) {
    throw new CredentialReplicationProtocolError(400, "Invalid replication timestamps");
  }
  if (input.issuedAt > nowEpochSeconds + 30) {
    throw new CredentialReplicationProtocolError(400, "Replication envelope is from the future");
  }
  if (input.expiresAt <= nowEpochSeconds) {
    throw new CredentialReplicationProtocolError(410, "Replication lease has expired");
  }
  const leaseSeconds = input.expiresAt - input.issuedAt;
  if (leaseSeconds < 15 || leaseSeconds > identity.leaseSeconds) {
    throw new CredentialReplicationProtocolError(400, "Replication lease duration is invalid");
  }

  const credentials = canonicalCredentials(input.credentials);
  const payload = {
    version: ENVELOPE_VERSION as 2,
    clusterId,
    authorityNodeId,
    authorityEpoch: input.authorityEpoch as number,
    targetNodeId,
    generation: input.generation,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    credentials
  };
  if (!signatureMatches(secret, snapshotPayload(payload), input.signature)) {
    throw new CredentialReplicationProtocolError(401, "Replication signature is invalid");
  }

  return Object.freeze({
    ...payload,
    signature: input.signature as string
  });
}

function ackPayload(input: Omit<CredentialReplicationAck, "signature">): string {
  return JSON.stringify({
    version: input.version,
    clusterId: input.clusterId,
    nodeId: input.nodeId,
    authorityNodeId: input.authorityNodeId,
    authorityEpoch: input.authorityEpoch,
    generation: input.generation,
    status: input.status,
    issuedAt: input.issuedAt
  });
}

export function createCredentialReplicationAck(
  input: {
    readonly clusterId: string;
    readonly nodeId: string;
    readonly authorityNodeId: string;
    readonly authorityEpoch: number;
    readonly generation: number;
    readonly status: "applied" | "unchanged";
  },
  secret: string,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): CredentialReplicationAck {
  if (!boundedInteger(input.authorityEpoch, 0, Number.MAX_SAFE_INTEGER) ||
      !boundedInteger(input.generation, 0, Number.MAX_SAFE_INTEGER)) {
    throw new CredentialReplicationProtocolError(400, "Invalid acknowledgement epoch or generation");
  }
  const payload = {
    version: ENVELOPE_VERSION as 2,
    clusterId: requireIdentifier(input.clusterId, "cluster ID"),
    nodeId: requireIdentifier(input.nodeId, "node ID"),
    authorityNodeId: requireIdentifier(input.authorityNodeId, "authority node ID"),
    authorityEpoch: input.authorityEpoch,
    generation: input.generation,
    status: input.status,
    issuedAt: nowEpochSeconds
  };
  return Object.freeze({ ...payload, signature: hmac(secret, ackPayload(payload)) });
}

export function verifyCredentialReplicationAck(
  input: unknown,
  peer: CredentialReplicationPeer,
  identity: Pick<CredentialReplicationIdentity, "clusterId" | "authorityNodeId" | "authorityEpoch">,
  generation: number,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): CredentialReplicationAck {
  if (!isRecord(input)) {
    throw new CredentialReplicationProtocolError(502, "Invalid replication acknowledgement");
  }
  const expectedKeys = [
    "version",
    "clusterId",
    "nodeId",
    "authorityNodeId",
    "authorityEpoch",
    "generation",
    "status",
    "issuedAt",
    "signature"
  ];
  if (
    Object.keys(input).length !== expectedKeys.length ||
    Object.keys(input).some(key => !expectedKeys.includes(key)) ||
    input.version !== ENVELOPE_VERSION
  ) {
    throw new CredentialReplicationProtocolError(502, "Invalid replication acknowledgement schema");
  }

  const ackGeneration = input.generation;
  const ackIssuedAt = input.issuedAt;
  const ackStatus = input.status;
  if (
    !boundedInteger(ackGeneration, 0, Number.MAX_SAFE_INTEGER) ||
    !boundedInteger(ackIssuedAt, nowEpochSeconds - 60, nowEpochSeconds + 30) ||
    (ackStatus !== "applied" && ackStatus !== "unchanged")
  ) {
    throw new CredentialReplicationProtocolError(502, "Replication acknowledgement fields are invalid");
  }
  const payload: Omit<CredentialReplicationAck, "signature"> = {
    version: ENVELOPE_VERSION,
    clusterId: requireIdentifier(input.clusterId, "ack cluster ID"),
    nodeId: requireIdentifier(input.nodeId, "ack node ID"),
    authorityNodeId: requireIdentifier(input.authorityNodeId, "ack authority node ID"),
    authorityEpoch: input.authorityEpoch as number,
    generation: ackGeneration,
    status: ackStatus,
    issuedAt: ackIssuedAt
  };
  if (
    payload.clusterId !== identity.clusterId ||
    payload.nodeId !== peer.nodeId ||
    payload.authorityNodeId !== identity.authorityNodeId ||
    payload.authorityEpoch !== identity.authorityEpoch ||
    payload.generation !== generation ||
    (payload.status !== "applied" && payload.status !== "unchanged") ||
    !boundedInteger(payload.issuedAt, nowEpochSeconds - 60, nowEpochSeconds + 30) ||
    !signatureMatches(peer.secret, ackPayload(payload), input.signature)
  ) {
    throw new CredentialReplicationProtocolError(502, "Replication acknowledgement failed verification");
  }
  return Object.freeze({ ...payload, signature: input.signature as string });
}

export interface CredentialReplicationHttpHandlerConfig {
  readonly identity: CredentialReplicationIdentity;
  readonly secret: string;
  readonly maxBodyBytes?: number;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(body, "utf8"))
  });
  response.end(body);
}

async function readBoundedJson(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const rawLength = request.headers["content-length"];
  if (rawLength !== undefined) {
    if (typeof rawLength !== "string" || !/^[0-9]+$/.test(rawLength)) {
      throw new CredentialReplicationProtocolError(400, "Invalid replication Content-Length");
    }
    if (Number(rawLength) > maxBytes) {
      throw new CredentialReplicationProtocolError(413, "Replication body is too large");
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      request.resume();
      throw new CredentialReplicationProtocolError(413, "Replication body is too large");
    }
    chunks.push(buffer);
  }
  if (totalBytes === 0) {
    throw new CredentialReplicationProtocolError(400, "Replication body is empty");
  }

  try {
    return JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8")) as unknown;
  } catch {
    throw new CredentialReplicationProtocolError(400, "Replication body is not valid JSON");
  }
}

export function createCredentialReplicationHttpHandler(
  config: CredentialReplicationHttpHandlerConfig,
  store: CredentialStore
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const maxBodyBytes = config.maxBodyBytes ?? MAX_REPLICATION_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > MAX_REPLICATION_BODY_BYTES) {
    throw new Error("Replication max body size must be from 1 KiB to 256 KiB");
  }
  return async (request, response) => {
    try {
      if (request.method !== "POST") {
        sendJson(response, 405, { error: "method_not_allowed" });
        return;
      }
      if (
        request.headers.origin !== undefined ||
        request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
      ) {
        sendJson(response, 415, { error: "unsupported_request_headers" });
        return;
      }

      const raw = await readBoundedJson(request, maxBodyBytes);
      const envelope = verifyCredentialReplicationSnapshot(
        raw,
        config.identity,
        config.secret
      );
      const status = await store.applyReplicatedSnapshot(
        envelope.credentials,
        envelope.generation,
        envelope.authorityEpoch,
        envelope.expiresAt
      );
      const ack = createCredentialReplicationAck({
        clusterId: config.identity.clusterId,
        nodeId: config.identity.nodeId,
        authorityNodeId: config.identity.authorityNodeId,
        authorityEpoch: config.identity.authorityEpoch,
        generation: envelope.generation,
        status
      }, config.secret);
      sendJson(response, 200, ack);
    } catch (error) {
      if (error instanceof CredentialReplicationProtocolError) {
        sendJson(response, error.status, { error: "replication_rejected" });
        return;
      }
      const message = error instanceof Error ? error.message : "";
      const status = /generation|conflict|stale/i.test(message) ? 409 : 422;
      sendJson(response, status, { error: "replication_rejected" });
    }
  };
}

async function readBoundedResponseBody(
  response: Response,
  maxBytes: number
): Promise<string> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    if (!/^[0-9]+$/.test(declaredLength)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Replication acknowledgement has an invalid Content-Length");
    }
    if (Number(declaredLength) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Replication acknowledgement exceeds size limit");
    }
  }

  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      totalBytes += result.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Replication acknowledgement exceeds size limit");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), totalBytes).toString("utf8");
}

export class HttpCredentialReplicationTransport implements CredentialReplicationTransport {
  constructor(private readonly timeoutMs = 5000) {}

  async send(
    url: string,
    snapshot: CredentialReplicationSnapshot,
    signal: AbortSignal
  ): Promise<unknown> {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(snapshot),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Replication peer returned HTTP " + response.status);
    }

    const text = await readBoundedResponseBody(response, MAX_ACK_BODY_BYTES);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("Replication peer returned invalid JSON");
    }
  }
}

export class CredentialReplicationPublisher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private resyncRequested = false;
  private readonly activeControllers = new Set<AbortController>();
  private readonly peerStatuses = new Map<string, CredentialReplicationPeerStatus>();
  private lastSyncAtMs: number | undefined;
  private lastDurationMs: number | undefined;
  private latestGeneration: number | undefined;

  constructor(
    private readonly identity: CredentialReplicationIdentity,
    private readonly peers: readonly CredentialReplicationPeer[],
    private readonly source: CredentialReplicationSnapshotSource,
    private readonly transport: CredentialReplicationTransport = new HttpCredentialReplicationTransport()
  ) {
    for (const peer of peers) {
      this.peerStatuses.set(peer.nodeId, Object.freeze({
        nodeId: peer.nodeId,
        status: "never_synced",
        consecutiveFailures: 0
      }));
    }
  }

  getStatus(): CredentialReplicationHealthSnapshot {
    const peers = Object.freeze([...this.peerStatuses.values()].map(status =>
      Object.freeze({ ...status })
    ));
    const syncedPeers = peers.filter(peer => peer.status === "synced").length;
    return Object.freeze({
      running: this.running,
      authorityNodeId: this.identity.authorityNodeId,
      authorityEpoch: this.identity.authorityEpoch,
      configuredPeers: peers.length,
      syncedPeers,
      pendingPeers: peers.length - syncedPeers,
      ...(this.latestGeneration === undefined ? {} : { latestGeneration: this.latestGeneration }),
      ...(this.lastSyncAtMs === undefined ? {} : { lastSyncAtMs: this.lastSyncAtMs }),
      ...(this.lastDurationMs === undefined ? {} : { lastDurationMs: this.lastDurationMs }),
      peers
    });
  }

  private updatePeerStatus(nodeId: string, status: CredentialReplicationPeerStatus): void {
    this.peerStatuses.set(nodeId, Object.freeze(status));
  }

  start(): void {
    if (this.timer !== undefined || this.peers.length === 0) return;
    const intervalMs = Math.max(1000, Math.floor(this.identity.leaseSeconds * 1000 / 3));
    this.timer = setInterval(() => {
      void this.syncNow().catch(() => undefined);
    }, intervalMs);
    this.timer.unref();
    void this.syncNow().catch(() => undefined);
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const controller of this.activeControllers) controller.abort();
    this.activeControllers.clear();
  }

  async syncNow(): Promise<CredentialReplicationResult> {
    const snapshotState = this.source.getReplicationSnapshot();
    const generation = snapshotState.generation;
    if (this.running) {
      this.resyncRequested = true;
      return {
        generation,
        peers: this.peers.map(peer => ({ nodeId: peer.nodeId, status: "pending" }))
      };
    }

    this.running = true;
    const syncStartedAt = Date.now();
    this.latestGeneration = generation;
    try {
      const credentials = snapshotState.credentials;
      const results = await Promise.all(this.peers.map(async peer => {
        const peerStartedAt = Date.now();
        const previous = this.peerStatuses.get(peer.nodeId);
        this.updatePeerStatus(peer.nodeId, {
          nodeId: peer.nodeId,
          status: "pending",
          lastAttemptAtMs: peerStartedAt,
          lastAttemptGeneration: generation,
          ...(previous?.lastSuccessAtMs === undefined ? {} : { lastSuccessAtMs: previous.lastSuccessAtMs }),
          ...(previous?.lastGeneration === undefined ? {} : { lastGeneration: previous.lastGeneration }),
          consecutiveFailures: previous?.consecutiveFailures ?? 0,
          ...(previous?.lastDurationMs === undefined ? {} : { lastDurationMs: previous.lastDurationMs })
        });
        const snapshot = createCredentialReplicationSnapshot({
          clusterId: this.identity.clusterId,
          authorityNodeId: this.identity.authorityNodeId,
          authorityEpoch: this.identity.authorityEpoch,
          targetNodeId: peer.nodeId,
          generation,
          credentials,
          leaseSeconds: this.identity.leaseSeconds
        }, peer.secret);
        const controller = new AbortController();
        this.activeControllers.add(controller);
        try {
          const rawAck = await this.transport.send(peer.url, snapshot, controller.signal);
          verifyCredentialReplicationAck(
            rawAck,
            peer,
            this.identity,
            generation
          );
          const completedAt = Date.now();
          this.updatePeerStatus(peer.nodeId, {
            nodeId: peer.nodeId,
            status: "synced",
            lastAttemptAtMs: peerStartedAt,
            lastAttemptGeneration: generation,
            lastSuccessAtMs: completedAt,
            lastGeneration: generation,
            lastDurationMs: Math.max(0, completedAt - peerStartedAt),
            consecutiveFailures: 0
          });
          return { nodeId: peer.nodeId, status: "synced" as const };
        } catch {
          const completedAt = Date.now();
          const current = this.peerStatuses.get(peer.nodeId);
          this.updatePeerStatus(peer.nodeId, {
            nodeId: peer.nodeId,
            status: "pending",
            lastAttemptAtMs: peerStartedAt,
            lastAttemptGeneration: generation,
            ...(current?.lastSuccessAtMs === undefined ? {} : { lastSuccessAtMs: current.lastSuccessAtMs }),
            ...(current?.lastGeneration === undefined ? {} : { lastGeneration: current.lastGeneration }),
            lastDurationMs: Math.max(0, completedAt - peerStartedAt),
            consecutiveFailures: (current?.consecutiveFailures ?? 0) + 1
          });
          return { nodeId: peer.nodeId, status: "pending" as const };
        } finally {
          this.activeControllers.delete(controller);
          controller.abort();
        }
      }));
      return Object.freeze({ generation, peers: Object.freeze(results) });
    } finally {
      this.running = false;
      this.lastSyncAtMs = Date.now();
      this.lastDurationMs = Math.max(0, this.lastSyncAtMs - syncStartedAt);
      if (this.resyncRequested && this.timer !== undefined) {
        this.resyncRequested = false;
        queueMicrotask(() => { void this.syncNow().catch(() => undefined); });
      } else {
        this.resyncRequested = false;
      }
    }
  }
}
