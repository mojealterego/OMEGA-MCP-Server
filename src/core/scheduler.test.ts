import { describe, expect, it } from "vitest";
import { BoundedScheduler, QueueFullError } from "./scheduler.js";

describe("BoundedScheduler", () => {
  it("runs work and records completion", async () => {
    const scheduler = new BoundedScheduler(2, 4);
    const result = await scheduler.schedule(async () => 42, { deadlineMs: 1000 });
    expect(result).toBe(42);
    expect(scheduler.stats.completed).toBe(1);
  });
  it("serializes mutations sharing a key", async () => {
    const scheduler = new BoundedScheduler(2, 4);
    let active = 0;
    let peak = 0;
    const task = () => scheduler.schedule(async () => {
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
    }, { deadlineMs: 1000, serialKey: "device:s24" });
    await Promise.all([task(), task(), task()]);
    expect(peak).toBe(1);
  });
  it("rejects queue overflow", async () => {
    const scheduler = new BoundedScheduler(1, 1);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = scheduler.schedule(async () => gate, { deadlineMs: 1000 });
    const second = scheduler.schedule(async () => 2, { deadlineMs: 1000 });
    await expect(scheduler.schedule(async () => 3, { deadlineMs: 1000 })).rejects.toBeInstanceOf(QueueFullError);
    release();
    await Promise.all([first, second]);
  });
});
