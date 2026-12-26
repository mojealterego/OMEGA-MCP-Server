# OMEGA Unified Fabric

**Status:** gateway implementation in source; live editor availability remains configuration- and runtime-dependent.

## 1. Architecture

OMEGA is the shared control plane. Engine-native plugins, the GameDev Agent runtime, mathematical tools, asset tools and knowledge/model services remain independent processes with their own schemas and release cycles. OMEGA authenticates callers, discovers upstream MCP tools, serializes work by adapter/project, applies bounded deadlines and forwards only explicitly authorized operations.

```mermaid
flowchart TD
  C[NewGPT / IDE / local MCP clients] --> O[OMEGA MCP Control Plane]
  O --> A[Auth scopes / quotas / bounded scheduler]
  A --> G[Fabric Gateway]
  G --> GD[Awesome GameDev Agent - local stdio]
  G --> E[Unity / Unreal / Godot MCP host]
  G --> U[Unity Python MCP - independent]
  G --> D[Blender / Houdini / GDevelop MCP]
  G --> M[New Math Engine / Lean / CAS MCP]
  G --> X[3D Asset Pipeline MCP]
  G --> K[Knowledge & Projects P17 MCP]
  O --> R[Math Repository Catalog - read only]
```

## 2. Boundaries

- Unity-MCP2, Unreal-MCP and the Godot plugin use the shared GameDev MCP host configured by `OMEGA_GAMEDEV_MCP_URL`.
- The Unity Python FastMCP server is a separate adapter configured by `OMEGA_UNITY_PYTHON_MCP_URL`. It is not merged with the shared host's transport/session protocol.
- Blender and Houdini have independent endpoint slots. Their presence in the catalog is not proof of an installed plugin or active editor session.
- GDevelop has an endpoint slot, but no owned MCP implementation was present in the supplied materials. Do not configure it until a real adapter is deployed.
- Awesome GameDev Agent is a local stdio MCP process. OMEGA starts only the fixed `python3 -B -m runtime.server` command with a validated package root; no model-supplied command or shell is accepted.
- The 144-entry mathematics file is an index, not an executable solver. The private New Math Engine is connected separately through its fixed local stdio bridge, which reads its actual v64/v65 state and can run only the focused v65 test runner with proof replay skipped. Its v64 release remains `PARTIAL_G1` and v65 remains `IN PROGRESS — NOT ACCEPTED`. Lean 4, Mathlib, SymPy, SageMath, SciPy, JAX and other indexed repositories remain `catalog_only` / `not_audited` until their own code, license, dependencies and tests are reviewed and an explicit adapter is deployed.
- Asset pipeline and Knowledge & Projects endpoints are optional services. Configuring an endpoint does not imply it is connected or authorized to modify assets or model routes.

## 3. Upstream connection configuration

HTTP upstreams use Streamable HTTP MCP. Only HTTPS or loopback HTTP is accepted. Endpoint URLs cannot contain user information, query parameters or fragments. HTTPS endpoints require a separate bearer token of at least 32 characters. Tokens are never embedded in URLs, returned by catalog tools, or written to telemetry. Redirects are restricted to the same origin.

| Service | Endpoint | Token |
|---|---|---|
| Shared Unity/Unreal/Godot (`/p/<8-hex-pin>` required) | `OMEGA_GAMEDEV_MCP_URL` | `OMEGA_GAMEDEV_MCP_TOKEN` |
| Unity Python alternative | `OMEGA_UNITY_PYTHON_MCP_URL` | `OMEGA_UNITY_PYTHON_MCP_TOKEN` |
| Blender | `OMEGA_BLENDER_MCP_URL` | `OMEGA_BLENDER_MCP_TOKEN` |
| Houdini | `OMEGA_HOUDINI_MCP_URL` | `OMEGA_HOUDINI_MCP_TOKEN` |
| GDevelop (future adapter only) | `OMEGA_GDEVELOP_MCP_URL` | `OMEGA_GDEVELOP_MCP_TOKEN` |
| Local New Math Engine checkout | `OMEGA_NEW_MATH_ENGINE_ROOT` | not required |
| Optional external mathematical MCP | `OMEGA_MATH_MCP_URL` | `OMEGA_MATH_MCP_TOKEN` |
| Asset pipeline | `OMEGA_ASSET_MCP_URL` | `OMEGA_ASSET_MCP_TOKEN` |
| Knowledge & Projects | `OMEGA_KNOWLEDGE_MCP_URL` | `OMEGA_KNOWLEDGE_MCP_TOKEN` |

For local GameDev Agent, extract the reviewed package to a stable local directory and set `OMEGA_GAMEDEV_AGENT_ROOT` to its absolute path. For New Math Engine, set `OMEGA_NEW_MATH_ENGINE_ROOT` to the absolute path of the private repository checkout containing `integrations/omega-mcp/server.py`. The math bridge receives only a minimal runtime environment and does not inherit provider/model secrets. Provider/model secrets are not inherited by the GameDev Agent from the whole OMEGA environment. To pass a small allowlist, set `OMEGA_GAMEDEV_AGENT_FORWARD_ENV`, for example `OPENAI_API_KEY,ANTHROPIC_API_KEY,GAMEDEV_AGENT_CONFIG`. Only the listed names are copied, and only if present. The Agent's own free-only routing and cost-budget protections remain in force unless its separately documented policy is explicitly changed.

