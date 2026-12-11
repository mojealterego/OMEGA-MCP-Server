# OMEGA MCP Server

Capability server for the OMEGA ecosystem. It is designed as a bounded adapter plane, not as a replacement for NewGPT's MCP client/runtime.

## Current implementation

- Official MCP TypeScript server SDK v2 over stdio and Streamable HTTP (separate entrypoints).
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

## Streamable HTTP (local / edge / VPS)

HTTP runs as a separate process and does not expose the stdio transport on a network socket:

```bash
export OMEGA_HTTP_BEARER_TOKEN="$(openssl rand -base64 48 | tr -d '\\n')"
npm run start:http
```

The default bind is `127.0.0.1:8787`; the MCP endpoint is `/mcp`. Every request requires the configured bearer token. The token must contain 32–4096 bearer-safe characters. Requests with an `Origin` header are accepted only when its serialized origin exactly matches `OMEGA_HTTP_ALLOWED_ORIGINS`. Requests without `Origin` are supported for native/non-browser MCP clients. Cross-origin browser CORS is intentionally not enabled in this phase.

Relevant configuration:

| Variable | Default | Purpose |
| --- | --- | --- |
| `OMEGA_HTTP_HOST` | `127.0.0.1` | Bind address; loopback by default |
| `OMEGA_HTTP_PORT` | `8787` | TCP port |
| `OMEGA_HTTP_BEARER_TOKEN` | required | Secret bearer token (never logged) |
| `OMEGA_HTTP_ALLOWED_HOSTS` | bind hostname | Comma-separated Host hostname allowlist, without ports |
| `OMEGA_HTTP_ALLOWED_ORIGINS` | empty | Exact comma-separated serialized origins |
| `OMEGA_HTTP_MAX_BODY_BYTES` | `1048576` | Request body limit (1 KiB–4 MiB) |
| `OMEGA_HTTP_TLS_TERMINATED` | unset | Required operator attestation for non-loopback bind |

A non-loopback bind fails startup unless explicit Host and Origin allowlists and `OMEGA_HTTP_TLS_TERMINATED=true` are configured. This variable is an operator assertion, not an in-process TLS implementation. For edge/VPS deployment, terminate TLS at a trusted reverse proxy, firewall the application port so only that proxy can reach it, and do not trust or consume client-supplied forwarded headers. The application itself speaks plain HTTP and must not be published directly to the public Internet.

The Node adapter and MCP handler both enforce the configured streamed request-body limit; an oversized declared `Content-Length` is rejected before the adapter. Host and Origin checks and bearer authentication run before MCP handling. The Node server also bounds header count and request/header timeouts. Rejections and errors are recorded without request bodies, tokens, or tool arguments.

## Safety boundary

This initial release exposes only health and runtime introspection tools. Ecosystem adapters (Server CAS, OCAF, Knowledge & Projects, Omega-X, NewGPT, OmniCore) must be added behind typed ports and must preserve their source contracts. No adapter may invent endpoints or broaden permissions.

- Server CAS: immutable-key `read` and `put-if-absent` only, through the existing pinned HTTPS gateway.
- OCAF: TLS 1.3, ALPN `ocaf-rpc/1`, mTLS and signed requests; no blind retry after dispatch.
- Omega-X workloads: bounded IDs/scopes/payloads, scope+epoch idempotency, and no retry of terminal failures or uncertain side effects.
- Android USB/ADB control is not implemented here. It requires a native Android USB Host component and explicit device authorization.

## Status

This is the first executable foundation, not a production deployment. Production deployment, adapter implementations, durable shared state, load testing, and the Android device bridge remain gated work. The HTTP transport is implemented but has not yet been deployed or stress-tested.
