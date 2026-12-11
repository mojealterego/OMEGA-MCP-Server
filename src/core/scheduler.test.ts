import { describe, expect, it } from "vitest";
import { BoundedScheduler, DeadlineExceededError, QueueFullError } from "./scheduler.js";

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

  it("signals a deadline but retains the serial lock until a non-cooperative task settles", async () => {
    const scheduler = new BoundedScheduler(2, 4);
    let finish!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const began = new Promise<void>(resolve => { started = resolve; });
    const first = scheduler.schedule(async () => {
      started();
      await gate;
      return "late";
    }, { deadlineMs: 25, serialKey: "device:s24" });
    await began;
    await expect(first).rejects.toBeInstanceOf(DeadlineExceededError);
    expect(scheduler.stats.active).toBe(1);
    let secondStarted = false;
    const second = scheduler.schedule(async () => {
      secondStarted = true;
      return "next";
    }, { deadlineMs: 1000, serialKey: "device:s24" });
    await Promise.resolve();
    expect(secondStarted).toBe(false);
    finish();
    await expect(second).resolves.toBe("next");
  });

  it("propagates external cancellation to cooperative work", async () => {
    const scheduler = new BoundedScheduler(1, 2);
    const controller = new AbortController();
    const task = scheduler.schedule(async signal => new Promise<string>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      setTimeout(() => resolve("finished"), 100);
    }), { deadlineMs: 1000, signal: controller.signal });
    controller.abort(new Error("operator cancelled"));
    await expect(task).rejects.toThrow("operator cancelled");
  });
});
