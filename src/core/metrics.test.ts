import { describe, expect, it } from "vitest";
import { BoundedRuntimeMetrics } from "./metrics.js";

describe("bounded runtime metrics", () => {
  it("calculates deterministic percentile and outcome snapshots", () => {
    const metrics = new BoundedRuntimeMetrics(32);
    metrics.record(1, "success");
    metrics.record(2, "success");
    metrics.record(3, "rejected");
    metrics.record(4, "error");
    metrics.record(5, "aborted");

    expect(metrics.snapshot()).toMatchObject({
      totalRequests: 5,
      inFlight: 0,
      sampleCount: 5,
      outcomes: { success: 2, rejected: 1, error: 1, aborted: 1 },
      latencyMs: { mean: 3, p50: 3, p95: 5, p99: 5, max: 5 }
    });
  });

  it("keeps memory bounded and uses the latest samples for latency percentiles", () => {
    const metrics = new BoundedRuntimeMetrics(32);
    for (let duration = 1; duration <= 100; duration += 1) {
      metrics.record(duration, "success");
    }

    expect(metrics.snapshot()).toMatchObject({
      totalRequests: 100,
      sampleCount: 32,
      sampleCapacity: 32,
      latencyMs: { p50: 84, p95: 99, p99: 100, max: 100 }
    });
  });

  it("tracks active requests and releases a request exactly once", () => {
    const metrics = new BoundedRuntimeMetrics(32);
    const finish = metrics.begin();
    expect(metrics.snapshot().inFlight).toBe(1);
    finish("success");
    finish("error");

    expect(metrics.snapshot()).toMatchObject({
      totalRequests: 1,
      inFlight: 0,
      outcomes: { success: 1, rejected: 0, error: 0, aborted: 0 }
    });
  });

  it("rejects unbounded capacities and invalid samples", () => {
    expect(() => new BoundedRuntimeMetrics(31)).toThrow(/capacity/);
    expect(() => new BoundedRuntimeMetrics(65_537)).toThrow(/capacity/);
    const metrics = new BoundedRuntimeMetrics();
    expect(() => metrics.record(-1, "success")).toThrow(/duration/);
    expect(() => metrics.record(Number.NaN, "success")).toThrow(/duration/);
  });
});
