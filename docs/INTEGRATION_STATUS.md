# Integration status — OMEGA Unified Fabric

**As of:** 2026-12-26  
**Central repository:** `mojealterego/OMEGA-MCP-Server`, branch `main`.

This document separates source integration from a live editor connection. A repository, plugin, package or endpoint entry is never proof of a running engine session.

## Runtime components

| Component | Source evidence | OMEGA status | Live verification |
|---|---|---|---|
| Awesome GameDev Agent 1.1.0 | User-supplied archive; 133 skills and 24 roles | Local stdio adapter and skill discovery tool implemented; integrated package separately validated | 53 package tests pass; no user's local editor is attached |
| GameDev-MCP-Server | `mojealterego/GameDev-MCP-Server`, an Apache-2.0 fork of `IvanMurzak/GameDev-MCP-Server`; .NET 9 / MCP host / SignalR bridge | Streamable HTTP adapter implemented; strict `/p/<8-hex-pin>` required | No host endpoint configured in this environment |
| Unity | `mojealterego/Unity-MCP2`, Apache-2.0 fork; shared host plugin | Shared host route and capabilities catalogued | No Unity Editor session verified |
| Unity Python alternative | `mojealterego/unity-mcp`, MIT, separate FastMCP + Unity package | Dedicated independent endpoint slot | No live endpoint verified |
| Unreal Engine | `mojealterego/Unreal-MCP`, Apache-2.0 fork; C++ editor plugin and .NET sidecar | Shared host route and capabilities catalogued | No Unreal Editor session verified |
| Godot | Account-owned `Godot-AI-Tools-Template` is an extension-authoring template, not the shared MCP host. The referenced runtime plugin belongs to upstream `IvanMurzak/Godot-MCP` | Shared host route catalogued; template/upstream distinction documented | No Godot Editor session verified |
| Blender | External candidate `ahujasid/blender-mcp` appears in the Knowledge-projects source index; no account-owned Blender MCP repo was confirmed | Optional isolated endpoint slot | No Blender MCP process/editor verified |
| Houdini | Candidate appears in game-builder roadmap; no account-owned Houdini MCP repo was confirmed | Optional isolated endpoint slot | No Houdini MCP process/editor verified |
| GDevelop | `mojealterego/GDevelop` is an engine source fork, not an MCP server | Placeholder endpoint slot only; not routable until a real server is deployed | No MCP adapter verified |
| New Math Engine | Private `mojealterego/New-Math-Engine`; v64 release manifest and v65 acceptance ledger inspected | Dedicated local stdio MCP bridge added in `New-Math-Engine/integrations/omega-mcp/server.py`; OMEGA validates the checkout and launches only the fixed bridge | Source committed; root path not configured here; no local runtime or proof replay executed from OMEGA |
| 3D Asset Pipeline | No complete owned MCP service identified in supplied materials | Optional endpoint slot | No asset worker verified |
| Knowledge & Projects P17 | Existing separate repository/workflow | Optional endpoint slot | No endpoint configured in this environment |

## Mathematics integration topology

The exact user-supplied 144-entry Markdown catalog is a read-only index. The private `mojealterego/New-Math-Engine` is a separate executable repository and now owns a narrow local stdio bridge at `integrations/omega-mcp/server.py`. OMEGA starts it only from an absolute checkout path supplied as `OMEGA_NEW_MATH_ENGINE_ROOT`, after validating its README identity, exact v64 release identity, open v64 gate, v65 acceptance ledger and required runner/source files.

The local bridge exposes only:
- `new_math_engine_status`: exact v64 and v65 acceptance state, including missing base and suffix certificates.
- `new_math_engine_run_v65_tests`: the fixed command `python -B src/msc2020-00a05/run_v65_checks.py --skip-replay`, bounded to 120 seconds and without network/provider credentials.

This command explicitly skips proof replay. A passing test run is not proof acceptance. The actual New Math Engine source currently says v64 is `PARTIAL_G1`; v65 is `IN PROGRESS — NOT ACCEPTED`, with 22 foundation goals and 10 machine obligations still lacking accepted proof certificates. The bridge does not change those statuses.

External Lean/CAS/math services are separate optional MCP endpoints under `math-remote`; the 144-entry repository catalog does not activate them.

## Actual shared GameDev host topology

The account repository `mojealterego/GameDev-MCP-Server` is a fork of the upstream host, not an independently authored engine implementation. The host is engine-agnostic: it speaks MCP to clients and SignalR to whichever Unity, Godot or Unreal plugin connects. Engine-specific editor operations are supplied by those plugins.

The upstream supports Streamable HTTP at its root path. The MCP plugin middleware extracts a project pin from the `/p/<pin>` URL segment. OMEGA therefore refuses an unpinned `gamedev-shared` URL and requires the OMEGA tool caller's `projectId` to equal the eight-hex pin embedded in the configured endpoint.

A project pin is derived from the project root and is not a secret. The host's local project port is derived separately (or overridden in `.ai-game-dev/project.json`). Use the same host port and pin that the engine plugin's configuration uses.

## Local connection procedure

1. Install .NET 9 SDK and build or install the GameDev host fork. Keep the host version compatible with the editor plugins' McpPlugin major version. The inspected fork project currently targets .NET 9 and references McpPlugin.Server/McpPlugin 8.6.0.
2. In the actual engine project directory, use the host's configure command with HTTP transport for the selected agent to print the project's pin and resolved local port. Copy the generated pinned URL; do not manufacture a pin from a project name.
3. Start the host on that project's resolved port, with loopback bind and `--auth none` for a single-machine local setup. The relevant launch switches are `--client-transport streamableHttp`, `--port <resolved-port>`, and `--bind loopback`.
4. Ensure the Unity/Unreal/Godot editor plugin points to that same host and connects successfully over SignalR.
5. Set `OMEGA_GAMEDEV_MCP_URL` to the exact generated pinned URL, for example `http://127.0.0.1:<resolved-port>/p/<project-pin>`. Keep the service loopback-only unless an authenticated, isolated network tunnel is deliberately configured.
6. For Streamable HTTP callers, grant `mcp.invoke` plus `fabric.read`, `fabric.write` or `fabric.execute` as appropriate.
7. For calls to `gamedev-shared`, pass `projectId` equal to the exact eight-hex pin in the configured URL. The gateway rejects missing or mismatched values before a network request.

One OMEGA process currently has one configured shared GameDev endpoint and therefore one pinned editor project. Supporting many concurrent editor projects requires an explicit trusted project-to-endpoint mapping; the generic `projectId` scheduler key is not a substitute for that mapping.

## Remaining proof obligations

- Run the full OMEGA dependency install, typecheck, unit suite and build in a reproducible environment.
- Start GameDev-MCP-Server and the corresponding Unity, Unreal and Godot editor plugins; capture an MCP initialize/tools-list round-trip for every engine.
- Verify Unity Python's separate transport and authentication without routing it through the SignalR host.
- Deploy real Blender/Houdini/GDevelop and mathematical MCP processes before enabling their routes.
- Run end-to-end read-only, non-destructive, open-world-confirmed and destructive-confirmed policy tests against real upstream annotations.
- Verify project isolation with two distinct engine projects and confirm a mismatched pin is rejected.
- Add a local CI runner and release rollback pipeline; the OMEGA repo had no GitHub Actions workflows at the time of this audit.

No engine, DCC editor or mathematical solver is marked live until those external runtime proofs exist.
