export interface TelemetryEvent {
  readonly event: string;
  readonly outcome: "success" | "error" | "rejected";
  readonly durationMs?: number;
  readonly queueDepth?: number;
}

export interface TelemetrySink {
  emit(event: TelemetryEvent): void;
}

export class StderrTelemetry implements TelemetrySink {
  emit(event: TelemetryEvent): void {
    const safe: Record<string, string | number> = {
      event: event.event.slice(0, 64),
      outcome: event.outcome
    };
    if (event.durationMs !== undefined && Number.isFinite(event.durationMs)) {
      safe.duration_ms = Math.max(0, Math.round(event.durationMs));
    }
    if (event.queueDepth !== undefined && Number.isInteger(event.queueDepth)) {
      safe.queue_depth = Math.max(0, event.queueDepth);
    }
    process.stderr.write(JSON.stringify(safe) + "\n");
  }
}

export class MemoryTelemetry implements TelemetrySink {
  readonly events: TelemetryEvent[] = [];
  emit(event: TelemetryEvent): void { this.events.push(Object.freeze({ ...event })); }
}
