# OMEGA Engine MCP Fabric

## Purpose

OMEGA is the capability/security plane. It must not replace the engine-native plugins or the existing shared GameDev MCP host. It discovers and eventually routes to them through explicit, authenticated MCP upstream connections.

## Verified repository topology

| Engine | Plugin / integration | MCP host |
|---|---|---|
| Unity | `Unity-MCP2` | Shared `GameDev-MCP-Server` |
| Unity (alternate) | `unity-mcp` Python FastMCP server + Unity C# plugin | Independent host; do not merge its WebSocket/HTTP protocol with SignalR |
| Unreal | `Unreal-MCP` C++ plugin + .NET sidecar | Shared `GameDev-MCP-Server` |
| Godot | Godot plugin integration | Shared `GameDev-MCP-Server` |
| GDevelop | `GDevelop` engine source fork | No owned MCP plugin/server confirmed; dedicated adapter is missing |

`AI-Game-Dev-CLI-Core` is a shared CLI/auth/config core, not an MCP engine host. `Godot Orchestrator` is a visual-scripting addon, not an MCP server. AETHER-FORGE is the design/validation layer, not a substitute for editor plugins.

## Integration rules

1. Preserve engine-native tool schemas and capabilities. OMEGA must not flatten all engines into one ambiguous tool namespace.
2. Use a single upstream connection pool per endpoint and client identity; never spawn arbitrary commands from model input.
3. Require explicit endpoint configuration. Default network policy is HTTPS; plain HTTP is accepted only for loopback.
4. Keep credentials outside URLs and logs. Forward only the caller's authorized capability scopes; deny by default.
5. Apply bounded concurrency, per-project serialization, deadlines, cancellation, rate limits and response-size limits.
6. Treat editor mutations as high-risk: separate read/write/execute scopes, require explicit project binding, expose dry-run where supported, and require confirmation for destructive operations.
7. Keep Unity-MCP2 and Python unity-mcp as separate adapters until contract tests prove semantic equivalence.
8. GDevelop must not be reported as connected until a real plugin/server exists and passes protocol and editor integration tests.
9. Preserve native image/resource content and paginate large results; redact secrets from structured telemetry.
10. Adapter failures must be isolated: one engine being offline cannot make OMEGA or another engine unavailable.

## Initial control-plane configuration

- `OMEGA_GAMEDEV_MCP_URL`: Streamable HTTP endpoint for the shared Unity/Unreal/Godot host.
- `OMEGA_UNITY_PYTHON_MCP_URL`: optional independent Unity Python MCP endpoint.
- `OMEGA_GDEVELOP_MCP_URL`: reserved for a real GDevelop MCP adapter; configuration alone does not mean the adapter is installed.

## Delivery sequence

- EFM-001 — inventory and immutable engine capability catalog.
- EFM-002 — authenticated MCP upstream client lifecycle, bounded discovery and scoped tool proxy (gateway implementation added; live upstream E2E still required).
- EFM-003 — Unity + Unreal + Godot shared-host integration and contract tests.
- EFM-004 — Unity Python adapter with protocol parity tests and isolated session routing.
- EFM-005 — GDevelop MCP plugin/server and editor-side contract.
- EFM-006 — cross-engine project identity, asset provenance, build/test orchestration and rollback.
- EFM-007 — resilience, red-team, load, soak and performance gates.

EFM-001 and the gateway implementation for EFM-002 are present in source. EFM-003 and EFM-004 still require live engine hosts, editor plugins and protocol-level contract tests. Blender and Houdini have separate catalog and endpoint slots, but their plugins/hosts are not supplied by this repository. No engine endpoint is connected merely by adding its catalog entry.

See [UNIFIED_FABRIC_ARCHITECTURE.md](./UNIFIED_FABRIC_ARCHITECTURE.md) for the complete gateway, GameDev Agent, mathematical catalog, authorization and operation-limit design.
