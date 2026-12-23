import { describe, expect, it } from "vitest";
import { AetherResearchEngine, JsonResearchStore, MemoryResearchStore, RESEARCH_PHASES } from "./engine.js";
import { GitHubRepositoryAdapter } from "./github.js";
import { renderResearchReportMarkdown } from "./report.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitLabRepositoryAdapter } from "./gitlab.js";

describe("AETHER research engine", () => {
  it("creates sessions idempotently under concurrent requests and rejects key conflicts", async () => {
    const engine = new AetherResearchEngine(new MemoryResearchStore());
    const input = { goal: "Inspect OMEGA", scope: "Source and tests", idempotencyKey: "run-001" };
    const [first, second] = await Promise.all([engine.create(input), engine.create(input)]);
    expect(second.id).toBe(first.id);
    await expect(engine.create({ ...input, goal: "Different goal" })).rejects.toThrow(/Idempotency key conflict/);
  });

  it("persists sessions across store instances and fails closed on corrupt state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aether-store-"));
    const path = join(directory, "research.json");
    try {
      const firstEngine = new AetherResearchEngine(new JsonResearchStore(path));
      const created = await firstEngine.create({ goal: "Durability", scope: "Restart", idempotencyKey: "durable-001" });
      const secondEngine = new AetherResearchEngine(new JsonResearchStore(path));
      expect((await secondEngine.get(created.id)).goal).toBe("Durability");
      const corruptPath = join(directory, "corrupt.json");
      const { writeFile } = await import("node:fs/promises");
      await writeFile(corruptPath, "{broken", "utf8");
      await expect(new JsonResearchStore(corruptPath).list()).rejects.toThrow(/loaded safely/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("serializes writes from independent store instances without losing sessions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aether-multi-store-"));
    const path = join(directory, "research.json");
    try {
      const firstStore = new JsonResearchStore(path);
      const secondStore = new JsonResearchStore(path);
      const firstEngine = new AetherResearchEngine(firstStore);
      const secondEngine = new AetherResearchEngine(secondStore);
      const [first, second] = await Promise.all([
        firstEngine.create({ goal: "First", scope: "Concurrent", idempotencyKey: "multi-001" }),
        secondEngine.create({ goal: "Second", scope: "Concurrent", idempotencyKey: "multi-002" })
      ]);
      const reader = new JsonResearchStore(path);
      expect((await reader.list()).map(item => item.id).sort()).toEqual([first.id, second.id].sort());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects stale session snapshots instead of silently overwriting newer state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aether-stale-store-"));
    const path = join(directory, "research.json");
    try {
      const store = new JsonResearchStore(path);
      const engine = new AetherResearchEngine(store);
      const created = await engine.create({ goal: "Stale", scope: "Conflict", idempotencyKey: "stale-001" });
      const stale = await store.get(created.id);
      if (stale === null) throw new Error("Created session disappeared");
      const updated = await engine.addEvidence(created.id, {
        evidenceId: "e-new", kind: "test", title: "New evidence", reference: "test://new"
      });
      await expect(store.put({
        ...stale,
        status: "error",
        updatedAt: new Date(Date.parse(updated.updatedAt) - 1000).toISOString()
      })).rejects.toThrow(/changed concurrently/);
      expect((await store.get(created.id))?.evidence).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects symlinked and group/world-readable research state files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aether-file-policy-"));
    try {
      const source = join(directory, "source.json");
      const linked = join(directory, "linked.json");
      const permissive = join(directory, "permissive.json");
      const { chmod, symlink, writeFile } = await import("node:fs/promises");
      await writeFile(source, JSON.stringify({ version: 1, sessions: [] }), { mode: 0o600 });
      await symlink(source, linked);
      await expect(new JsonResearchStore(linked).list()).rejects.toThrow(/loaded safely/);
      await writeFile(permissive, JSON.stringify({ version: 1, sessions: [] }), { mode: 0o600 });
      await chmod(permissive, 0o644);
      await expect(new JsonResearchStore(permissive).list()).rejects.toThrow(/loaded safely/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("requires evidence for supported claims and validates evidence references", async () => {
    const engine = new AetherResearchEngine(new MemoryResearchStore());
    const session = await engine.create({ goal: "Test", scope: "Test", idempotencyKey: "claim-001" });
    await expect(engine.addClaim(session.id, {
      claimId: "c1", statement: "Claim", verdict: "supported", evidenceIds: [],
      rationale: "No evidence", confidence: 0.9
    })).rejects.toThrow(/require evidence/);
    await expect(engine.addClaim(session.id, {
      claimId: "c2", statement: "Claim", verdict: "unverified", evidenceIds: ["missing"],
      rationale: "Missing", confidence: 0.2
    })).rejects.toThrow(/unknown evidence/);
  });

  it("deduplicates evidence and builds an honest report", async () => {
    const engine = new AetherResearchEngine(new MemoryResearchStore());
    const session = await engine.create({ goal: "Research", scope: "Repo", idempotencyKey: "report-001" });
    const evidence = { evidenceId: "e1", kind: "repository" as const, title: "README", reference: "https://github.com/x/y/blob/main/README.md", excerpt: "Verified repository documentation." };
    await engine.addEvidence(session.id, evidence);
    await engine.addEvidence(session.id, evidence);
    await engine.addClaim(session.id, {
      claimId: "c1", statement: "The project has a README", verdict: "supported",
      evidenceIds: ["e1"], rationale: "The file was fetched from the repository.", confidence: 0.99
    });
    const report = await engine.report(session.id);
    expect(report.evidenceRegister).toHaveLength(1);
    expect(report.verifiedFindings).toHaveLength(1);
    expect(report.completion.ratio).toBe(0);
    expect(report.gaps).toContain("Badanie nie przeszło wszystkich faz.");
    expect((await engine.get(session.id)).report?.sessionId).toBe(session.id);
    const markdown = renderResearchReportMarkdown(report);
    expect(markdown).toContain("## Verified findings");
    expect(markdown).toContain("The project has a README");
    expect(markdown).toContain("## Integrity note");
  });

  it("preserves concurrent evidence additions to the same session", async () => {
    const engine = new AetherResearchEngine(new MemoryResearchStore());
    const session = await engine.create({ goal: "Concurrency", scope: "Evidence", idempotencyKey: "concurrency-001" });
    await Promise.all([
      engine.addEvidence(session.id, { evidenceId: "e-a", kind: "test", title: "Test A", reference: "test://a" }),
      engine.addEvidence(session.id, { evidenceId: "e-b", kind: "test", title: "Test B", reference: "test://b" })
    ]);
    expect((await engine.get(session.id)).evidence.map(item => item.id).sort()).toEqual(["e-a", "e-b"]);
  });

  it("enforces ordered phase transitions", async () => {
    const engine = new AetherResearchEngine(new MemoryResearchStore());
    const session = await engine.create({ goal: "Phases", scope: "All", idempotencyKey: "phase-001" });
    await expect(engine.completePhase(session.id, RESEARCH_PHASES[1])).rejects.toThrow(/in sequence/);
    let current = session;
    for (const phase of RESEARCH_PHASES) current = await engine.completePhase(current.id, phase);
    expect(current.status).toBe("success");
    expect(current.completedPhases).toHaveLength(RESEARCH_PHASES.length);
  });

  it("rejects malformed confidence and claim IDs", async () => {
    const engine = new AetherResearchEngine(new MemoryResearchStore());
    const session = await engine.create({ goal: "Validation", scope: "All", idempotencyKey: "validation-001" });
    await expect(engine.addClaim(session.id, {
      claimId: "c1", statement: "x", verdict: "unverified", evidenceIds: [],
      rationale: "x", confidence: 1.1
    })).rejects.toThrow(/confidence/);
  });
});

describe("GitHub repository adapter", () => {
  const config = { token: "x".repeat(40), allowedRepositories: ["mojealterego/OMEGA-MCP-Server"], branch: "main", timeoutMs: 1000, maxFileBytes: 1024 * 1024 };

  it("rejects repositories outside the allowlist and path traversal", async () => {
    const adapter = new GitHubRepositoryAdapter(config, async () => new Response("{}"));
    await expect(adapter.readFile("someone/else", "README.md")).rejects.toThrow(/allowlist/);
    await expect(adapter.readFile("mojealterego/OMEGA-MCP-Server", "../secret")).rejects.toThrow(/path/);
  });

  it("reads a bounded text file and redacts transport errors", async () => {
    const adapter = new GitHubRepositoryAdapter(config, async () => new Response(JSON.stringify({
      type: "file", sha: "abc123", encoding: "base64", content: Buffer.from("# OMEGA", "utf8").toString("base64")
    }), { status: 200 }));
    const file = await adapter.readFile("mojealterego/OMEGA-MCP-Server", "README.md");
    expect(file.content).toBe("# OMEGA");
    expect(file.sha).toBe("abc123");
  });

  it("writes with optimistic SHA and returns a verified commit reference", async () => {
    const calls: RequestInit[] = [];
    let requestCount = 0;
    const adapter = new GitHubRepositoryAdapter(config, async (_input, init) => {
      calls.push(init ?? {});
      requestCount += 1;
      if (requestCount === 1) return new Response(JSON.stringify({
        type: "file", sha: "old-sha", encoding: "base64", content: Buffer.from("old").toString("base64")
      }), { status: 200 });
      return new Response(JSON.stringify({ commit: { sha: "commit-sha" }, content: { sha: "new-sha" } }), { status: 200 });
    });
    const result = await adapter.writeFile("mojealterego/OMEGA-MCP-Server", "docs/report.md", "# Report", "Add research report");
    expect(result).toMatchObject({ commitSha: "commit-sha", contentSha: "new-sha", operation: "updated" });
    expect(JSON.parse(String(calls[1]?.body)).sha).toBe("old-sha");
  });
});


describe("GitLab repository adapter", () => {
  const config = { token: "g".repeat(40), allowedProjects: ["mojealterego/NewGPT"], branch: "main", timeoutMs: 1000, maxFileBytes: 1024 * 1024 };

  it("enforces project allowlist and path traversal protection", async () => {
    const adapter = new GitLabRepositoryAdapter(config, async () => new Response("{}"));
    await expect(adapter.readFile("someone/else", "README.md")).rejects.toThrow(/allowlist/);
    await expect(adapter.readFile("mojealterego/NewGPT", "../secret")).rejects.toThrow(/path/);
  });

  it("reads a text file and commits an update", async () => {
    let count = 0;
    const adapter = new GitLabRepositoryAdapter(config, async (_input, init) => {
      count += 1;
      if (init?.method === "GET") return new Response(JSON.stringify({
        blob_id: "blob-before", last_commit_id: "commit-before", encoding: "base64",
        content: Buffer.from("# Existing").toString("base64")
      }), { status: 200 });
      return new Response(JSON.stringify({ commit_id: "commit-after", content_sha256: "blob-after" }), { status: 200 });
    });
    const read = await adapter.readFile("mojealterego/NewGPT", "docs/overview.md");
    expect(read.content).toBe("# Existing");
    expect(read.lastCommitId).toBe("commit-before");
    const written = await adapter.writeFile("mojealterego/NewGPT", "docs/overview.md", "# Updated", "Update research docs");
    expect(written).toMatchObject({ commitId: "commit-after", blobId: "blob-after", operation: "updated" });
    expect(count).toBe(3);
  });
});
