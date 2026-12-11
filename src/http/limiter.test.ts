import { describe, expect, it } from "vitest";
import { ClientRequestLimiter } from "./limiter.js";
import type { ClientCredential } from "./clients.js";

function client(
  clientId: string,
  maxConcurrentRequests: number,
  maxRequestsPerMinute: number
): ClientCredential {
  return {
    clientId,
    tokenDigest: "a".repeat(64),
    scopes: ["runtime.read"],
    expiresAt: 4_102_444_000,
    maxConcurrentRequests,
    maxRequestsPerMinute
  };
}

describe("per-client request limiter", () => {
  it("enforces concurrency per client and releases leases exactly once", () => {
    const limiter = new ClientRequestLimiter([
      client("client-a", 1, 60),
      client("client-b", 1, 60)
    ], 10_000);

    const first = limiter.acquire("client-a", 10_000);
    expect(first.ok).toBe(true);
    expect(limiter.acquire("client-a", 10_001)).toMatchObject({
      ok: false,
      reason: "concurrency"
    });

    const otherClient = limiter.acquire("client-b", 10_001);
    expect(otherClient.ok).toBe(true);

    if (first.ok) {
      first.release();
      first.release();
    }
    expect(limiter.acquire("client-a", 10_002).ok).toBe(true);
  });

  it("refills token-bucket rate allowance and returns a retry delay", () => {
    const limiter = new ClientRequestLimiter([client("client-a", 3, 1)], 20_000);
    const first = limiter.acquire("client-a", 20_000);
    expect(first.ok).toBe(true);
    expect(limiter.acquire("client-a", 20_000)).toMatchObject({
      ok: false,
      reason: "rate",
      retryAfterSeconds: 60
    });

    const refilled = limiter.acquire("client-a", 80_000);
    expect(refilled.ok).toBe(true);
  });

  it("does not allocate state for unknown clients", () => {
    const limiter = new ClientRequestLimiter([client("client-a", 1, 10)], 0);
    expect(limiter.acquire("unknown", 0).ok).toBe(false);
    expect(limiter.snapshot("unknown")).toBeUndefined();
  });

  it("preserves in-flight leases when a client is revoked and reissued", () => {
    const limiter = new ClientRequestLimiter([client("client-a", 1, 60)], 0);
    const active = limiter.acquire("client-a", 0);
    expect(active.ok).toBe(true);

    limiter.sync([], 1);
    expect(limiter.acquire("client-a", 1).ok).toBe(false);
    expect(limiter.snapshot("client-a")).toBeUndefined();

    limiter.sync([client("client-a", 1, 60)], 2);
    expect(limiter.acquire("client-a", 2)).toMatchObject({
      ok: false,
      reason: "concurrency"
    });

    if (active.ok) active.release();
    expect(limiter.acquire("client-a", 3).ok).toBe(true);
  });

  it("updates quotas without resetting a client's current rate allowance", () => {
    const limiter = new ClientRequestLimiter([client("client-a", 2, 1)], 0);
    expect(limiter.acquire("client-a", 0).ok).toBe(true);
    limiter.sync([client("client-a", 2, 2)], 1);
    expect(limiter.acquire("client-a", 1)).toMatchObject({
      ok: false,
      reason: "rate"
    });
  });

  it("does not spend a rate token when concurrency is already full", () => {
    const limiter = new ClientRequestLimiter([client("client-a", 1, 1)], 0);
    const lease = limiter.acquire("client-a", 0);
    expect(lease.ok).toBe(true);
    expect(limiter.acquire("client-a", 1)).toMatchObject({
      ok: false,
      reason: "concurrency"
    });
    if (lease.ok) lease.release();
    expect(limiter.acquire("client-a", 1).ok).toBe(true);
  });
});
