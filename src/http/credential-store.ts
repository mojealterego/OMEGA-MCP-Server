import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseClientCredentials, type ClientCredential, type OmegaHttpScope } from "./clients.js";
import {
  verifyCredentialFailoverCertificate,
  type CredentialFailoverCertificate
} from "./failover.js";

const STATE_VERSION = 3;
const MAX_CREDENTIALS = 64;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;
const HEX_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const VALID_SCOPES = new Set<string>([
  "mcp.invoke",
  "system.health",
  "runtime.read",
  "runtime.probe",
  "credentials.manage"
]);

export interface CredentialSummary {
  readonly clientId: string;
  readonly scopes: readonly OmegaHttpScope[];
  readonly expiresAt: number;
  readonly maxConcurrentRequests: number;
  readonly maxRequestsPerMinute: number;
}

export interface IssueCredentialInput {
  readonly clientId: string;
  readonly scopes: readonly OmegaHttpScope[];
  readonly expiresInSeconds: number;
  readonly maxConcurrentRequests: number;
  readonly maxRequestsPerMinute: number;
}

export interface IssuedCredential {
  readonly clientId: string;
  readonly token: string;
  readonly expiresAt: number;
}

export interface RevokedCredential {
  readonly clientId: string;
  readonly generation: number;
}

export type CredentialStoreRole = "standalone" | "authority" | "replica";

export interface CredentialStoreOptions {
  readonly role?: CredentialStoreRole;
  readonly clusterId?: string;
  readonly nodeId?: string;
  readonly authorityNodeId?: string;
  readonly authorityEpoch?: number;
  readonly failoverCertificate?: CredentialFailoverCertificate;
  readonly failoverPublicKey?: string;
}

interface DurableStoreIdentity {
  readonly role: CredentialStoreRole;
  readonly clusterId?: string;
  readonly nodeId?: string;
  readonly authorityNodeId?: string;
  readonly authorityEpoch?: number;
}

export type ReplicatedSnapshotResult = "applied" | "unchanged";

export interface CredentialManagementPort {
  getGeneration(): number;
  getAuthorityEpoch?(): number;
  getRole?(): CredentialStoreRole;
  list(): readonly CredentialSummary[];
  issue(input: IssueCredentialInput): Promise<IssuedCredential>;
  rotate(clientId: string): Promise<IssuedCredential>;
  revoke(clientId: string): Promise<RevokedCredential>;
}

interface LockHandle {
  readonly nonce: string;
  readonly path: string;
  readonly handle: Awaited<ReturnType<typeof open>>;
}

