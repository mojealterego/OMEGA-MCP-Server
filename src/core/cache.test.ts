import { describe, expect, it } from "vitest";
import { ReadThroughCache } from "./cache.js";

describe("ReadThroughCache", () => {
  const context = { operation: "repo.read", canonicalArgs: "{\"path\":\"README.md\"}",
    authScope: "read-only", sourceRevision: "abc123" };
  it("isolates cache entries by revision and authorization scope", () => {
    const cache = new ReadThroughCache<string>(10000, 4);
    cache.set(context, "v1");
    expect(cache.get(context)).toBe("v1");
    expect(cache.get({ ...context, sourceRevision: "def456" })).toBeUndefined();
    expect(cache.get({ ...context, authScope: "admin" })).toBeUndefined();
  });
  it("evicts least recently used entries at the configured bound", () => {
    const cache = new ReadThroughCache<number>(10000, 1);
    cache.set(context, 1);
    cache.set({ ...context, operation: "repo.stat" }, 2);
    expect(cache.size).toBe(1);
    expect(cache.get(context)).toBeUndefined();
  });
});
