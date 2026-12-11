import { describe, expect, it } from "vitest";
import { MemoryTelemetry } from "./telemetry.js";

describe("telemetry", () => {
  it("stores only the explicitly supplied safe metric fields", () => {
    const sink = new MemoryTelemetry();
    sink.emit({ event: "tool_call", outcome: "success", durationMs: 12, queueDepth: 0 });
    expect(JSON.stringify(sink.events)).not.toContain("token");
    expect(sink.events[0]?.durationMs).toBe(12);
  });
});
