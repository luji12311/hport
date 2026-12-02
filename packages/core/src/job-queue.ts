import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { CoreStore, JobRecord, JobStatus } from "./types.js";

export interface JobContext {
  signal: AbortSignal;
  setProgress(progress: number, message?: string): void;
}

export type JobHandler<T = unknown> = (job: JobRecord<T>, context: JobContext) => Promise<unknown>;

export class JobQueue {
  private readonly emitter = new EventEmitter();
  private readonly controllers = new Map<string, AbortController>();
  private readonly handlers = new Map<string, JobHandler>();
  private pumping = false;
  private closed = false;

  constructor(
    private readonly store: CoreStore,
    private readonly concurrency = 4,
  ) {}

  async enqueue<T>(input: { type: string; payload: T; handler: JobHandler<T>; maxAttempts?: number; id?: string }): Promise<JobRecord<T>> {
    if (this.closed) throw new Error("job queue is closed");
    const now = new Date().toISOString();
    const job: JobRecord<T> = {
      id: input.id ?? randomUUID(),
      type: input.type,
      status: "queued",
      payload: input.payload,
      progress: 0,
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 1,
      createdAt: now,
      updatedAt: now,
    };
    this.handlers.set(job.id, input.handler as JobHandler);
    await this.store.saveJob(job);
    this.emitter.emit("change", job);
    void this.pump();
    return job;
  }

  async recoverOrphaned(): Promise<JobRecord[]> {
    const pending = [
      ...(await this.store.listJobs({ status: "queued", limit: 10_000 })),
      ...(await this.store.listJobs({ status: "running", limit: 10_000 })),
    ];
    const recovered: JobRecord[] = [];
    for (const job of pending) {
      if (this.handlers.has(job.id)) continue;
      const failed: JobRecord = {
        ...job,
        status: "failed",
        error: { message: "Job handler was unavailable after restart", code: "WORKER_RESTARTED" },
        updatedAt: new Date().toISOString(),
      };
      await this.store.saveJob(failed);
      this.emitter.emit("change", failed);
      recovered.push(failed);
    }
    return recovered;
  }

  get<T = unknown>(id: string): Promise<JobRecord<T> | undefined> {
    return this.store.getJob<T>(id);
  }

  list(filter: { status?: JobStatus; type?: string; limit?: number } = {}): Promise<JobRecord[]> {
    return this.store.listJobs(filter);
  }

  async wait(id: string): Promise<JobRecord> {
    const existing = await this.store.getJob(id);
    if (!existing) throw new Error(`job ${id} was not found`);
    if (isFinished(existing.status)) return existing;
    return new Promise<JobRecord>((resolve, reject) => {
      const onChange = (job: JobRecord) => {
        if (job.id !== id || !isFinished(job.status)) return;
        this.emitter.off("change", onChange);
        if (job.status === "failed") reject(new Error(job.error?.message ?? "job failed"));
        else resolve(job);
      };
      this.emitter.on("change", onChange);
    });
  }

  async cancel(id: string): Promise<JobRecord | undefined> {
    this.controllers.get(id)?.abort();
    const job = await this.store.getJob(id);
    if (!job || isFinished(job.status)) return job;
    const cancelled: JobRecord = { ...job, status: "cancelled", updatedAt: new Date().toISOString() };
    await this.store.saveJob(cancelled);
    this.emitter.emit("change", cancelled);
    return cancelled;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.emitter.removeAllListeners();
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      while (!this.closed) {
        const running = (await this.store.listJobs({ status: "running" })).length;
        if (running >= this.concurrency) break;
        const queued = (await this.store.listJobs({ status: "queued", limit: this.concurrency - running }))[0];
        if (!queued) break;
        await this.run(queued.id);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async run(id: string): Promise<void> {
    const handler = this.handlers.get(id);
    const job = await this.store.getJob(id);
    if (!handler || !job || job.status !== "queued") return;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const attempts = job.attempts + 1;
    let current: JobRecord = { ...job, status: "running", attempts, updatedAt: new Date().toISOString() };
    await this.store.saveJob(current);
    this.emitter.emit("change", current);
    try {
      const result = await handler(current, {
        signal: controller.signal,
        setProgress: (progress, message) => {
          if (controller.signal.aborted) return;
          current = { ...current, progress: Math.max(0, Math.min(1, progress)), updatedAt: new Date().toISOString(), result: message ? { message } : current.result };
          void this.store.saveJob(current).then(async () => {
            const latest = await this.store.getJob(id);
            if (latest?.status === "cancelled") {
              await this.store.saveJob(latest);
              this.emitter.emit("change", latest);
            } else {
              this.emitter.emit("change", current);
            }
          });
        },
      });
      current = { ...current, status: "completed", progress: 1, result, updatedAt: new Date().toISOString() };
    } catch (error) {
      const retry = attempts < job.maxAttempts;
      current = {
        ...current,
        status: retry ? "queued" : "failed",
        error: { message: error instanceof Error ? error.message : String(error), code: (error as { code?: string })?.code, details: (error as { details?: Record<string, unknown> })?.details },
        updatedAt: new Date().toISOString(),
      };
    } finally {
      this.controllers.delete(id);
      const latest = await this.store.getJob(id);
      if (latest?.status === "cancelled") {
        this.emitter.emit("change", latest);
      } else {
        await this.store.saveJob(current);
        this.emitter.emit("change", current);
      }
    }
  }
}

function isFinished(status: JobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}
