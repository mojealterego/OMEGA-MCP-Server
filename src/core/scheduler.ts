export class QueueFullError extends Error {
  constructor() { super("OMEGA scheduler queue is full"); this.name = "QueueFullError"; }
}
export class DeadlineExceededError extends Error {
  constructor() { super("Work deadline exceeded"); this.name = "DeadlineExceededError"; }
}

export interface ScheduleOptions {
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
  readonly serialKey?: string;
}
export interface SchedulerStats {
  readonly active: number;
  readonly queued: number;
  readonly completed: number;
  readonly rejected: number;
}
type ScheduledWork<T> = (signal: AbortSignal) => Promise<T>;

interface Job<T> {
  readonly run: ScheduledWork<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
  readonly deadlineAt: number;
  readonly signal?: AbortSignal;
  readonly serialKey?: string;
  abortListener?: () => void;
}

export class BoundedScheduler {
  private readonly queue: Job<unknown>[] = [];
  private readonly activeKeys = new Set<string>();
  private active = 0;
  private completed = 0;
  private rejected = 0;

  constructor(private readonly maxConcurrent: number, private readonly maxQueue: number) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 ||
        !Number.isInteger(maxQueue) || maxQueue < 1) throw new Error("Invalid scheduler bounds");
  }

  get stats(): SchedulerStats {
    return Object.freeze({ active: this.active, queued: this.queue.length,
      completed: this.completed, rejected: this.rejected });
  }

  schedule<T>(run: ScheduledWork<T>, options: ScheduleOptions): Promise<T> {
    if (!Number.isFinite(options.deadlineMs) || options.deadlineMs <= 0) {
      return Promise.reject(new Error("deadlineMs must be positive"));
    }
    if (options.signal?.aborted) return Promise.reject(options.signal.reason ?? new Error("Aborted"));
    if (this.queue.length >= this.maxQueue && this.active >= this.maxConcurrent) {
      this.rejected++;
      return Promise.reject(new QueueFullError());
    }
    return new Promise<T>((resolve, reject) => {
      const job: Job<T> = {
        run, resolve, reject, deadlineAt: Date.now() + options.deadlineMs,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.serialKey ? { serialKey: options.serialKey } : {})
      };
      if (job.signal) {
        job.abortListener = () => {
          const index = this.queue.indexOf(job as Job<unknown>);
          if (index >= 0) {
            this.queue.splice(index, 1);
            job.signal?.removeEventListener("abort", job.abortListener!);
            reject(job.signal?.reason ?? new Error("Aborted"));
            this.pump();
          }
        };
        job.signal.addEventListener("abort", job.abortListener, { once: true });
      }
      this.queue.push(job as Job<unknown>);
      this.pump();
    });
  }

  private pump(): void {
    while (this.active < this.maxConcurrent) {
      const index = this.queue.findIndex(job =>
        (!job.serialKey || !this.activeKeys.has(job.serialKey)));
      if (index < 0) return;
      const job = this.queue.splice(index, 1)[0];
      if (!job) return;
      if (job.abortListener) job.signal?.removeEventListener("abort", job.abortListener);
      if (job.signal?.aborted) {
        job.reject(job.signal.reason ?? new Error("Aborted"));
        continue;
      }
      if (Date.now() >= job.deadlineAt) {
        job.reject(new DeadlineExceededError());
        continue;
      }
      if (job.serialKey) this.activeKeys.add(job.serialKey);
      this.active++;
      void this.execute(job);
    }
  }

  private async execute(job: Job<unknown>): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectInterruption!: (reason: unknown) => void;
    let interrupted = false;
    const interruption = new Promise<never>((_, reject) => { rejectInterruption = reject; });
    const interrupt = (reason: unknown): void => {
      if (interrupted) return;
      interrupted = true;
      controller.abort(reason);
      rejectInterruption(reason);
    };
    const externalAbort = (): void => interrupt(job.signal?.reason ?? new Error("Aborted"));
    if (job.signal) job.signal.addEventListener("abort", externalAbort, { once: true });
    const remaining = Math.max(1, job.deadlineAt - Date.now());
    timer = setTimeout(() => interrupt(new DeadlineExceededError()), remaining);

    // Keep the worker slot and serial key until the underlying operation actually settles.
    // The caller may receive a deadline/cancellation immediately, but a non-cooperative
    // adapter must never overlap a later mutation against the same device/resource.
    const work = Promise.resolve().then(() => job.run(controller.signal));
    void work.catch(() => undefined);
    try {
      const value = await Promise.race([work, interruption]);
      job.resolve(value);
      this.completed++;
    } catch (error) {
      job.reject(error);
      if (interrupted) await work.catch(() => undefined);
    } finally {
      if (timer) clearTimeout(timer);
      if (job.signal) job.signal.removeEventListener("abort", externalAbort);
      if (job.serialKey) this.activeKeys.delete(job.serialKey);
      this.active--;
      this.pump();
    }
  }
}
