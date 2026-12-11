import { createHash } from "node:crypto";

export interface CacheContext {
  readonly operation: string;
  readonly canonicalArgs: string;
  readonly authScope: string;
  readonly sourceRevision: string;
}
interface Entry<T> { readonly value: T; readonly expiresAt: number; }

export class ReadThroughCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  constructor(private readonly ttlMs: number, private readonly maxEntries: number) {
    if (ttlMs < 0 || maxEntries < 1) throw new Error("Invalid cache bounds");
  }

  key(context: CacheContext): string {
    return createHash("sha256").update(JSON.stringify([
      context.operation, context.canonicalArgs, context.authScope, context.sourceRevision
    ])).digest("hex");
  }

  get(context: CacheContext): T | undefined {
    const key = this.key(context);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) { this.entries.delete(key); return undefined; }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(context: CacheContext, value: T): void {
    if (this.ttlMs === 0) return;
    const key = this.key(context);
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void { this.entries.clear(); }
  get size(): number { return this.entries.size; }
}
