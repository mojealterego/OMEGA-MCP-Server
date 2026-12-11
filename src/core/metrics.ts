export type RequestMetricOutcome = "success" | "rejected" | "error" | "aborted";

export interface RuntimeMetricsSnapshot {
  readonly totalRequests: number;
  readonly inFlight: number;
  readonly sampleCount: number;
  readonly sampleCapacity: number;
  readonly outcomes: Readonly<Record<RequestMetricOutcome, number>>;
  readonly latencyMs: {
    readonly mean: number | null;
    readonly p50: number | null;
    readonly p95: number | null;
    readonly p99: number | null;
    readonly max: number | null;
  };
}

export class BoundedRuntimeMetrics {
  private readonly samples: Float64Array;
  private sampleCursor = 0;
  private sampleCount = 0;
  private totalRequests = 0;
  private inFlight = 0;
  private readonly outcomeCounts: Record<RequestMetricOutcome, number> = {
    success: 0,
    rejected: 0,
    error: 0,
    aborted: 0
  };

  constructor(sampleCapacity = 2048) {
    if (!Number.isSafeInteger(sampleCapacity) || sampleCapacity < 32 || sampleCapacity > 65_536) {
      throw new Error("Runtime metric sample capacity must be an integer from 32 to 65536");
    }
    this.samples = new Float64Array(sampleCapacity);
  }

  begin(): (outcome: RequestMetricOutcome) => void {
    this.inFlight += 1;
    const startedAt = performance.now();
    let completed = false;

    return (outcome: RequestMetricOutcome): void => {
      if (completed) return;
      completed = true;
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.record(performance.now() - startedAt, outcome);
    };
  }

  record(durationMs: number, outcome: RequestMetricOutcome): void {
    if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > Number.MAX_SAFE_INTEGER) {
      throw new Error("Runtime metric duration must be a finite non-negative number");
    }
    if (!Object.hasOwn(this.outcomeCounts, outcome)) {
      throw new Error("Unsupported runtime metric outcome");
    }

    this.samples[this.sampleCursor] = durationMs;
    this.sampleCursor = (this.sampleCursor + 1) % this.samples.length;
    this.sampleCount = Math.min(this.sampleCount + 1, this.samples.length);
    this.totalRequests += 1;
    this.outcomeCounts[outcome] += 1;
  }

  snapshot(): RuntimeMetricsSnapshot {
    const orderedSamples = Array.from(this.samples.slice(0, this.sampleCount)).sort((a, b) => a - b);
    const sampleCount = orderedSamples.length;
    const sum = orderedSamples.reduce((total, sample) => total + sample, 0);
    const quantile = (quantileValue: number): number | null => {
      if (sampleCount === 0) return null;
      const index = Math.max(0, Math.ceil(quantileValue * sampleCount) - 1);
      return roundMetric(orderedSamples[index] ?? 0);
    };

    return Object.freeze({
      totalRequests: this.totalRequests,
      inFlight: this.inFlight,
      sampleCount,
      sampleCapacity: this.samples.length,
      outcomes: Object.freeze({ ...this.outcomeCounts }),
      latencyMs: Object.freeze({
        mean: sampleCount === 0 ? null : roundMetric(sum / sampleCount),
        p50: quantile(0.50),
        p95: quantile(0.95),
        p99: quantile(0.99),
        max: sampleCount === 0 ? null : roundMetric(orderedSamples[sampleCount - 1] ?? 0)
      })
    });
  }
}

function roundMetric(value: number): number {
  return Math.round(value * 100) / 100;
}

export const runtimeMetrics = new BoundedRuntimeMetrics();