function sha256(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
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

function validateCredential(value: unknown): ClientCredential {
  if (!isRecord(value)) throw new Error("Persisted credential entry must be an object");

  const allowedKeys = new Set([
    "clientId",
    "tokenDigest",
    "scopes",
    "expiresAt",
    "maxConcurrentRequests",
    "maxRequestsPerMinute"
  ]);
  if (Object.keys(value).some(key => !allowedKeys.has(key))) {
    throw new Error("Persisted credential contains an unsupported field");
  }

  if (typeof value.clientId !== "string" || !CLIENT_ID_PATTERN.test(value.clientId)) {
    throw new Error("Persisted credential has an invalid client ID");
  }
  if (typeof value.tokenDigest !== "string" || !HEX_DIGEST_PATTERN.test(value.tokenDigest)) {
    throw new Error("Persisted credential has an invalid token digest");
  }
  if (
    !Array.isArray(value.scopes) ||
    value.scopes.length < 1 ||
    value.scopes.length > VALID_SCOPES.size ||
    value.scopes.some(scope => typeof scope !== "string" || !VALID_SCOPES.has(scope)) ||
    new Set(value.scopes).size !== value.scopes.length ||
    !value.scopes.some(scope => scope !== "mcp.invoke")
  ) {
    throw new Error("Persisted credential has invalid scopes; at least one capability scope is required");
  }
  if (!boundedInteger(value.expiresAt, 1, 4_102_444_800)) {
    throw new Error("Persisted credential has an invalid expiry timestamp");
  }
  if (!boundedInteger(value.maxConcurrentRequests, 1, 64)) {
    throw new Error("Persisted credential has an invalid concurrency limit");
  }
  if (!boundedInteger(value.maxRequestsPerMinute, 1, 6000)) {
    throw new Error("Persisted credential has an invalid rate limit");
  }

  const effectiveScopes = [
    "mcp.invoke",
    ...value.scopes.filter(scope => scope !== "mcp.invoke")
  ];
  return Object.freeze({
    clientId: value.clientId,
    tokenDigest: value.tokenDigest,
    scopes: Object.freeze(effectiveScopes) as readonly OmegaHttpScope[],
    expiresAt: value.expiresAt,
    maxConcurrentRequests: value.maxConcurrentRequests,
    maxRequestsPerMinute: value.maxRequestsPerMinute
  });
}

function validateCredentialSet(
  values: readonly unknown[],
  nowEpochSeconds: number,
  requireActiveManager = true
): readonly ClientCredential[] {
  if (values.length < 1 || values.length > MAX_CREDENTIALS) {
    throw new Error("Credential registry must contain 1–64 entries");
  }

  const ids = new Set<string>();
  const digests = new Set<string>();
  const credentials = values.map(value => {
    const credential = validateCredential(value);
    if (ids.has(credential.clientId)) throw new Error("Duplicate credential client ID");
    if (digests.has(credential.tokenDigest)) throw new Error("Duplicate credential token digest");
    ids.add(credential.clientId);
    digests.add(credential.tokenDigest);
    return credential;
  });

  if (requireActiveManager && !credentials.some(credential =>
    credential.expiresAt > nowEpochSeconds && credential.scopes.includes("credentials.manage")
  )) {
    throw new Error("At least one active credentials.manage client is required");
  }

  return Object.freeze(credentials);
}

function validateIssueInput(input: IssueCredentialInput): IssueCredentialInput {
  if (!CLIENT_ID_PATTERN.test(input.clientId)) throw new Error("Invalid client ID");
  if (
    !Array.isArray(input.scopes) ||
    input.scopes.length < 1 ||
    input.scopes.length > VALID_SCOPES.size ||
    input.scopes.some(scope => !VALID_SCOPES.has(scope)) ||
    new Set(input.scopes).size !== input.scopes.length ||
    !input.scopes.some(scope => scope !== "mcp.invoke")
  ) {
    throw new Error("Invalid credential scopes; at least one capability scope is required");
  }
  if (!boundedInteger(input.expiresInSeconds, 300, 366 * 24 * 60 * 60)) {
    throw new Error("Credential lifetime must be between five minutes and 366 days");
  }
  if (!boundedInteger(input.maxConcurrentRequests, 1, 64)) {
    throw new Error("Concurrency limit must be from 1 to 64");
  }
  if (!boundedInteger(input.maxRequestsPerMinute, 1, 6000)) {
    throw new Error("Rate limit must be from 1 to 6000");
  }
  return input;
}

export class CredentialStore implements CredentialManagementPort {
  private credentials: readonly ClientCredential[];
  private generation: number;
  private mutationQueue: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly statePath: string,
    private readonly lock: LockHandle,
    private readonly storeIdentity: DurableStoreIdentity,
    initialCredentials: readonly ClientCredential[],
    generation: number,
    private replicationLeaseExpiresAt: number
  ) {
    this.credentials = initialCredentials;
    this.generation = generation;
  }

  static async open(
    bootstrap: readonly ClientCredential[] | string,
    statePath: string,
    options: CredentialStoreOptions = {},
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<CredentialStore> {
    const role = options.role ?? "standalone";
    if (
      role === "replica" &&
      (typeof bootstrap === "string" ? bootstrap.trim().length > 0 : bootstrap.length > 0)
    ) {
      throw new Error("Replica credential stores cannot use local bootstrap credentials");
    }
    const nodePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;
    const hasReplicationIdentity =
      options.clusterId !== undefined ||
      options.nodeId !== undefined ||
      options.authorityNodeId !== undefined ||
      options.authorityEpoch !== undefined ||
      options.failoverCertificate !== undefined ||
      options.failoverPublicKey !== undefined;

    let storeIdentity: DurableStoreIdentity;
    if (role === "standalone") {
      if (hasReplicationIdentity) {
        throw new Error("Standalone credential stores cannot have replication identity");
      }
      storeIdentity = Object.freeze({ role });
    } else {
      const clusterId = options.clusterId;
      const nodeId = options.nodeId;
      const authorityNodeId = options.authorityNodeId;
      const authorityEpoch = options.authorityEpoch ?? 0;
      if (
        clusterId === undefined || !nodePattern.test(clusterId) ||
        nodeId === undefined || !nodePattern.test(nodeId) ||
        authorityNodeId === undefined || !nodePattern.test(authorityNodeId) ||
        !boundedInteger(authorityEpoch, 0, Number.MAX_SAFE_INTEGER)
      ) {
        throw new Error("Authority and replica stores require a complete cluster/node identity");
      }
      if (
        (role === "authority" && authorityNodeId !== nodeId) ||
        (role === "replica" && authorityNodeId === nodeId)
      ) {
        throw new Error("Credential store role conflicts with its authority/node identity");
      }
      storeIdentity = Object.freeze({ role, clusterId, nodeId, authorityNodeId, authorityEpoch });
    }

    const absolutePath = resolve(statePath);
    const directory = dirname(absolutePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error("Credential state directory must be a real directory");
    }
    if ((directoryStat.mode & 0o077) !== 0) {
      throw new Error("Credential state directory permissions must not grant group or other access");
    }

    const lockPath = absolutePath + ".lock";
    const nonce = randomUUID();
    let lockHandle: LockHandle | undefined;

    try {
      const handle = await open(lockPath, "wx", 0o600);
      lockHandle = { nonce, path: lockPath, handle };
      await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }), "utf8");
      await handle.sync();

      let credentials: readonly ClientCredential[] = Object.freeze([]);
      let generation = 0;
      let replicationLeaseExpiresAt = 0;
      try {
        const fileStat = await lstat(absolutePath);
        if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
          throw new Error("Credential state path must be a regular file, not a symlink");
        }
        if ((fileStat.mode & 0o077) !== 0) {
          throw new Error("Credential state file permissions must not grant group or other access");
        }
        const raw = await readFile(absolutePath, "utf8");
        if (Buffer.byteLength(raw, "utf8") > 256 * 1024) {
          throw new Error("Credential state file exceeds 256 KiB");
        }
        const parsed: unknown = JSON.parse(raw);
        if (
          !isRecord(parsed) ||
          Object.keys(parsed).some(key => ![
            "version",
            "generation",
            "credentials",
            "replicationLeaseExpiresAt",
            "role",
            "clusterId",
            "nodeId",
            "authorityNodeId",
            "authorityEpoch"
          ].includes(key)) ||
          (parsed.version !== 1 && parsed.version !== 2 && parsed.version !== STATE_VERSION) ||
          !boundedInteger(parsed.generation, 0, Number.MAX_SAFE_INTEGER) ||
          !Array.isArray(parsed.credentials) ||
          (parsed.replicationLeaseExpiresAt !== undefined &&
            !boundedInteger(parsed.replicationLeaseExpiresAt, 0, 4_102_444_800)) ||
          (parsed.authorityEpoch !== undefined &&
            !boundedInteger(parsed.authorityEpoch, 0, Number.MAX_SAFE_INTEGER)) ||
          (parsed.role !== undefined &&
            parsed.role !== "standalone" &&
            parsed.role !== "authority" &&
            parsed.role !== "replica")
        ) {
          throw new Error("Credential state file has an invalid schema");
        }
        const persistedRole = parsed.role ?? "standalone";
        const persistedEpoch = parsed.authorityEpoch ?? 0;
        const isSafeStandaloneUpgrade =
          persistedRole === "standalone" &&
          role === "authority" &&
          storeIdentity.authorityEpoch === 0 &&
          parsed.clusterId === undefined &&
          parsed.nodeId === undefined &&
          parsed.authorityNodeId === undefined &&
          persistedEpoch === 0 &&
          (parsed.replicationLeaseExpiresAt === undefined || parsed.replicationLeaseExpiresAt === 0);

        let verifiedFailover: CredentialFailoverCertificate | undefined;
        if (
          (persistedRole === "replica" || persistedRole === "authority") &&
          role !== "standalone" &&
          (persistedRole !== role ||
            parsed.clusterId !== storeIdentity.clusterId ||
            parsed.nodeId !== storeIdentity.nodeId ||
            parsed.authorityNodeId !== storeIdentity.authorityNodeId ||
            persistedEpoch !== storeIdentity.authorityEpoch) &&
          options.failoverCertificate !== undefined &&
          options.failoverPublicKey !== undefined &&
          typeof parsed.clusterId === "string" &&
          typeof parsed.nodeId === "string" &&
          typeof parsed.authorityNodeId === "string"
        ) {
          verifiedFailover = verifyCredentialFailoverCertificate(
            options.failoverCertificate,
            options.failoverPublicKey,
            {
              clusterId: parsed.clusterId,
              nodeId: parsed.nodeId,
              authorityNodeId: parsed.authorityNodeId,
              authorityEpoch: persistedEpoch,
              role: persistedRole,
              generation: parsed.generation
            },
            {
              clusterId: storeIdentity.clusterId as string,
              nodeId: storeIdentity.nodeId as string,
              authorityNodeId: storeIdentity.authorityNodeId as string,
              authorityEpoch: storeIdentity.authorityEpoch as number,
              role: role as "authority" | "replica"
            },
            nowEpochSeconds
          );
        }
        const isFailoverTransition = verifiedFailover !== undefined;

        if (persistedRole !== role && !isSafeStandaloneUpgrade && !isFailoverTransition) {
          throw new Error("Credential store role mismatch; refuse to reuse a store owned by another node role");
        }

        if (role === "authority" || role === "replica") {
          if (!isSafeStandaloneUpgrade && !isFailoverTransition) {
            if (
              parsed.clusterId !== storeIdentity.clusterId ||
              parsed.nodeId !== storeIdentity.nodeId ||
              parsed.authorityNodeId !== storeIdentity.authorityNodeId ||
              persistedEpoch !== storeIdentity.authorityEpoch
            ) {
              throw new Error("Credential store cluster/node identity mismatch");
            }
          }
        } else if (
          parsed.clusterId !== undefined ||
          parsed.nodeId !== undefined ||
          parsed.authorityNodeId !== undefined
        ) {
          throw new Error("Standalone process cannot open a cluster-bound credential store");
        }

        if (isFailoverTransition) {
          if (role === "authority") {
            if (parsed.generation !== verifiedFailover?.promotedGeneration) {
              throw new Error("Candidate generation changed during authority promotion");
            }
            credentials = validateCredentialSet(parsed.credentials, nowEpochSeconds);
            generation = 1;
          } else {
            credentials = Object.freeze([]);
            generation = 0;
          }
          replicationLeaseExpiresAt = 0;
          await CredentialStore.persistState(
            absolutePath,
            credentials,
            generation,
            replicationLeaseExpiresAt,
            storeIdentity
          );
        } else {
          if (role === "replica" && parsed.credentials.length === 0) {
            credentials = Object.freeze([]);
          } else {
            credentials = validateCredentialSet(
              parsed.credentials,
              nowEpochSeconds,
              role !== "replica"
            );
          }
          generation = parsed.generation;
          replicationLeaseExpiresAt = parsed.replicationLeaseExpiresAt ?? 0;
        }
        const needsStoreIdentityMigration =
          parsed.role === undefined ||
          parsed.version !== STATE_VERSION ||
          isSafeStandaloneUpgrade;
        const needsScopeMigration = !isFailoverTransition && parsed.credentials.some(
          entry => isRecord(entry) &&
            Array.isArray(entry.scopes) &&
            !entry.scopes.includes("mcp.invoke")
        );
        if (needsScopeMigration || isSafeStandaloneUpgrade) {
          const migratedGeneration = generation + (isSafeStandaloneUpgrade ? 1 : 0) + (needsScopeMigration ? 1 : 0);
          if (!Number.isSafeInteger(migratedGeneration)) {
            throw new Error("Credential registry generation is exhausted during scope migration");
          }
          await CredentialStore.persistState(
            absolutePath,
            credentials,
            migratedGeneration,
            replicationLeaseExpiresAt,
            storeIdentity
          );
          generation = migratedGeneration;
        } else if (needsStoreIdentityMigration) {
          await CredentialStore.persistState(
            absolutePath,
            credentials,
            generation,
            replicationLeaseExpiresAt,
            storeIdentity
          );
        }
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") {
          if (role !== "standalone" && storeIdentity.authorityEpoch !== 0) {
            throw new Error("A node cannot bootstrap directly into a non-zero authority epoch without its prior durable replica state");
          }
          if (role === "replica") {
            credentials = Object.freeze([]);
            replicationLeaseExpiresAt = 0;
          } else {
            credentials = typeof bootstrap === "string"
              ? parseClientCredentials(bootstrap, nowEpochSeconds)
              : validateCredentialSet(bootstrap, nowEpochSeconds);
            credentials = validateCredentialSet(credentials, nowEpochSeconds);
          }
          await CredentialStore.persistState(
            absolutePath,
            credentials,
            generation,
            replicationLeaseExpiresAt,
            storeIdentity
          );
        } else {
          throw error;
        }
      }

      return new CredentialStore(
        absolutePath,
        lockHandle,
        storeIdentity,
        credentials,
        generation,
        replicationLeaseExpiresAt
      );
    } catch (error) {
      if (lockHandle !== undefined) {
        await lockHandle.handle.close().catch(() => undefined);
        await CredentialStore.releaseLock(lockHandle).catch(() => undefined);
      }
      throw error;
    }
  }

  getCredentials(): readonly ClientCredential[] {
    return this.credentials;
  }

  getCredentialsForAuthentication(nowEpochSeconds = Math.floor(Date.now() / 1000)): readonly ClientCredential[] {
    if (this.storeIdentity.role === "replica" && (
      this.replicationLeaseExpiresAt <= nowEpochSeconds ||
      this.credentials.length === 0
    )) {
      throw new Error("Replica credential snapshot lease is absent or expired");
    }
    return this.credentials;
  }

  getRole(): CredentialStoreRole {
    return this.storeIdentity.role;
  }

  getGeneration(): number {
    return this.generation;
  }

  getAuthorityEpoch(): number {
    return this.storeIdentity.authorityEpoch ?? 0;
  }

  getReplicationSnapshot(): {
    readonly generation: number;
    readonly credentials: readonly ClientCredential[];
  } {
    return Object.freeze({
      generation: this.generation,
      credentials: this.credentials
    });
  }

  list(): readonly CredentialSummary[] {
    return Object.freeze(this.credentials.map(credential => Object.freeze({
      clientId: credential.clientId,
      scopes: credential.scopes,
      expiresAt: credential.expiresAt,
      maxConcurrentRequests: credential.maxConcurrentRequests,
      maxRequestsPerMinute: credential.maxRequestsPerMinute
    })));
  }

  issue(input: IssueCredentialInput): Promise<IssuedCredential> {
    this.ensureWritable();
    const safeInput: IssueCredentialInput = Object.freeze({
      ...input,
      scopes: Object.freeze([...input.scopes])
    });
    validateIssueInput(safeInput);

    return this.enqueue(async () => {
      this.ensureOpen();
      const now = Math.floor(Date.now() / 1000);
      if (this.credentials.some(credential => credential.clientId === safeInput.clientId)) {
        throw new Error("Client ID already exists");
      }
      if (this.credentials.length >= MAX_CREDENTIALS) {
        throw new Error("Credential registry is full");
      }

      const token = randomBytes(48).toString("base64url");
      const credential: ClientCredential = Object.freeze({
        clientId: safeInput.clientId,
        tokenDigest: sha256(token),
        scopes: Object.freeze([
          "mcp.invoke",
          ...safeInput.scopes.filter(scope => scope !== "mcp.invoke")
        ]),
        expiresAt: now + safeInput.expiresInSeconds,
        maxConcurrentRequests: safeInput.maxConcurrentRequests,
        maxRequestsPerMinute: safeInput.maxRequestsPerMinute
      });
      const next = Object.freeze([...this.credentials, credential]);
      await this.commit(next);
      return Object.freeze({ clientId: safeInput.clientId, token, expiresAt: credential.expiresAt });
    });
  }

  rotate(clientId: string): Promise<IssuedCredential> {
    this.ensureWritable();
    return this.enqueue(async () => {
      this.ensureOpen();
      const now = Math.floor(Date.now() / 1000);
      const current = this.credentials.find(credential => credential.clientId === clientId);
      if (current === undefined || current.expiresAt <= now) {
        throw new Error("Active credential not found");
      }
      if (
        current.scopes.includes("credentials.manage") &&
        !this.credentials.some(credential =>
          credential.clientId !== clientId &&
          credential.expiresAt > now &&
          credential.scopes.includes("credentials.manage")
        )
      ) {
        throw new Error("Cannot rotate the last active credentials.manage client; issue a backup administrator first");
      }

      const token = randomBytes(48).toString("base64url");
      const replacement: ClientCredential = Object.freeze({
        ...current,
        tokenDigest: sha256(token)
      });
      const next = Object.freeze(this.credentials.map(credential =>
        credential.clientId === clientId ? replacement : credential
      ));
      await this.commit(next);
      return Object.freeze({ clientId, token, expiresAt: replacement.expiresAt });
    });
  }

  revoke(clientId: string): Promise<RevokedCredential> {
    this.ensureWritable();
    return this.enqueue(async () => {
      this.ensureOpen();
      const existing = this.credentials.find(credential => credential.clientId === clientId);
      if (existing === undefined) throw new Error("Credential not found");

      const next = Object.freeze(this.credentials.filter(credential => credential.clientId !== clientId));
      const now = Math.floor(Date.now() / 1000);
      const activeManagers = next.filter(credential =>
        credential.expiresAt > now && credential.scopes.includes("credentials.manage")
      );
      if (activeManagers.length === 0) {
        throw new Error("Cannot revoke the last active credentials.manage client");
      }

      await this.commit(next);
      return Object.freeze({ clientId, generation: this.generation });
    });
  }

  close(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) return;
      this.closed = true;
      try {
        await this.lock.handle.close();
      } finally {
        await CredentialStore.releaseLock(this.lock);
      }
    });
  }

  async applyReplicatedSnapshot(
    credentialsInput: unknown,
    generation: number,
    authorityEpoch: number,
    leaseExpiresAt: number
  ): Promise<ReplicatedSnapshotResult> {
    return this.enqueue(async () => {
      this.ensureOpen();
      if (this.storeIdentity.role !== "replica") {
        throw new Error("Only replica nodes may apply credential snapshots");
      }
      if (!boundedInteger(generation, 0, Number.MAX_SAFE_INTEGER)) {
        throw new Error("Replicated credential generation is invalid");
      }
      if (!boundedInteger(authorityEpoch, 0, Number.MAX_SAFE_INTEGER) ||
          authorityEpoch !== (this.storeIdentity.authorityEpoch ?? 0)) {
        throw new Error("Stale or unexpected authority epoch in credential snapshot");
      }
      const now = Math.floor(Date.now() / 1000);
      if (
        !boundedInteger(leaseExpiresAt, now + 1, now + 300)
      ) {
        throw new Error("Replicated credential lease is invalid or too long");
      }
      const incoming = validateCredentialSet(
        Array.isArray(credentialsInput) ? credentialsInput : [],
        now
      );
      const incomingHash = CredentialStore.snapshotHash(incoming);
      const currentHash = CredentialStore.snapshotHash(this.credentials);

      if (generation < this.generation) {
        throw new Error("Stale credential replication generation");
      }
      if (generation === this.generation) {
        if (
          this.generation === 0 &&
          this.credentials.length === 0 &&
          this.replicationLeaseExpiresAt === 0
        ) {
          await CredentialStore.persistState(
            this.statePath,
            incoming,
            generation,
            leaseExpiresAt,
            this.storeIdentity
          );
          this.credentials = incoming;
          this.replicationLeaseExpiresAt = leaseExpiresAt;
          return "applied";
        }
        if (incomingHash !== currentHash) {
          throw new Error("Credential replication generation conflict");
        }
        await CredentialStore.persistState(
          this.statePath,
          this.credentials,
          this.generation,
          leaseExpiresAt,
          this.storeIdentity
        );
        this.replicationLeaseExpiresAt = leaseExpiresAt;
        return "unchanged";
      }

      await CredentialStore.persistState(
        this.statePath,
        incoming,
        generation,
        leaseExpiresAt,
        this.storeIdentity
      );
      this.credentials = incoming;
      this.generation = generation;
      this.replicationLeaseExpiresAt = leaseExpiresAt;
      return "applied";
    });
  }

  private ensureWritable(): void {
    if (this.storeIdentity.role === "replica") {
      throw new Error("Credential mutations are disabled on replica nodes");
    }
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("Credential store is closed");
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async commit(credentials: readonly ClientCredential[]): Promise<void> {
    const nextGeneration = this.generation + 1;
    if (!Number.isSafeInteger(nextGeneration)) {
      throw new Error("Credential registry generation is exhausted");
    }
    await CredentialStore.persistState(
      this.statePath,
      credentials,
      nextGeneration,
      this.replicationLeaseExpiresAt,
      this.storeIdentity
    );
    this.credentials = credentials;
    this.generation = nextGeneration;
  }

  private static snapshotHash(credentials: readonly ClientCredential[]): string {
    const canonical = [...credentials]
      .sort((left, right) => left.clientId.localeCompare(right.clientId))
      .map(credential => ({
        clientId: credential.clientId,
        tokenDigest: credential.tokenDigest,
        scopes: [...credential.scopes].sort(),
        expiresAt: credential.expiresAt,
        maxConcurrentRequests: credential.maxConcurrentRequests,
        maxRequestsPerMinute: credential.maxRequestsPerMinute
      }));
    return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
  }

  private static async persistState(
    statePath: string,
    credentials: readonly ClientCredential[],
    generation: number,
    replicationLeaseExpiresAt = 0,
    storeIdentity: DurableStoreIdentity = { role: "standalone" }
  ): Promise<void> {
    const temporaryPath = statePath + ".tmp-" + randomUUID();
    const contents = JSON.stringify({
      version: STATE_VERSION,
      generation,
      ...storeIdentity,
      replicationLeaseExpiresAt,
      credentials
    }) + "\n";
    let renamed = false;
    try {
      const handle = await open(temporaryPath, "wx", 0o600);
      try {
        await handle.writeFile(contents, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }

      await rename(temporaryPath, statePath);
      renamed = true;

      try {
        const directoryHandle = await open(dirname(statePath), "r");
        try {
          await directoryHandle.sync();
        } finally {
          await directoryHandle.close();
        }
      } catch {
        // The atomic rename is already visible. A directory fsync can be unsupported
        // on some filesystems; do not report failure after committing the new snapshot.
      }
    } catch (error) {
      if (!renamed) await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  private static async releaseLock(lock: LockHandle): Promise<void> {
    let current: string | undefined;
    try {
      current = await readFile(lock.path, "utf8");
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(current) as unknown;
    } catch {
      return;
    }
    if (
      isRecord(parsed) &&
      parsed.pid === process.pid &&
      parsed.nonce === lock.nonce
    ) {
      await unlink(lock.path).catch(() => undefined);
    }
  }
}
