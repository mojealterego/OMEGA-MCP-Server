import type { ClientCredential } from "./clients.js";

interface ClientLimiterState {
  maxConcurrent: number;
  refillPerMs: number;
  capacity: number;
  inFlight: number;
  tokens: number;
  updatedAt: number;
}

export type ClientLimitDenial = "concurrency" | "rate";

export type ClientLeaseResult =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly reason: ClientLimitDenial; readonly retryAfterSeconds: number };

export class ClientRequestLimiter {
  private readonly clients = new Map<string, ClientLimiterState>();

  constructor(credentials: readonly ClientCredential[], nowMs = Date.now()) {
    this.sync(credentials, nowMs);
  }

  sync(credentials: readonly ClientCredential[], nowMs = Date.now()): void {
    const incomingIds = new Set<string>();

    for (const client of credentials) {
      incomingIds.add(client.clientId);
      const existing = this.clients.get(client.clientId);
      const nextRefillPerMs = client.maxRequestsPerMinute / 60_000;

      if (existing === undefined) {
        this.clients.set(client.clientId, {
          maxConcurrent: client.maxConcurrentRequests,
          refillPerMs: nextRefillPerMs,
          capacity: client.maxRequestsPerMinute,
          inFlight: 0,
          tokens: client.maxRequestsPerMinute,
          updatedAt: nowMs
        });
        continue;
      }

      if (
        existing.maxConcurrent !== client.maxConcurrentRequests ||
        existing.capacity !== client.maxRequestsPerMinute
      ) {
        const elapsedMs = Math.max(0, nowMs - existing.updatedAt);
        existing.tokens = Math.min(
          existing.capacity,
          existing.tokens + elapsedMs * existing.refillPerMs
        );
        existing.capacity = client.maxRequestsPerMinute;
        existing.refillPerMs = nextRefillPerMs;
        existing.maxConcurrent = client.maxConcurrentRequests;
        existing.tokens = Math.min(existing.tokens, existing.capacity);
        existing.updatedAt = Math.max(existing.updatedAt, nowMs);
      }
    }

    for (const clientId of this.clients.keys()) {
      if (!incomingIds.has(clientId)) this.clients.delete(clientId);
    }
  }

  acquire(clientId: string, nowMs = Date.now()): ClientLeaseResult {
    const state = this.clients.get(clientId);
    if (state === undefined) {
      return { ok: false, reason: "concurrency", retryAfterSeconds: 1 };
    }

    if (state.inFlight >= state.maxConcurrent) {
      return { ok: false, reason: "concurrency", retryAfterSeconds: 1 };
    }

    const elapsedMs = Math.max(0, nowMs - state.updatedAt);
    state.tokens = Math.min(state.capacity, state.tokens + elapsedMs * state.refillPerMs);
    state.updatedAt = Math.max(state.updatedAt, nowMs);

    if (state.tokens < 1) {
      const missingTokens = 1 - state.tokens;
      const waitMs = Math.ceil(missingTokens / state.refillPerMs);
      return {
        ok: false,
        reason: "rate",
        retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000))
      };
    }

    state.tokens -= 1;
    state.inFlight += 1;

    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        state.inFlight = Math.max(0, state.inFlight - 1);
      }
    };
  }

  snapshot(clientId: string): { readonly inFlight: number; readonly availableRateTokens: number } | undefined {
    const state = this.clients.get(clientId);
    if (state === undefined) return undefined;
    return {
      inFlight: state.inFlight,
      availableRateTokens: Math.max(0, Math.floor(state.tokens))
    };
  }
}
