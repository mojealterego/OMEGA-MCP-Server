import { afterEach, describe, expect, it, vi } from "vitest";
import { parseClientCredentials } from "./clients.js";
import {
  createCredentialReplicationAck,
  createCredentialReplicationSnapshot,
  CredentialReplicationPublisher,
  HttpCredentialReplicationTransport,
  verifyCredentialReplicationAck,
  verifyCredentialReplicationSnapshot,
  type CredentialReplicationIdentity,
  type CredentialReplicationPeer,
  type CredentialReplicationSnapshot
} from "./replication.js";

const authoritySecret = "omega-edge-pairwise-replication-secret-at-least-32";
const tokenA = "omega-replication-admin-token-with-at-least-32-chars";
const tokenB = "omega-replication-reader-token-with-at-least-32-chars";
const now = Math.floor(Date.now() / 1000);

function credentials() {
  return parseClientCredentials(JSON.stringify([
    {
      clientId: "authority-admin",
      token: tokenA,
      scopes: ["system.health", "credentials.manage"],
      expiresAt: now + 3600,
      maxConcurrentRequests: 4,
      maxRequestsPerMinute: 120
    },
    {
      clientId: "reader",
      token: tokenB,
      scopes: ["system.health", "runtime.read"],
      expiresAt: now + 3600,
      maxConcurrentRequests: 2,
      maxRequestsPerMinute: 60
    }
  ]), now);
}

const identity: CredentialReplicationIdentity = {
  clusterId: "omega-production",
  nodeId: "edge-01",
  authorityNodeId: "vps-authority",
  authorityEpoch: 0,
  leaseSeconds: 45
};

const peer: CredentialReplicationPeer = {
  nodeId: "edge-01",
  url: "https://edge.example/internal/credentials/replicate",
  secret: authoritySecret
};

