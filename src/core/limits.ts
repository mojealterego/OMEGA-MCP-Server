export const LIMITS = Object.freeze({
  idMax: 96,
  scopeMax: 96,
  payloadBytes: 256 * 1024,
  outputBytes: 1024 * 1024,
  minBudgetMs: 1,
  maxBudgetMs: 120000,
  maxRetries: 5
});

const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function validateToken(value: string, field: string, max = LIMITS.idMax): string {
  if (value.length < 1 || value.length > max || !SAFE_TOKEN.test(value)) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

export function validatePayloadBytes(value: string): number {
  const size = Buffer.byteLength(value, "utf8");
  if (size > LIMITS.payloadBytes) throw new Error("Payload exceeds 256 KiB UTF-8 limit");
  return size;
}

export function validateBudgetMs(value: number): number {
  if (!Number.isInteger(value) || value < LIMITS.minBudgetMs || value > LIMITS.maxBudgetMs) {
    throw new Error("Budget must be an integer from 1 to 120000 ms");
  }
  return value;
}

export function validateRetryCount(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > LIMITS.maxRetries) {
    throw new Error("Retry count must be an integer from 1 to 5");
  }
  return value;
}

export function validateOutputBytes(value: string): number {
  const size = Buffer.byteLength(value, "utf8");
  if (size > LIMITS.outputBytes) throw new Error("Output exceeds 1 MiB UTF-8 limit");
  return size;
}
