import {
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as signDetached,
  verify as verifyDetached,
  type KeyObject
} from "node:crypto";

const CERTIFICATE_VERSION = 1;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;
const MAX_CERTIFICATE_LIFETIME_SECONDS = 60 * 60;

export interface CredentialFailoverCertificate {
  readonly version: 1;
  readonly clusterId: string;
  readonly previousAuthorityNodeId: string;
  readonly newAuthorityNodeId: string;
  readonly previousEpoch: number;
  readonly newEpoch: number;
  readonly promotedGeneration: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly transitionId: string;
  readonly signature: string;
}

export interface CredentialFailoverCertificateInput {
  readonly clusterId: string;
  readonly previousAuthorityNodeId: string;
  readonly newAuthorityNodeId: string;
  readonly previousEpoch: number;
  readonly newEpoch: number;
  readonly promotedGeneration: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly transitionId?: string;
}

export interface CredentialFailoverCurrentIdentity {
  readonly clusterId: string;
  readonly nodeId: string;
  readonly authorityNodeId: string;
  readonly authorityEpoch: number;
  readonly role: "authority" | "replica";
  readonly generation: number;
}

export interface CredentialFailoverTargetIdentity {
  readonly clusterId: string;
  readonly nodeId: string;
  readonly authorityNodeId: string;
  readonly authorityEpoch: number;
  readonly role: "authority" | "replica";
}

export class CredentialFailoverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialFailoverError";
  }
}

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max;
}

function requireIdentifier(value: unknown, name: string): string {
  if (typeof value !== "string" || !IDENTIFIER_PATTERN.test(value)) {
    throw new CredentialFailoverError("Invalid failover " + name);
  }
  return value;
}

function privateKeyFromPem(pem: string): KeyObject {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "ed25519") {
      throw new CredentialFailoverError("Failover signing key must be Ed25519");
    }
    return key;
  } catch (error) {
    if (error instanceof CredentialFailoverError) throw error;
    throw new CredentialFailoverError("Failover private key is invalid");
  }
}

function publicKeyFromPem(pem: string): KeyObject {
  if (
    Buffer.byteLength(pem, "utf8") > 16 * 1024 ||
    !pem.includes("-----BEGIN PUBLIC KEY-----") ||
    pem.includes("PRIVATE KEY")
  ) {
    throw new CredentialFailoverError("Failover verification key must be a public PEM, never private key material");
  }
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") {
      throw new CredentialFailoverError("Failover verification key must be Ed25519");
    }
    return key;
  } catch (error) {
    if (error instanceof CredentialFailoverError) throw error;
    throw new CredentialFailoverError("Failover public key is invalid");
  }
}

function payload(input: CredentialFailoverCertificateInput & {
  readonly version: 1;
  readonly transitionId: string;
}): string {
  return JSON.stringify({
    version: input.version,
    clusterId: input.clusterId,
    previousAuthorityNodeId: input.previousAuthorityNodeId,
    newAuthorityNodeId: input.newAuthorityNodeId,
    previousEpoch: input.previousEpoch,
    newEpoch: input.newEpoch,
    promotedGeneration: input.promotedGeneration,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    transitionId: input.transitionId
  });
}

export function createCredentialFailoverCertificate(
  input: Omit<CredentialFailoverCertificateInput, "issuedAt" | "expiresAt" | "transitionId"> & {
    readonly issuedAt?: number;
    readonly expiresAt?: number;
    readonly transitionId?: string;
  },
  privateKeyPem: string,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): CredentialFailoverCertificate {
  const clusterId = requireIdentifier(input.clusterId, "cluster ID");
  const previousAuthorityNodeId = requireIdentifier(input.previousAuthorityNodeId, "previous authority ID");
  const newAuthorityNodeId = requireIdentifier(input.newAuthorityNodeId, "new authority ID");
  if (previousAuthorityNodeId === newAuthorityNodeId) {
    throw new CredentialFailoverError("Failover must select a different authority node");
  }
  if (!boundedInteger(input.previousEpoch, 0, Number.MAX_SAFE_INTEGER) ||
      input.previousEpoch === Number.MAX_SAFE_INTEGER ||
      !boundedInteger(input.newEpoch, input.previousEpoch + 1, input.previousEpoch + 1)) {
    throw new CredentialFailoverError("Failover epoch must increase by exactly one");
  }
  if (!boundedInteger(input.promotedGeneration, 0, Number.MAX_SAFE_INTEGER - 1)) {
    throw new CredentialFailoverError("Invalid promoted credential generation");
  }
  const issuedAt = input.issuedAt ?? nowEpochSeconds;
  const expiresAt = input.expiresAt ?? nowEpochSeconds + MAX_CERTIFICATE_LIFETIME_SECONDS;
  const transitionId = input.transitionId ?? randomUUID();
  if (!boundedInteger(issuedAt, 1, 4_102_444_800) ||
      !boundedInteger(expiresAt, issuedAt + 1, issuedAt + MAX_CERTIFICATE_LIFETIME_SECONDS) ||
      !IDENTIFIER_PATTERN.test(transitionId)) {
    throw new CredentialFailoverError("Invalid failover certificate lifetime or transition ID");
  }
  const unsigned = {
    version: CERTIFICATE_VERSION as 1,
    clusterId,
    previousAuthorityNodeId,
    newAuthorityNodeId,
    previousEpoch: input.previousEpoch,
    newEpoch: input.newEpoch,
    promotedGeneration: input.promotedGeneration,
    issuedAt,
    expiresAt,
    transitionId
  };
  const signature = signDetached(
    null,
    Buffer.from(payload(unsigned), "utf8"),
    privateKeyFromPem(privateKeyPem)
  ).toString("base64url");
  return Object.freeze({ ...unsigned, signature });
}