`OMEGA_MATH_REPOSITORY_CATALOG_PATH` optionally points to an alternative absolute Markdown catalog. Without it, OMEGA reads `docs/MATH_REPOSITORY_CATALOG_SOURCE.md`, the exact user-provided 144-entry source document, and checks its SHA-256 against the reviewed source snapshot.


## 3a. Connecting the account's GameDev host fork

The account's `mojealterego/GameDev-MCP-Server` is an Apache-2.0 fork of `IvanMurzak/GameDev-MCP-Server`, not a separate engine implementation. Its inspected project currently targets .NET 9 and references McpPlugin/McpPlugin.Server 8.6.0. The host exposes a Streamable HTTP MCP endpoint at the root path and bridges Unity, Unreal and Godot editor plugins over SignalR.

For a local single-user installation, derive the project's actual pin and local port with the host's `configure --agent <id> --transport http --project <absolute-project-path>` command. That command writes a client configuration, so run it in the chosen engine project after selecting the desired agent. Reuse its reported pin/port and pinned URL; do not make up a pin or assume port 8080. The URL must have the form `http://127.0.0.1:<resolved-port>/p/<8-hex-pin>` (or the matching HTTPS host URL). Start the host with `--client-transport streamableHttp --port <resolved-port> --bind loopback --auth none`, and configure the editor plugin to use that same host and port. Set OMEGA's `OMEGA_GAMEDEV_MCP_URL` to the exact pinned URL. Each call to `gamedev-shared` must pass `projectId` equal to that pin. The generic scheduler key is not sent as routing data.

One OMEGA instance currently supports one configured shared-engine project endpoint. Multi-project operation needs an explicit trusted project-to-endpoint map and separate isolation tests before it can be enabled.

## 4. Tools exposed by OMEGA

| Tool | Purpose | HTTP scope |
|---|---|---|
| `omega_fabric_catalog` | List adapters and configured/unverified/last connection state; no endpoints or secrets | `fabric.read` |
| `omega_fabric_list_tools` | Discover upstream tool names, schemas and safety annotations | `fabric.read` |
| `omega_fabric_read_tool` | Invoke only tools explicitly annotated `readOnlyHint: true` | `fabric.read` |
| `omega_fabric_write_tool` | Invoke only explicitly non-destructive, non-open-world tools | `fabric.write` |
| `omega_fabric_external_tool` | Invoke non-destructive tools annotated `openWorldHint: true`, with `confirmExternal: true` | `fabric.execute` |
| `omega_fabric_execute_tool` | Invoke only tools explicitly annotated `destructiveHint: true`, with `confirmDestructive: true` | `fabric.execute` |
| `omega_math_repository_catalog` | Search the 144 source-derived repository records | `fabric.read` |
| `new_math_engine_status` (discovered through `math-engine`) | Read the actual v64/v65 acceptance state and missing proof artifacts | `fabric.read` |
| `new_math_engine_run_v65_tests` (discovered through `math-engine`) | Run only the fixed focused v65 unittest runner with `--skip-replay`; not proof replay | `fabric.write` |

Missing safety annotations never grant read or write access. Open-world operations (such as external model probes or agent runs) are isolated from ordinary writes and require explicit confirmation. Destructive actions fail closed unless the upstream marks them destructive and the caller explicitly confirms. OMEGA does not invent or rewrite upstream tool schemas. The three fabric scopes are separate; an HTTP credential needs `mcp.invoke` plus the corresponding capability scope.

## 5. Runtime limits and failure handling

- Upstream tool discovery is bounded to 256 tools and 512 KiB of schemas.
- Tool arguments are bounded to 256 KiB; serialized results are bounded to 1 MiB.
- Calls are serialized by adapter and caller-supplied project key through OMEGA's bounded scheduler. For `gamedev-shared`, that key must exactly match the project pin embedded in the endpoint path; the upstream independently uses that path pin for strict editor-instance routing.
- Upstream deadlines are bounded by OMEGA's configured default deadline (maximum 120 seconds).
- The gateway does not blindly retry mutations or unknown outcomes.
- Per-call clients are closed after each operation. There is no shared session pool in this baseline.
- Errors from upstreams are suppressed to avoid leaking endpoints, credentials or provider exception bodies. Telemetry stores event, outcome and duration only.
- A timed-out non-cooperative upstream can hold a worker slot until it settles. Configured queue/concurrency limits bound the impact; operators must repair the failing upstream rather than retrying blindly.

## 6. Status vocabulary

`not_configured` means no acceptable endpoint/root and required authentication are configured. `configured_unverified` means configuration passed syntactic checks but no successful protocol call has yet been observed. `connected` and `connection_error` describe the latest gateway operation in this process only. None of these statuses proves that a specific Unity/Unreal/Blender/Houdini project or editor session is selected.

The mathematical repository index keeps every imported row at `catalog_only` / `not_audited`, separately from the directly connected New Math Engine bridge. An item becomes an active integration only after repository identity, ownership/fork relationship, license, dependency tree, build, tests, security boundary and adapter contract are verified.
