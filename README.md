# OMEGA MCP Server

Capability server for the OMEGA ecosystem. It is designed as a bounded adapter plane, not as a replacement for NewGPT's MCP client/runtime.

## Current implementation

- Official MCP TypeScript server SDK v2 over stdio.
- Explicit tool registry; no arbitrary shell, filesystem, network, or device-control tool.
- Bounded scheduler with deadlines, cancellation, queue limits, and per-key serialization.
- Revision/scope-aware in-memory cache for read-only results.
- Redacted structured telemetry (never records arguments or tool output).
- Runtime health and scheduler statistics tools.
- Deterministic unit tests for limits, scheduler, cache, redaction, and tool policy.

## Requirements

- Node.js 22+
- npm 10+

## Run

```bash
npm install
npm run typecheck
npm test
npm run build
npm start
```

The stdio process writes protocol messages to stdout. Diagnostics go to stderr.

## Safety boundary

This initial release exposes only health and runtime introspection tools. Ecosystem adapters (Server CAS, OCAF, Knowledge & Projects, Omega-X, NewGPT, OmniCore) must be added behind typed ports and must preserve their source contracts. No adapter may invent endpoints or broaden permissions.

- Server CAS: immutable-key `read` and `put-if-absent` only, through the existing pinned HTTPS gateway.
- OCAF: TLS 1.3, ALPN `ocaf-rpc/1`, mTLS and signed requests; no blind retry after dispatch.
- Omega-X workloads: bounded IDs/scopes/payloads, scope+epoch idempotency, and no retry of terminal failures or uncertain side effects.
- Android USB/ADB control is not implemented here. It requires a native Android USB Host component and explicit device authorization.

## Status

This is the first executable foundation, not a production deployment. HTTP/edge/VPS transport, authentication, adapter implementations, persistence, load tests, and device bridge remain gated work.