export function verifyCredentialFailoverCertificate(
  input: unknown,
  publicKeyPem: string,
  current: CredentialFailoverCurrentIdentity,
  target: CredentialFailoverTargetIdentity,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): CredentialFailoverCertificate {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new CredentialFailoverError("Failover certificate must be an object");
  }
  const record = input as Record<string, unknown>;
  const expectedKeys = [
    "version",
    "clusterId",
    "previousAuthorityNodeId",
    "newAuthorityNodeId",
    "previousEpoch",
    "newEpoch",
    "promotedGeneration",
    "issuedAt",
    "expiresAt",
    "transitionId",
    "signature"
  ];
  if (Object.keys(record).length !== expectedKeys.length ||
      Object.keys(record).some(key => !expectedKeys.includes(key)) ||
      record.version !== CERTIFICATE_VERSION) {
    throw new CredentialFailoverError("Failover certificate schema is invalid");
  }

  const certificate = {
    version: CERTIFICATE_VERSION as 1,
    clusterId: requireIdentifier(record.clusterId, "cluster ID"),
    previousAuthorityNodeId: requireIdentifier(record.previousAuthorityNodeId, "previous authority ID"),
    newAuthorityNodeId: requireIdentifier(record.newAuthorityNodeId, "new authority ID"),
    previousEpoch: record.previousEpoch,
    newEpoch: record.newEpoch,
    promotedGeneration: record.promotedGeneration,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
    transitionId: requireIdentifier(record.transitionId, "transition ID"),
    signature: record.signature
  };
  if (!boundedInteger(certificate.previousEpoch, 0, Number.MAX_SAFE_INTEGER - 1) ||
      certificate.newEpoch !== certificate.previousEpoch + 1 ||
      !boundedInteger(certificate.promotedGeneration, 0, Number.MAX_SAFE_INTEGER - 1) ||
      !boundedInteger(certificate.issuedAt, 1, 4_102_444_800) ||
      !boundedInteger(certificate.expiresAt, certificate.issuedAt + 1, certificate.issuedAt + MAX_CERTIFICATE_LIFETIME_SECONDS) ||
      typeof certificate.signature !== "string" ||
      !/^[A-Za-z0-9_-]{80,100}$/.test(certificate.signature)) {
    throw new CredentialFailoverError("Failover certificate fields are invalid");
  }
  if (certificate.issuedAt > nowEpochSeconds + 30 ||
      certificate.expiresAt <= nowEpochSeconds) {
    throw new CredentialFailoverError("Failover certificate is not currently valid");
  }
  if (certificate.clusterId !== current.clusterId ||
      certificate.clusterId !== target.clusterId ||
      certificate.previousAuthorityNodeId !== current.authorityNodeId ||
      certificate.previousEpoch !== current.authorityEpoch ||
      current.nodeId !== target.nodeId ||
      (current.role === "authority" && current.nodeId !== certificate.previousAuthorityNodeId) ||
      certificate.newAuthorityNodeId !== target.authorityNodeId ||
      certificate.newEpoch !== target.authorityEpoch ||
      (target.nodeId === certificate.newAuthorityNodeId && target.role !== "authority") ||
      (target.nodeId !== certificate.newAuthorityNodeId && target.role !== "replica")) {
    throw new CredentialFailoverError("Failover certificate does not match the stored and requested node identities");
  }
  if (current.nodeId === certificate.newAuthorityNodeId &&
      current.generation !== certificate.promotedGeneration) {
    throw new CredentialFailoverError("Candidate generation does not match the signed promotion generation");
  }

  const valid = verifyDetached(
    null,
    Buffer.from(payload({
      ...certificate,
      transitionId: certificate.transitionId
    }), "utf8"),
    publicKeyFromPem(publicKeyPem),
    Buffer.from(certificate.signature, "base64url")
  );
  if (!valid) throw new CredentialFailoverError("Failover certificate signature is invalid");
  return Object.freeze(certificate as CredentialFailoverCertificate);
}
