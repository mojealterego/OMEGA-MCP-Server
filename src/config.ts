export interface RuntimeConfig {
  readonly maxConcurrent: number;
  readonly maxQueue: number;
  readonly defaultDeadlineMs: number;
  readonly maxDeadlineMs: number;
  readonly cacheTtlMs: number;
  readonly cacheMaxEntries: number;
}

function integerEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`Invalid integer configuration: ${name}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Configuration out of range: ${name}`);
  }
  return value;
}

export function loadConfig(): RuntimeConfig {
  return Object.freeze({
    maxConcurrent: integerEnv("OMEGA_MAX_CONCURRENT", 8, 1, 128),
    maxQueue: integerEnv("OMEGA_MAX_QUEUE", 256, 1, 10000),
    defaultDeadlineMs: integerEnv("OMEGA_DEFAULT_DEADLINE_MS", 10000, 1, 120000),
    maxDeadlineMs: integerEnv("OMEGA_MAX_DEADLINE_MS", 120000, 1, 120000),
    cacheTtlMs: integerEnv("OMEGA_CACHE_TTL_MS", 15000, 0, 3600000),
    cacheMaxEntries: integerEnv("OMEGA_CACHE_MAX_ENTRIES", 512, 1, 100000)
  });
}
