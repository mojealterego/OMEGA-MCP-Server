import { describe, expect, it } from "vitest";
import { validateBudgetMs, validateOutputBytes, validatePayloadBytes, validateRetryCount, validateToken } from "./limits.js";

describe("OMEGA workload limits", () => {
  it("accepts bounded ASCII tokens and rejects injection characters", () => {
    expect(validateToken("workload:alpha_1", "id")).toBe("workload:alpha_1");
    expect(() => validateToken("../secret", "id")).toThrow();
  });
  it("enforces UTF-8 byte limits rather than character counts", () => {
    expect(validatePayloadBytes("ą")).toBe(2);
    expect(() => validatePayloadBytes("x".repeat(256 * 1024 + 1))).toThrow();
    expect(() => validateOutputBytes("x".repeat(1024 * 1024 + 1))).toThrow();
  });
  it("bounds budgets and retries", () => {
    expect(validateBudgetMs(120000)).toBe(120000);
    expect(() => validateBudgetMs(0)).toThrow();
    expect(validateRetryCount(5)).toBe(5);
    expect(() => validateRetryCount(6)).toThrow();
  });
});
