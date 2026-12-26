# OMEGA MCP Server

Capability server for the OMEGA ecosystem. It is designed as a bounded adapter plane, not as a replacement for NewGPT's MCP client/runtime.

## Current implementation

- Official MCP TypeScript server SDK v2 over stdio and Streamable HTTP (separate entrypoints); package minimums are pinned to server/client 2.5.0 and Node adapter 2.1.2 so request-time scope challenges are available.
- Explicit tool registry; no arbitrary shell, filesystem, network, or device-control tool.
- Bounded scheduler with deadlines, cancellation, queue limits, and per-key serialization.
- Revision/scope-aware in-memory cache for read-only results.
- Redacted structured telemetry (never records arguments or tool output).
- Runtime health, scheduler and bounded HTTP latency statistics (p50/p95/p99) tools.
- Deterministic unit tests for limits, scheduler, cache, redaction, and tool policy.
- Controlled single-writer failover with offline Ed25519 certificates, durable authority epochs, old-authority step-down and fail-closed follower adoption.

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
export OMEGA_HTTP_CLIENTS_JSON="$(node -e '
const crypto = require("node:crypto");
process.stdout.write(JSON.stringify([{
  clientId: "newgpt-edge",
  token: crypto.randomBytes(48).toString("base64url"),
  scopes: ["system.health", "runtime.read", "runtime.probe", "credentials.manage"],
  expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  maxConcurrentRequests: 4,
  maxRequestsPerMinute: 120
}]));
')"
npm run start:http
```

The default bind is `127.0.0.1:8787`; the MCP endpoint is `/mcp`. A replica with no initial snapshot, an expired snapshot, or an empty credential set starts in a fenced state and returns HTTP 503 for new MCP requests until a valid authority snapshot arrives. First boot requires `OMEGA_HTTP_CLIENTS_JSON` to contain at least one active bootstrap client with the `credentials.manage` scope. The JSON registry is imported once into the durable credential store. Subsequent starts load the durable state file, not the environment copy. The registry contains 1–64 unique clients, each with a unique 32–4096 character token, a client ID, explicit capability scopes, mandatory Unix expiry, and bounded concurrency/rate quotas. Supported capability scopes include system.health, runtime.read, runtime.probe, credentials.manage, research.read, research.write, research.repo.read, and research.repo.write. The server automatically adds the baseline `mcp.invoke` scope to every credential; bootstrap and newly issued scope lists contain only capability scopes. Existing durable v1 credential files are migrated atomically on first startup after this upgrade, with the credential generation incremented. Each MCP tool requires the baseline together with its own capability scope. Tokens are compared by SHA-256 digest using a constant-time comparison; raw tokens are not retained in the credential store or written to logs. These are locally managed static bearer credentials, not OAuth-issued access tokens or an OAuth authorization server. Expiration is checked on every request. Requests with an `Origin` header are accepted only when its serialized origin exactly matches `OMEGA_HTTP_ALLOWED_ORIGINS`. Requests without `Origin` are supported for native/non-browser MCP clients. Cross-origin browser CORS is intentionally not enabled in this phase.

Relevant configuration:

| Variable | Default | Purpose |
| --- | --- | --- |
| `OMEGA_HTTP_HOST` | `127.0.0.1` | Bind address; loopback by default |
| `OMEGA_HTTP_PORT` | `8787` | TCP port |
| `OMEGA_HTTP_CLIENTS_JSON` | first boot | Bootstrap JSON registry; required only when the durable state file does not exist |
| `OMEGA_HTTP_CREDENTIAL_STORE_PATH` | `.omega-state/http-clients.json` | Durable digest-only credential state; directory mode 0700, file mode 0600 |
| `OMEGA_HTTP_ALLOWED_HOSTS` | bind hostname | Comma-separated Host hostname allowlist, without ports |
| `OMEGA_HTTP_ALLOWED_ORIGINS` | empty | Exact comma-separated serialized origins |
| `OMEGA_HTTP_MAX_BODY_BYTES` | `1048576` | Request body limit (1 KiB–4 MiB) |
| `OMEGA_HTTP_TLS_TERMINATED` | unset | Required operator attestation for non-loopback bind |
| `OMEGA_CREDENTIAL_NODE_ROLE` | `standalone` | `standalone`, `authority` or read-only `replica` |
| `OMEGA_CREDENTIAL_CLUSTER_ID` | unset | Stable cluster identifier for authority/replica roles |
| `OMEGA_CREDENTIAL_NODE_ID` | unset | Stable unique node identifier |
| `OMEGA_CREDENTIAL_AUTHORITY_NODE_ID` | node ID on authority | Pinned authority identity on replicas |
| `OMEGA_CREDENTIAL_REPLICATION_SECRET` | unset | Replica-side pairwise HMAC secret; 32–4096 characters |
| `OMEGA_CREDENTIAL_REPLICA_PEERS_JSON` | empty | Authority-only HTTPS replica list with unique per-replica secrets |
| `OMEGA_CREDENTIAL_REPLICATION_LEASE_SECONDS` | `45` | Snapshot lease (15–300 seconds) |
| `OMEGA_CREDENTIAL_AUTHORITY_EPOCH` | `0` | Monotonic authority epoch persisted with the node identity |
| `OMEGA_CREDENTIAL_FAILOVER_CERT_JSON` | unset | One-time signed Ed25519 transition certificate used only when adopting a new authority identity |
| `OMEGA_CREDENTIAL_FAILOVER_PUBLIC_KEY` | unset | Ed25519 public key used to verify the offline failover certificate; never a private key |


A non-loopback bind fails startup unless explicit Host and Origin allowlists and `OMEGA_HTTP_TLS_TERMINATED=true` are configured. This variable is an operator assertion, not an in-process TLS implementation. For edge/VPS deployment, terminate TLS at a trusted reverse proxy, firewall the application port so only that proxy can reach it, and do not trust or consume client-supplied forwarded headers. The application itself speaks plain HTTP and must not be published directly to the public Internet.

The Node adapter and MCP handler both enforce the configured streamed request-body limit; an oversized declared `Content-Length` is rejected before the adapter. Host, Origin and current client authentication run before MCP handling. The verified identity is forwarded as MCP `authInfo`; tool-level scope challenges require the exact pair `mcp.invoke` plus `system.health` for `omega_health`, `mcp.invoke` plus `runtime.read` for `omega_runtime_stats`, `mcp.invoke` plus `runtime.probe` for `omega_scheduler_probe`, and `mcp.invoke` plus `credentials.manage` for credential administration tools. The stdio entrypoint remains a locally trusted process and does not use HTTP scopes. Credential administration tools are `omega_credentials_list`, `omega_credentials_issue`, `omega_credentials_rotate`, and `omega_credentials_revoke`. The list response includes the durable node role and authority epoch as well as the credential generation. On an authority with configured replicas, `omega_credentials_sync` additionally starts a manual signed-snapshot synchronization; `omega_credentials_replication_status` exposes the configured authority ID/epoch and redacted per-replica delivery health. Plaintext credentials are generated with 48 cryptographically random bytes and returned only from issue/rotate once. Only SHA-256 digests are persisted. Rotation atomically replaces the digest so the old token is rejected on the next request; revocation removes the identity from the live snapshot and is effective for new HTTP requests without restart. Requests admitted before the durable revocation commit are allowed to settle; revocation does not forcibly interrupt an already dispatched operation. The store refuses to rotate or revoke the last active `credentials.manage` identity. Issue a backup administrator first so a lost one-time token response cannot lock out the entire control plane. The store uses an atomic file replacement, file and directory fsync where supported, restrictive file permissions, and a process lock. Only one process may own a given credential file. A process crash can leave a stale `.lock` file; after verifying that no server process owns the store, an operator must remove that lock file before restart. Each client also receives an in-memory token-bucket rate limit and maximum in-flight request count; rejected requests return `429` with `Retry-After`. Limits remain process-local and are not shared across multiple VPS replicas. The Node server also bounds header count and request/header timeouts. Runtime HTTP metrics expose total requests, in-flight work, outcome counters, and p50/p95/p99/mean/max latency from a fixed 2048-sample rolling window; outcome counters are cumulative for the process. The sample buffer is fixed at 2048 latency values per process and stores only duration numbers—never request paths, client IDs, tokens, payloads, or tool arguments. Metrics are process-local and are not aggregated across local/edge/VPS replicas. Measurements complete only when both the response and dispatched handler work have settled, so a client disconnect does not falsely free an in-flight metric.

## Distributed credential control plane (Local / Edge / VPS)

Credential replication is an explicit single-writer topology. One node is configured as `authority`; all other nodes are `replica` and cannot issue, rotate or revoke credentials locally. A replica accepts signed snapshots only from its pinned authority identity and only for its own node ID.

Authority example (use a different random secret for every replica and inject secrets from a secret manager, not source control):

```bash
export OMEGA_CREDENTIAL_NODE_ROLE=authority
export OMEGA_CREDENTIAL_CLUSTER_ID=omega-production
export OMEGA_CREDENTIAL_NODE_ID=vps-authority
export OMEGA_CREDENTIAL_REPLICA_PEERS_JSON='[
  {
    "nodeId": "edge-01",
    "url": "https://edge-01.example/internal/credentials/replicate",
    "secret": "<unique-secret-for-edge-01>"
  },
  {
    "nodeId": "local-01",
    "url": "https://local-01.example/internal/credentials/replicate",
    "secret": "<different-secret-for-local-01>"
  }
]'
```

Replica example (the secret must exactly match the authority's entry for this node and must not be reused for another replica):

```bash
export OMEGA_CREDENTIAL_NODE_ROLE=replica
export OMEGA_CREDENTIAL_CLUSTER_ID=omega-production
export OMEGA_CREDENTIAL_NODE_ID=edge-01
export OMEGA_CREDENTIAL_AUTHORITY_NODE_ID=vps-authority
export OMEGA_CREDENTIAL_REPLICATION_SECRET='<unique-secret-for-edge-01>'
```

The authority publishes after successful credential mutations and refreshes the full snapshot every one-third of the configured lease. The `omega_credentials_sync` MCP tool also triggers a manual sync. The `omega_credentials_replication_status` MCP tool returns a redacted operational snapshot: configured authority ID and epoch, per-peer last attempt/success timestamps (Unix milliseconds), last attempted and acknowledged generation, duration, current delivery state and consecutive failure count. It deliberately omits peer URLs, HMAC secrets, token material and raw transport exceptions. The status view is process-local and resets after restart; `synced` means that the replica returned a valid signed acknowledgement for the recorded generation, not merely that an HTTP request completed. Use this status before a controlled failover: a replica that has not acknowledged the latest authority generation must be treated as potentially stale. A green status is only a replication-delivery observation; it is not proof that the old authority has been externally fenced or that a replacement is safe to activate. A full snapshot contains token digests and bounded scopes/quotas only; it never contains plaintext bearer tokens. Each envelope and acknowledgement is HMAC-SHA-256 signed using a pairwise authority↔replica secret. The same secret is not shared across replicas. The replica endpoint is `POST /internal/credentials/replicate`, is separate from MCP bearer authentication, rejects browser `Origin`, checks the Host allowlist, and enforces a 256 KiB body limit plus an eight-request in-flight cap.

Snapshots carry a monotonic credential generation. Lower generations are rejected; an equal generation is accepted only when its canonical credential state matches, in which case only the lease is refreshed; a changed state at the same generation is a conflict. Higher generations replace the complete local credential set atomically. The replica persists both the snapshot and lease expiry. When the lease expires, new MCP HTTP requests fail closed with `503` until a fresh valid snapshot arrives. During a network partition, a disconnected replica can continue accepting credentials from its last valid snapshot only until that snapshot's lease expires; with the default 45-second lease, this bounds stale revocation acceptance to the remaining lease (at most 45 seconds from the last successful refresh). Revocation is therefore immediate on connected replicas, but bounded by the lease on disconnected replicas. Previously admitted handlers are not forcibly cancelled.

The durable credential file is bound to the node role and (for authority/replica) the cluster ID, node ID, authority ID and authority epoch. Reopening it under a different role or identity fails closed. Keep authority and replica clocks synchronized with NTP; envelopes more than 30 seconds in the future are rejected and acknowledgement timestamps have a bounded skew window. An existing standalone store may be promoted once to authority at epoch 0, which binds the identity and increments its generation. A replica may change authority identity only through a valid, signed failover certificate.

Protocol v2 includes the authority epoch in both signed snapshots and signed acknowledgements. A replica accepts a snapshot only from its configured authority ID and exact epoch. A snapshot from the previous authority epoch is rejected even when its HMAC is otherwise valid. The epoch is durably stored with the credentials, so changing only environment variables cannot promote a replica. A new node cannot bootstrap directly into a non-zero epoch without its previous durable replica state.

The authority's durable credential file is the source of truth. Since every delivery is a complete snapshot, the publisher can reconstruct the latest state after restart and retries failed peers at the next refresh interval; intermediate mutation events are not needed. A peer that has been offline receives the newest state on reconnect. Replica nodes have independent local state files; there is no shared filesystem requirement.

### Controlled authority failover runbook

This is an operator-coordinated, restart-based transition. It is not leader election and is not a distributed consensus protocol. The new authority must not be started until the old authority has been externally fenced. Fencing means the old process/VM is stopped or isolated from its storage, clients, load balancer and replication network by the deployment/operator control plane. Merely changing the old node's environment or seeing a failed health check is not fencing.

1. **Preflight before fencing.** Call `omega_credentials_replication_status` on the current authority and record the last acknowledged generation for every replica. On the intended candidate, call `omega_credentials_list` and record its local generation. Do not choose a candidate whose generation is lower than the last generation it acknowledged or the latest committed authority generation. A candidate with an unknown or stale state is not promotable.
2. **Fence the old authority.** Stop or externally isolate the old authority and prevent it from serving MCP, writing the credential store, or sending replication traffic. Verify that the deployment control plane has applied the fence. Also remove old-epoch replicas from public traffic until they have adopted the new epoch or their previous leases have expired.
3. **Create an offline signing key once.** On a separate, controlled machine, create an Ed25519 key pair. Keep the private key only in the offline signing environment; distribute only the public key to servers:
   ```bash
   umask 077
   openssl genpkey -algorithm Ed25519 -out omega-failover-private.pem
   openssl pkey -in omega-failover-private.pem -pubout -out omega-failover-public.pem
   chmod 600 omega-failover-private.pem
   ```
4. **Issue the one-time certificate offline.** Set `OMEGA_CREDENTIAL_FAILOVER_PRIVATE_KEY_PATH` to the protected private-key file and run:
   ```bash
   npm run failover:sign -- --cluster omega-production --previous-authority vps-authority --new-authority edge-01 --previous-epoch 0 --new-epoch 1 --generation 42
   ```
   Replace the IDs, epochs and generation with the actual preflight values. The generation must exactly match the candidate's durable replica generation. The certificate is Ed25519-signed, expires after at most one hour, and advances the epoch by exactly one. Keep the certificate artifact available for the first startup of each participating node.
5. **Promote the candidate first.** On the candidate, set `OMEGA_CREDENTIAL_NODE_ROLE=authority`, `OMEGA_CREDENTIAL_NODE_ID=edge-01`, `OMEGA_CREDENTIAL_AUTHORITY_NODE_ID=edge-01`, and `OMEGA_CREDENTIAL_AUTHORITY_EPOCH=1`. Configure its new `OMEGA_CREDENTIAL_REPLICA_PEERS_JSON` with a fresh, unique pairwise HMAC secret for every replica. For this first startup only, also set `OMEGA_CREDENTIAL_FAILOVER_CERT_JSON` to the certificate JSON and `OMEGA_CREDENTIAL_FAILOVER_PUBLIC_KEY` to the public PEM. Use the candidate's existing replica state path; an empty/new store cannot be promoted. The store verifies the certificate and exact generation, persists the new authority identity, retains the verified credential snapshot, and starts the new authority at credential generation 1.
6. **Demote the old authority, then adopt the new authority on followers.** Keep the old authority externally fenced. To make an accidental later restart safe, reconfigure its existing state path as `OMEGA_CREDENTIAL_NODE_ROLE=replica`, unset its old `OMEGA_CREDENTIAL_REPLICA_PEERS_JSON`, keep its old node ID, change `OMEGA_CREDENTIAL_AUTHORITY_NODE_ID` to the new authority, set the new epoch, rotate its pairwise `OMEGA_CREDENTIAL_REPLICATION_SECRET` to the matching new secret on the new authority, and provide the same one-time certificate and public key for its first startup under the new identity. The store verifies that the node is the certificate's previous authority, clears its old credentials and durably changes its role to read-only replica; a subsequent attempt to reopen that state as the old authority is rejected. Apply the same replica identity/epoch/secret/certificate transition to every other follower, preserving each node's own ID and state path. Every transitioned follower resets generation to 0 and remains fail-closed with HTTP 503 until it receives a complete signed snapshot from the new authority. Start these nodes only after the new authority is serving.
7. **Remove transition material and restore traffic.** After a node has durably adopted the new identity, remove `OMEGA_CREDENTIAL_FAILOVER_CERT_JSON` from its environment and restart it normally with the persisted new identity/epoch. The public verification key may remain configured; the private key must never be copied to an authority or replica. Re-enable each follower in the load balancer only after it has accepted and persisted a signed snapshot at the new epoch. Rotate pairwise replication secrets; do not reuse old secrets across the failover.
8. **Verify and retain evidence.** Confirm the new authority is the only writer, every follower reports the expected generation and epoch, no old-epoch replica is publicly serving, and the old authority remains fenced. Retain the certificate ID, operator approval, preflight generations and fencing evidence in the deployment's audit system, without storing private key material.

The certificate is not an online revocation signal and cannot stop a process that has not been fenced. An old-epoch replica that has not yet been restarted still trusts its previously configured authority until its lease expires; keep it stopped or out of public traffic during the transition. The previous authority must also complete the signed step-down to a replica before its service is allowed to restart. A follower's old credentials are cleared only when that follower adopts the new epoch. The certificate is valid for at most one hour; a node that misses that window must remain fenced until an operator issues a fresh certificate for the same old-to-new epoch transition from the offline signing environment. If a node is lost or its durable state is unavailable, do not manufacture a new non-zero-epoch store; restore from a verified replica snapshot or perform a separately approved disaster-recovery procedure. Restoring a pre-failover backup of the old authority can restore its old identity too; keep infrastructure-level fencing rules in place so such a backup cannot re-enter service as a writer.

**Failover boundary:** automatic leader election, quorum, multi-primary writes, split-brain reconciliation and distributed consensus are not implemented. The certificate proves operator authorization for one exact transition; it does not prove that external fencing occurred. This design deliberately prefers temporary read unavailability over accepting stale credentials indefinitely or allowing two writers.

For remote peers, expose the replica endpoint only through a trusted HTTPS reverse proxy, firewall the application port to the proxy, and preserve the exact configured Host header. The Node process itself still speaks HTTP behind that proxy; `OMEGA_HTTP_TLS_TERMINATED=true` remains an operator assertion, not an in-process TLS server. Pairwise HMAC authenticates replication payloads but is not a substitute for transport TLS or network isolation.

## Safety boundary

The MCP tool set exposes health/runtime introspection, scoped credential administration/replication, AETHER research workflow tools, and allowlisted GitHub/GitLab repository file operations. The existing ecosystem adapters (Server CAS, OCAF, Knowledge & Projects, Omega-X, NewGPT, OmniCore) remain disabled until their typed upstream contracts are implemented. They must preserve their source contracts; no adapter may invent endpoints or broaden permissions.

- Server CAS: immutable-key `read` and `put-if-absent` only, through the existing pinned HTTPS gateway.
- OCAF: TLS 1.3, ALPN `ocaf-rpc/1`, mTLS and signed requests; no blind retry after dispatch.
- Omega-X workloads: bounded IDs/scopes/payloads, scope+epoch idempotency, and no retry of terminal failures or uncertain side effects.
- Android USB/ADB control is not implemented here. It requires a native Android USB Host component and explicit device authorization.

## Status

This is an executable engineering foundation, not a production deployment. AETHER's research and repository tools are implemented in source, but the new code has not yet been typechecked, test-executed or deployed in the target runtime. The controlled single-writer failover path (offline Ed25519 certificate, durable authority epoch, candidate promotion and follower fencing) is implemented in code but has not been deployed or load-tested. Automatic leader election, quorum, multi-primary consensus, split-brain reconciliation, OAuth authorization-server integration, distributed rate limiting, the remaining upstream ecosystem adapter implementations, load testing and the Android device bridge remain gated work. The single-authority signed snapshot path is implemented but has not yet been deployed or load-tested. The bootstrap JSON is only for first store creation; keep it in a secret manager or protected environment file and never commit it. The active store contains only SHA-256 token digests. The process does not consume subsequent changes to the bootstrap environment value; use the protected MCP credential tools for all post-bootstrap changes. The HTTP transport, client-scoped authorization, durable credential rotation/revocation and process-local metrics are implemented but have not yet been deployed or load-tested.


## AETHER RESEARCH ENGINE (Ultra)

AETHER is an evidence-led research and repository engineering subsystem hosted inside OMEGA. OMEGA remains the MCP capability/security plane; AETHER owns research-session state, evidence/claim provenance, phase progression and report synthesis.

### Capabilities

- Durable research sessions in an atomic JSON store (.omega-state/aether-research.json by default; directory/file permissions are restricted).
- Idempotent session creation and evidence registration; conflicting idempotency-key or evidence-ID reuse is rejected.
- Ten ordered research phases: discovery, evidence, cross-validation, deep analysis, gap analysis, architecture, implementation, verification, scientific review and synthesis.
- Explicit claim verdicts (supported, contradicted, unverified), linked evidence IDs and confidence values.
- Reports in JSON or Markdown with an executive summary, claim registers, evidence register, gaps, next actions and phase-completion ratio. AETHER never manufactures evidence or claims that an unrun test passed.
- Optional GitHub and GitLab.com text-file adapters with exact repository/project allowlists, fixed branches, path traversal checks, bounded file sizes, request deadlines, secret redaction and optimistic concurrency.

### MCP tools

| Tool | Purpose | HTTP scope |
| --- | --- | --- |
| aether_research_create | Create/resume a research session | research.write |
| aether_research_get | Read session state | research.read |
| aether_research_add_evidence | Add traceable evidence | research.write |
| aether_research_add_claim | Add a verdict-backed claim | research.write |
| aether_research_complete_phase | Advance one ordered phase | research.write |
| aether_research_report | Generate an auditable JSON or Markdown report | research.read |
| aether_repo_read_file | Read an allowlisted GitHub file | research.repo.read |
| aether_repo_write_file | Commit a text file to an allowlisted GitHub repository | research.repo.write |
| aether_gitlab_repo_read_file | Read an allowlisted GitLab.com project file | research.repo.read |
| aether_gitlab_repo_write_file | Commit a text file to an allowlisted GitLab.com project | research.repo.write |

### GitHub adapter configuration

The GitHub adapter is disabled unless both GitHub settings are present. Use a fine-grained GitHub token restricted to the exact repositories and minimum Contents read/write permissions required by the workflow. Never put tokens in source control. The GitLab adapter is independently disabled unless its token and project allowlist are configured. It targets GitLab.com only in this release.

    export AETHER_GITHUB_TOKEN='<fine-grained-token>'
    export AETHER_GITHUB_ALLOWED_REPOS='mojealterego/OMEGA-MCP-Server'
    export AETHER_GITHUB_BRANCH='main'
    export AETHER_GITHUB_TIMEOUT_MS='15000'
    export AETHER_GITHUB_MAX_FILE_BYTES='1048576'
    export AETHER_RESEARCH_STORE_PATH='.omega-state/aether-research.json'
    export AETHER_GITLAB_TOKEN='<project-access-token>'
    export AETHER_GITLAB_ALLOWED_PROJECTS='mojealterego/NewGPT'
    export AETHER_GITLAB_BRANCH='main'
    export AETHER_GITLAB_TIMEOUT_MS='15000'
    export AETHER_GITLAB_MAX_FILE_BYTES='1048576'

For Streamable HTTP clients, issue a credential with the required AETHER capability scopes using the existing credential-management flow. HTTP authorization requires both mcp.invoke and the specific capability scope. Stdio remains a locally trusted process.

### Research integrity and operational boundaries

- A research session is a durable ledger, not an autonomous source crawler. Source discovery, browser research, external scientific validation and code execution are supplied by explicitly connected agents/providers; each result must be registered as evidence.
- GitHub and GitLab.com adapters do not execute shell commands, accept arbitrary URLs, or write outside configured repository/project allowlists and branches.
- Writes create individual commits. The GitHub adapter fetches the current blob SHA before update; the GitLab adapter uses last_commit_id as an update precondition. Destructive operations and merge actions are not exposed.
- Research reports distinguish evidence-backed, contradicted and unverified claims. A confidence number is an analyst assessment, not a probability guarantee or formal proof.
- Store files and credentials must be backed up and protected by the deployment operator. The JSON research store uses an exclusive nonce lock for cross-process writes, reloads the latest file while holding that lock, rejects stale session snapshots, and commits through a synced temporary file plus atomic rename. It can be shared by processes on the same host only when the filesystem provides reliable exclusive-create and atomic-rename semantics; do not share a path across replicas or network filesystems without those guarantees. A crash can leave a stale `.lock` file: after verifying that no process owns the store, an operator must remove the lock before restart. The store is bounded to 5,000 sessions and 32 MiB; conflicting concurrent updates fail rather than silently overwrite newer state.

### Validation

    npm run typecheck
    npm test
    npm run build

AETHER unit tests cover idempotency, concurrent session mutations, durable state, evidence and claim validation, ordered phases, report integrity, GitHub/GitLab allowlisting, path traversal, bounded file decoding and optimistic write preconditions.


## Unified GameDev, Engine and Mathematics Fabric

OMEGA now includes a bounded upstream MCP gateway. It keeps Unity/Unreal/Godot engine-native plugins, the independent Unity Python MCP, the Awesome GameDev Agent, optional Blender/Houdini bridges, mathematical MCP services and asset/knowledge providers as separate upstream processes.

- `omega_fabric_catalog` lists configured adapter slots without exposing endpoint URLs or credentials.
- `omega_fabric_list_tools` discovers tools and their MCP safety annotations.
- `omega_fabric_read_tool` permits only tools declared read-only.
- `omega_fabric_write_tool` permits only explicitly non-destructive, non-open-world write/invoke tools.
- `omega_fabric_external_tool` requires `openWorldHint=true` and `confirmExternal=true` for agent runs and external model calls.
- `omega_fabric_execute_tool` requires a destructive annotation and `confirmDestructive=true`.
- `omega_math_repository_catalog` searches the user-supplied 144-entry mathematics catalog. Entries remain catalog-only and unaudited until each repository is independently checked.

The gateway uses the MCP TypeScript client, accepts HTTPS or loopback HTTP only, requires separate bearer tokens for remote HTTPS endpoints, restricts redirects to the same origin, bounds tool catalog/arguments/results, serializes operations by adapter/project key, and does not retry unknown or mutating outcomes. Credentials and remote exception bodies are never written to telemetry.

### HTTP scopes

For Streamable HTTP clients, issue `mcp.invoke` together with one of:
- `fabric.read` — catalog, discovery, read-only calls and mathematics catalog.
- `fabric.write` — explicitly non-destructive, non-open-world upstream operations.
- `fabric.execute` — open-world external operations with explicit confirmation, and destructive operations with separate explicit confirmation.

Existing health, runtime, credential and AETHER scopes are unchanged.

### Configure upstream adapters

Set the following environment variables in the deployment secret manager or protected environment. Never commit tokens.

| Upstream | URL variable | Token variable |
|---|---|---|
| Shared Unity / Unreal / Godot host (strict `/p/<8-hex-pin>` path) | `OMEGA_GAMEDEV_MCP_URL` | `OMEGA_GAMEDEV_MCP_TOKEN` |
| Independent Unity Python | `OMEGA_UNITY_PYTHON_MCP_URL` | `OMEGA_UNITY_PYTHON_MCP_TOKEN` |
| Blender | `OMEGA_BLENDER_MCP_URL` | `OMEGA_BLENDER_MCP_TOKEN` |
| Houdini | `OMEGA_HOUDINI_MCP_URL` | `OMEGA_HOUDINI_MCP_TOKEN` |
| GDevelop adapter (not supplied) | `OMEGA_GDEVELOP_MCP_URL` | `OMEGA_GDEVELOP_MCP_TOKEN` |
| Local New Math Engine repository bridge | `OMEGA_NEW_MATH_ENGINE_ROOT` | not required |
| Optional external mathematical MCP | `OMEGA_MATH_MCP_URL` | `OMEGA_MATH_MCP_TOKEN` |
| 3D asset service | `OMEGA_ASSET_MCP_URL` | `OMEGA_ASSET_MCP_TOKEN` |
| Knowledge & Projects P17 | `OMEGA_KNOWLEDGE_MCP_URL` | `OMEGA_KNOWLEDGE_MCP_TOKEN` |

HTTPS requires a dedicated bearer token of 32–4096 characters. Plain HTTP is accepted only for localhost/127.0.0.1/::1. URLs containing user information, query strings or fragments are rejected. A configured endpoint is not considered connected until an MCP operation succeeds.

### Connect Unity / Unreal / Godot through the shared host

The account repository [GameDev-MCP-Server](https://github.com/mojealterego/GameDev-MCP-Server) is an Apache-2.0 fork of the engine-agnostic upstream host. It speaks MCP to OMEGA and SignalR to the installed Unity, Unreal or Godot editor plugin. The inspected fork currently targets .NET 9 and McpPlugin 8.6.0; plugin compatibility must be checked against the exact host release.

Use the project's own pin and port. From the engine project folder, run the host configure command for a chosen agent:

```bash
gamedev-mcp-server configure --agent codex --transport http --project "/absolute/path/to/engine-project"
```

The command writes the selected agent's MCP configuration and prints the derived project pin and port. Reuse the resulting URL; do not assume port 8080 or invent the pin. The pinned URL has the form:

```text
http://127.0.0.1:<resolved-port>/p/<8-hex-project-pin>
```

Start the host for that project:

```bash
gamedev-mcp-server --client-transport streamableHttp --port <resolved-port> --bind loopback --auth none
```

Configure the editor plugin to point at the same host and port, then set OMEGA's `OMEGA_GAMEDEV_MCP_URL` to the exact pinned URL. Calls to `gamedev-shared` must include `projectId` equal to the exact eight-hex pin in that URL. The gateway rejects a missing or mismatched project identity before opening a network request. This prevents a caller from accidentally addressing an arbitrary editor project when multiple editors are connected to the host.

One OMEGA process currently has one configured shared-engine endpoint (one pinned project). Multi-project routing requires a trusted project-to-endpoint map and independent isolation tests; a scheduler key is not a substitute for project routing.

### Configure Awesome GameDev Agent

Extract the reviewed plugin archive into a stable local directory and set:
```bash
export OMEGA_GAMEDEV_AGENT_ROOT="/absolute/path/to/awesome-gamedev-agent"
```
The gateway validates `plugin.json`, `runtime/server.py` and the 24-role registry before launching the fixed process `python3 -B -m runtime.server` with `shell=false`. It does not inherit the entire OMEGA environment. Optional provider variables can be forwarded by an explicit allowlist:
```bash
export OMEGA_GAMEDEV_AGENT_FORWARD_ENV="OPENAI_API_KEY,ANTHROPIC_API_KEY,GAMEDEV_AGENT_CONFIG"
```
Only those named variables are eligible for forwarding. The GameDev Agent remains a local stdio process; its skill catalog and safety annotations are exposed through the OMEGA gateway.

### Connect the private New Math Engine repository

The repository [mojealterego/New-Math-Engine](https://github.com/mojealterego/New-Math-Engine) has its own local stdio MCP bridge at `integrations/omega-mcp/server.py`. Set `OMEGA_NEW_MATH_ENGINE_ROOT` to an absolute checkout path on the same host as OMEGA:

```bash
export OMEGA_NEW_MATH_ENGINE_ROOT="/absolute/path/to/New-Math-Engine"
```

The gateway verifies the repository identity, v64 release metadata, v64 gate status, the v65 open-acceptance ledger and the fixed runner before starting `python -B integrations/omega-mcp/server.py`. The bridge exposes two tools:

- `new_math_engine_status` — report exact v64 and v65 repository status, including missing archive/certificate artifacts.
- `new_math_engine_run_v65_tests` — run only `python -B src/msc2020-00a05/run_v65_checks.py --skip-replay`, with a 120-second process limit, bounded output and no inherited provider/API credentials.

The focused test tool does not recover the v64 archive, create certificates or run formal proof replay. A passing test run is not proof acceptance. The repository currently reports v64 as `PARTIAL_G1` and v65 as `IN PROGRESS — NOT ACCEPTED`; the bridge preserves that status instead of promoting source files or test counts to theorem completion.

The optional external mathematical MCP is a separate adapter (`math-remote`) using `OMEGA_MATH_MCP_URL` and `OMEGA_MATH_MCP_TOKEN`. Do not point that URL at the local repository path.

### Mathematics source catalog

The exact supplied Markdown source is stored at `docs/MATH_REPOSITORY_CATALOG_SOURCE.md`. The loader checks its pinned SHA-256, source size and 144-row count. To use a different catalog, set `OMEGA_MATH_REPOSITORY_CATALOG_PATH` to an absolute path; the alternative must still satisfy parser and record-count validation.

### Verification

```bash
npm run typecheck
npm test
npm run build
```

The gateway tests cover endpoint policy, safety annotations, package-root containment, role registry validation, environment allowlisting and mathematics catalog parsing. Actual engine/editor E2E tests require the corresponding Unity/Unreal/Godot/Blender/Houdini installations and their MCP plugins to be running. This repository does not claim those external sessions are already connected.
