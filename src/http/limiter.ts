import type { ClientCredential } from "./clients.js";

interface ClientLimiterState {
  readonly maxConcurrent: number;
  readonly refillPerMs: number;
  readonly capacity: number;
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
    for (const client of credentials) {
      this.clients.set(client.clientId, {
        maxConcurrent: client.maxConcurrentRequests,
        refillPerMs: client.maxRequestsPerMinute / 60_000,
        capacity: client.maxRequestsPerMinute,
        inFlight: 0,
        tokens: client.maxRequestsPerMinute,
        updatedAt: nowMs
      });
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
