# AETHER RESEARCH ENGINE — Ultra

## 1. Role in OMEGA

AETHER is a research-workflow and repository-delivery subsystem hosted by OMEGA MCP Server. OMEGA remains the bounded capability, authentication, scheduling and transport plane. AETHER does not replace OMEGA's MCP runtime and does not create an unrestricted shell, filesystem or network tool.

## 2. Bounded architecture

- Research domain: sessions, ordered phases, evidence, claims, verdicts and reports.
- Persistence: atomic JSON snapshots with a version field, serialized writes, restrictive file permissions and a configurable path.
- MCP interface: explicit tools for session creation, retrieval, evidence registration, claim registration, phase transitions and report generation.
- Repository port: a narrow interface for reading and writing UTF-8 repository files.
- GitHub and GitLab.com adapters: fixed provider API origins, exact repository/project allowlists, configured branches, path validation, bounded content, request deadlines and optimistic write conflict handling.
- Security: capability-specific scopes, deny-by-default repository allowlist, no token logging, generic transport errors and no arbitrary URL or command execution.

## 3. Research lifecycle

The phases are strictly ordered:

1. Discovery — define research questions, scope, exclusions and expected deliverables.
2. Evidence — collect primary sources, repository files, test output and measurements.
3. Cross-validation — compare independent sources and identify conflicts.
4. Deep analysis — analyze mechanisms, dependencies, constraints and failure modes.
5. Gap analysis — compare observed state against requirements and roadmap.
6. Architecture — design changes and define contracts, migration and rollback.
7. Implementation — write code and documentation through approved repository adapters.
8. Verification — execute unit, integration, E2E, security and performance checks in the actual target environment; register outputs as evidence.
9. Scientific review — check claims, methods, reproducibility and uncertainty.
10. Synthesis — generate the final report and mark the session complete.

A phase cannot be skipped. Repeating an already completed phase is idempotent. A session is not marked successful until the final phase is completed.

## 4. Evidence and claim model

Evidence has a stable caller-supplied ID, kind, title, source reference, excerpt and collection timestamp. Repeating an identical ID and payload is idempotent; reusing the ID with different content is rejected.

Claims have a stable ID, statement, verdict, evidence IDs, rationale and confidence in the closed interval [0, 1]. Supported claims require at least one registered evidence item. A confidence value is an analyst assessment, not a calibrated probability. Contradicted and unverified claims remain visible in reports rather than being hidden.

The engine does not create evidence, infer that a command was executed, or claim a test passed without a registered result. This is essential to prevent fabricated completion states.

## 5. Repository integration

The GitHub adapter accepts only owner/repository identifiers present in AETHER_GITHUB_ALLOWED_REPOS. The GitLab.com adapter accepts only namespace/project paths present in AETHER_GITLAB_ALLOWED_PROJECTS. Each provider has a fixed API origin and independent token, allowlist, branch, timeout and file-size settings. Both adapters reject relative-path traversal, empty path segments, control characters and backslashes, and bound response and request content. GitHub updates include the current blob SHA. GitLab uses its repository-files API and verifies the returned commit and content identifiers. Tokens must be restricted to the exact projects and minimum repository content permissions.

For updates, the adapter reads the current blob SHA and includes it in the subsequent Contents API write. This protects against overwriting a file changed since the read. A conflict is returned as a generic failed write; the caller must re-read and reconcile. The adapter does not merge pull requests, delete files, run workflows or execute arbitrary commands.

Each adapter is disabled when its token or allowlist is absent. This is intentional fail-closed behavior, not a successful connection.

## 6. MCP access control

Every Streamable HTTP AETHER operation requires the baseline mcp.invoke scope and one capability scope:

- research.read — read sessions and reports.
- research.write — create sessions, add evidence/claims and advance phases.
- research.repo.read — read repository files.
- research.repo.write — create or update repository files.

The existing OMEGA credential store remains the authority for HTTP credentials, expiry, quotas and replication. Stdio remains a locally trusted process. A fine-grained GitHub token is independent of the MCP caller token.

## 7. Persistence and availability

The default store is .omega-state/aether-research.json. Set AETHER_RESEARCH_STORE_PATH to change it. The store uses a serialized write queue and atomic temporary-file replacement. It is designed for one process per store path; do not mount one writable JSON file into multiple replicas. For multi-replica deployments, use a future transactional store adapter implementing ResearchStore rather than shared-file writes.

A malformed or unsupported state file fails closed. Operators should back up the state directory and protect it with host-level access controls. The research ledger contains project data and source excerpts, so it must be treated as potentially confidential.

## 8. Test strategy

The unit suite covers idempotent creation, idempotent evidence, conflicting identifiers, evidence-linked claims, confidence bounds, phase ordering, report honesty, repository allowlisting, path traversal, file decoding and optimistic SHA writes.

Run:

    npm run typecheck
    npm test
    npm run build

A passing test command is not implied by the presence of a test file. Record actual command output as evidence before declaring verification complete. Integration and E2E checks require a disposable GitHub test repository and a narrowly scoped test token; do not run destructive tests against production repositories.

## 9. Known boundaries and next engineering gates

- External web, paper, model and code-execution providers are not silently assumed. A caller or separately configured provider must supply source material and execution results, which are then registered as evidence.
- GitHub is the only implemented repository provider in this release. GitLab needs a separate adapter and contract tests.
- Markdown/PDF/DOCX rendering and external report storage are separate delivery capabilities; the current report endpoint returns structured JSON.
- The file store is single-process. A database-backed store is required before multi-writer deployment.
- A GitHub commit response confirms the provider accepted a write; it does not prove that the repository's build, tests or deployment succeeded.

These boundaries are deliberate. The system reports observed facts and configured capabilities instead of presenting planned or simulated behavior as completed work.


## 10. Provider environment variables

GitHub: AETHER_GITHUB_TOKEN, AETHER_GITHUB_ALLOWED_REPOS, AETHER_GITHUB_BRANCH, AETHER_GITHUB_TIMEOUT_MS and AETHER_GITHUB_MAX_FILE_BYTES.

GitLab.com: AETHER_GITLAB_TOKEN, AETHER_GITLAB_ALLOWED_PROJECTS, AETHER_GITLAB_BRANCH, AETHER_GITLAB_TIMEOUT_MS and AETHER_GITLAB_MAX_FILE_BYTES.

Research persistence: AETHER_RESEARCH_STORE_PATH.

The default branch for both repository adapters is main. Keep provider tokens in the runtime secret manager or protected environment, never in the repository. For HTTP callers, grant research.repo.read and research.repo.write only to identities that need those capabilities.
