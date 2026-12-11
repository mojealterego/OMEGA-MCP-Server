import { describe, expect, it } from "vitest";
import { mayRetry, validateWorkload, validateWorkloadOutput, workloadIdentity } from "./workload.js";
import type { WorkloadRequest } from "./workload.js";

const valid: WorkloadRequest = {
  workloadId: "repo-index",
  scope: "project-main",
  epoch: "commit-abc123",
  mode: "STATEFUL_SCOPED",
  payload: "{\"revision\":\"abc123\"}",
  budgetMs: 30000,
  maxRetries: 3
};

describe("workload contract", () => {
  it("validates and freezes bounded workload requests", () => {
    const value = validateWorkload(valid);
    expect(value).toEqual(valid);
    expect(Object.isFrozen(value)).toBe(true);
  });

  it("derives stable idempotency identity for scope and epoch", () => {
    const first = workloadIdentity(valid);
    expect(workloadIdentity(valid).idempotencyKey).toBe(first.idempotencyKey);
    expect(workloadIdentity({ ...valid, epoch: "commit-def456" }).idempotencyKey)
      .not.toBe(first.idempotencyKey);
    expect(workloadIdentity({ ...valid, scope: "project-other" }).idempotencyKey)
      .not.toBe(first.idempotencyKey);
  });

  it("rejects malformed identifiers and oversized output", () => {
    expect(() => validateWorkload({ ...valid, workloadId: "../escape" })).toThrow();
    expect(() => validateWorkloadOutput("x".repeat(1024 * 1024 + 1))).toThrow();
  });

  it("retries only idempotent transient failures known to be before dispatch", () => {
    expect(mayRetry("TRANSIENT_BEFORE_DISPATCH", 1, 3, true)).toBe(true);
    expect(mayRetry("TRANSIENT_BEFORE_DISPATCH", 3, 3, true)).toBe(false);
    expect(mayRetry("TRANSIENT_BEFORE_DISPATCH", 1, 3, false)).toBe(false);
    expect(mayRetry("UNCERTAIN_AFTER_DISPATCH", 1, 3, true)).toBe(false);
    expect(mayRetry("TERMINAL", 1, 3, true)).toBe(false);
    expect(mayRetry("CANCELLED", 1, 3, true)).toBe(false);
    expect(mayRetry("PERMISSION_DENIED", 1, 3, true)).toBe(false);
  });
});
