import { createHash } from "node:crypto";
import {
  LIMITS, validateBudgetMs, validateOutputBytes, validatePayloadBytes,
  validateRetryCount, validateToken
} from "./limits.js";

export type WorkloadMode = "STATELESS" | "STATEFUL_SCOPED";
export type FailureClass =
  | "TRANSIENT_BEFORE_DISPATCH"
  | "TERMINAL"
  | "CANCELLED"
  | "PERMISSION_DENIED"
  | "UNCERTAIN_AFTER_DISPATCH";

export interface WorkloadRequest {
  readonly workloadId: string;
  readonly scope: string;
  readonly epoch: string;
  readonly mode: WorkloadMode;
  readonly payload: string;
  readonly budgetMs: number;
  readonly maxRetries: number;
}

export interface WorkloadIdentity {
  readonly workloadId: string;
  readonly scope: string;
  readonly epoch: string;
  readonly idempotencyKey: string;
}

export function validateWorkload(request: WorkloadRequest): WorkloadRequest {
  validateToken(request.workloadId, "workloadId", LIMITS.idMax);
  validateToken(request.scope, "scope", LIMITS.scopeMax);
  validateToken(request.epoch, "epoch", LIMITS.scopeMax);
  if (request.mode !== "STATELESS" && request.mode !== "STATEFUL_SCOPED") {
    throw new Error("Unsupported workload mode");
  }
  validatePayloadBytes(request.payload);
  validateBudgetMs(request.budgetMs);
  validateRetryCount(request.maxRetries);
  if (request.mode === "STATEFUL_SCOPED" && (!request.scope || !request.epoch)) {
    throw new Error("Stateful workloads require scope and epoch");
  }
  return Object.freeze({ ...request });
}

export function workloadIdentity(request: WorkloadRequest): WorkloadIdentity {
  validateWorkload(request);
  const material = JSON.stringify([
    request.workloadId, request.scope, request.epoch, request.mode
  ]);
  return Object.freeze({
    workloadId: request.workloadId,
    scope: request.scope,
    epoch: request.epoch,
    idempotencyKey: createHash("sha256").update(material).digest("hex")
  });
}

export function mayRetry(
  failure: FailureClass,
  attempt: number,
  maxRetries: number,
  operationIsIdempotent: boolean
): boolean {
  validateRetryCount(maxRetries);
  if (!Number.isInteger(attempt) || attempt < 1) return false;
  return failure === "TRANSIENT_BEFORE_DISPATCH" &&
    operationIsIdempotent &&
    attempt < maxRetries;
}

export function validateWorkloadOutput(output: string): string {
  validateOutputBytes(output);
  return output;
}