function createSnapshot(overrides: Partial<{
  clusterId: string;
  authorityNodeId: string;
  targetNodeId: string;
  generation: number;
  leaseSeconds: number;
}> = {}): CredentialReplicationSnapshot {
  return createCredentialReplicationSnapshot({
    clusterId: overrides.clusterId ?? identity.clusterId,
    authorityNodeId: overrides.authorityNodeId ?? identity.authorityNodeId,
    authorityEpoch: identity.authorityEpoch,
    targetNodeId: overrides.targetNodeId ?? identity.nodeId,
    generation: overrides.generation ?? 7,
    credentials: credentials(),
    leaseSeconds: overrides.leaseSeconds ?? identity.leaseSeconds
  }, authoritySecret, now);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("credential replication protocol", () => {
  it("signs a digest-only full snapshot and verifies its target and lease", () => {
    const snapshot = createSnapshot();
    const verified = verifyCredentialReplicationSnapshot(snapshot, identity, authoritySecret, now);

    expect(verified.generation).toBe(7);
    expect(verified.targetNodeId).toBe("edge-01");
    expect(verified.credentials).toHaveLength(2);
    expect(JSON.stringify(verified)).not.toContain(tokenA);
    expect(JSON.stringify(verified)).not.toContain(tokenB);
    expect(verified.credentials.every(item => item.scopes.includes("mcp.invoke"))).toBe(true);
  });

  it("rejects a snapshot for a different cluster, authority or target node", () => {
    expect(() => verifyCredentialReplicationSnapshot(
      createSnapshot({ clusterId: "omega-staging" }), identity, authoritySecret, now
    )).toThrow(/cluster or authority mismatch/);
    expect(() => verifyCredentialReplicationSnapshot(
      createSnapshot({ authorityNodeId: "unexpected-leader" }), identity, authoritySecret, now
    )).toThrow(/cluster or authority mismatch/);
    expect(() => verifyCredentialReplicationSnapshot(
      createSnapshot({ targetNodeId: "edge-02" }), identity, authoritySecret, now
    )).toThrow(/target mismatch/);
  });

  it("rejects tampered payloads and signatures from another replica key", () => {
    const snapshot = createSnapshot();
    expect(() => verifyCredentialReplicationSnapshot({
      ...snapshot,
      generation: snapshot.generation + 1
    }, identity, authoritySecret, now)).toThrow(/signature is invalid/);
    expect(() => verifyCredentialReplicationSnapshot(
      snapshot, identity, "different-replica-secret-that-is-long-enough", now
    )).toThrow(/signature is invalid/);
  });

  it("rejects expired, future-dated and overlong replication leases", () => {
    const snapshot = createSnapshot();
    expect(() => verifyCredentialReplicationSnapshot(
      snapshot, identity, authoritySecret, now + 46
    )).toThrow(/expired/);
    expect(() => verifyCredentialReplicationSnapshot(
      createSnapshot(), identity, authoritySecret, now - 60
    )).toThrow(/from the future/);
    expect(() => verifyCredentialReplicationSnapshot(
      createSnapshot({ leaseSeconds: 120 }), identity, authoritySecret, now
    )).toThrow(/lease duration/);
  });

  it("signs acknowledgements and binds them to the expected peer and generation", () => {
    const ack = createCredentialReplicationAck({
      clusterId: identity.clusterId,
      nodeId: peer.nodeId,
      authorityNodeId: identity.authorityNodeId,
      authorityEpoch: identity.authorityEpoch,
      generation: 7,
      status: "applied"
    }, peer.secret, now);

    expect(verifyCredentialReplicationAck(
      ack, peer, identity, 7, now
    ).status).toBe("applied");

    expect(() => verifyCredentialReplicationAck(
      ack, { ...peer, nodeId: "edge-02" }, identity, 7, now
    )).toThrow(/acknowledgement failed verification/);

    expect(() => verifyCredentialReplicationAck(
      ack, peer, identity, 8, now
    )).toThrow(/acknowledgement failed verification/);
  });

  it("rejects a snapshot and acknowledgement from a fenced authority epoch", () => {
    const oldSnapshot = createSnapshot();
    const nextIdentity = { ...identity, authorityEpoch: identity.authorityEpoch + 1 };
    expect(() => verifyCredentialReplicationSnapshot(
      oldSnapshot, nextIdentity, authoritySecret, now
    )).toThrow(/epoch mismatch/);

    const oldAck = createCredentialReplicationAck({
      clusterId: identity.clusterId,
      nodeId: peer.nodeId,
      authorityNodeId: identity.authorityNodeId,
      authorityEpoch: identity.authorityEpoch,
      generation: 7,
      status: "applied"
    }, peer.secret, now);
    expect(() => verifyCredentialReplicationAck(
      oldAck, peer, nextIdentity, 7, now
    )).toThrow(/acknowledgement failed verification/);
  });

  it("resynchronizes a newer generation after an in-flight publish", async () => {
    let firstStartedResolve: (() => void) | undefined;
    let secondStartedResolve: ((generation: number) => void) | undefined;
    const firstStarted = new Promise<void>(resolve => { firstStartedResolve = resolve; });
    const secondStarted = new Promise<number>(resolve => { secondStartedResolve = resolve; });
    let releaseFirst: (() => void) | undefined;
    let generation = 7;

    const publisher = new CredentialReplicationPublisher(
      {
        clusterId: identity.clusterId,
        nodeId: identity.authorityNodeId,
        authorityNodeId: identity.authorityNodeId,
      authorityEpoch: identity.authorityEpoch,
        leaseSeconds: identity.leaseSeconds
      },
      [peer],
      {
        getReplicationSnapshot: () => ({ generation, credentials: credentials() })
      },
      {
        send: async (_url, snapshot) => {
          if (snapshot.generation === 7) {
            firstStartedResolve?.();
            await new Promise<void>(resolve => { releaseFirst = resolve; });
          } else {
            secondStartedResolve?.(snapshot.generation);
          }
          return createCredentialReplicationAck({
            clusterId: identity.clusterId,
            nodeId: peer.nodeId,
            authorityNodeId: identity.authorityNodeId,
      authorityEpoch: identity.authorityEpoch,
            generation: snapshot.generation,
            status: "applied"
          }, peer.secret);
        }
      }
    );

    publisher.start();
    await firstStarted;
    generation = 8;
    const overlapping = await publisher.syncNow();
    expect(overlapping.peers).toEqual([{ nodeId: peer.nodeId, status: "pending" }]);

    releaseFirst?.();
    await expect(secondStarted).resolves.toBe(8);
    publisher.stop();
  });

  it("bounds declared ACK Content-Length before reading the response body", async () => {
    const transport = new HttpCredentialReplicationTransport();
    const response = new Response("x".repeat(9000), {
      status: 200,
      headers: { "content-length": "9000" }
    });
    vi.stubGlobal("fetch", vi.fn(async () => response));

    await expect(transport.send(
      peer.url,
      createSnapshot(),
      new AbortController().signal
    )).rejects.toThrow(/exceeds size limit/);
  });

  it("bounds streamed ACK bodies when Content-Length is absent", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(9000));
      },
      cancel() {
        cancelled = true;
      }
    });
    const response = new Response(body, { status: 200 });
    vi.stubGlobal("fetch", vi.fn(async () => response));

    await expect(new HttpCredentialReplicationTransport().send(
      peer.url,
      createSnapshot(),
      new AbortController().signal
    )).rejects.toThrow(/exceeds size limit/);
    expect(cancelled).toBe(true);
  });

  it("clears consecutive failures after a replica recovers", async () => {
    let attempts = 0;
    const publisher = new CredentialReplicationPublisher(
      {
        clusterId: identity.clusterId,
        nodeId: identity.authorityNodeId,
        authorityNodeId: identity.authorityNodeId,
      authorityEpoch: identity.authorityEpoch,
        leaseSeconds: identity.leaseSeconds
      },
      [peer],
      {
        getReplicationSnapshot: () => ({ generation: 9, credentials: credentials() })
      },
      {
        send: async (_url, snapshot) => {
          attempts += 1;
          if (attempts === 1) throw new Error("simulated temporary partition");
          return createCredentialReplicationAck({
            clusterId: identity.clusterId,
            nodeId: peer.nodeId,
            authorityNodeId: identity.authorityNodeId,
      authorityEpoch: identity.authorityEpoch,
            generation: snapshot.generation,
            status: "applied"
          }, peer.secret);
        }
      }
    );

    const failed = await publisher.syncNow();
    expect(failed.peers).toEqual([{ nodeId: peer.nodeId, status: "pending" }]);
    expect(publisher.getStatus().peers[0]).toEqual(expect.objectContaining({
      status: "pending",
      lastAttemptGeneration: 9,
      consecutiveFailures: 1
    }));

    const recovered = await publisher.syncNow();
    expect(recovered.peers).toEqual([{ nodeId: peer.nodeId, status: "synced" }]);
    expect(publisher.getStatus().peers[0]).toEqual(expect.objectContaining({
      status: "synced",
      lastAttemptGeneration: 9,
      lastGeneration: 9,
      consecutiveFailures: 0
    }));
    expect(attempts).toBe(2);
    publisher.stop();
  });

  it("publishes the authority snapshot and reports unreachable replicas without leaking secrets", async () => {
    const peers: readonly CredentialReplicationPeer[] = [
      peer,
      {
        nodeId: "edge-02",
        url: "https://edge-02.example/internal/credentials/replicate",
        secret: "second-edge-pairwise-secret-that-is-at-least-32"
      }
    ];
    const sent: CredentialReplicationSnapshot[] = [];
    const publisher = new CredentialReplicationPublisher(
      {
        clusterId: identity.clusterId,
        nodeId: identity.authorityNodeId,
        authorityNodeId: identity.authorityNodeId,
      authorityEpoch: identity.authorityEpoch,
        leaseSeconds: identity.leaseSeconds
      },
      peers,
      {
        getReplicationSnapshot: () => ({ generation: 7, credentials: credentials() })
      },
      {
        send: async (url, snapshot) => {
          sent.push(snapshot);
          if (url.includes("edge-02")) throw new Error("simulated network partition");
          return createCredentialReplicationAck({
            clusterId: identity.clusterId,
            nodeId: peer.nodeId,
            authorityNodeId: identity.authorityNodeId,
      authorityEpoch: identity.authorityEpoch,
            generation: snapshot.generation,
            status: "applied"
          }, peer.secret);
        }
      }
    );

    const initialHealth = publisher.getStatus();
    expect(initialHealth.configuredPeers).toBe(2);
    expect(initialHealth.syncedPeers).toBe(0);
    expect(initialHealth.pendingPeers).toBe(2);
    expect(initialHealth.peers.every(item => item.status === "never_synced")).toBe(true);

    const result = await publisher.syncNow();
    expect(result.generation).toBe(7);
    expect(result.peers).toEqual([
      { nodeId: "edge-01", status: "synced" },
      { nodeId: "edge-02", status: "pending" }
    ]);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain(authoritySecret);

    const health = publisher.getStatus();
    expect(health.running).toBe(false);
    expect(health.latestGeneration).toBe(7);
    expect(health.authorityNodeId).toBe(identity.authorityNodeId);
    expect(health.authorityEpoch).toBe(identity.authorityEpoch);
    expect(health.configuredPeers).toBe(2);
    expect(health.syncedPeers).toBe(1);
    expect(health.pendingPeers).toBe(1);
    expect(health.lastSyncAtMs).toBeDefined();
    expect(health.lastDurationMs).toBeDefined();
    expect(health.peers).toEqual([
      expect.objectContaining({
        nodeId: "edge-01",
        status: "synced",
        lastAttemptGeneration: 7,
        lastGeneration: 7,
        consecutiveFailures: 0
      }),
      expect.objectContaining({
        nodeId: "edge-02",
        status: "pending",
        lastAttemptGeneration: 7,
        consecutiveFailures: 1
      })
    ]);
    expect(JSON.stringify(health)).not.toContain(authoritySecret);
    expect(JSON.stringify(health)).not.toContain(peer.url);
    expect(JSON.stringify(health)).not.toContain("edge-02.example");
    publisher.stop();
  });
});
