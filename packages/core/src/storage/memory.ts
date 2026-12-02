import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { AuditEvent, BackupRecord, CoreStore, JobRecord, JobStatus, OperationRecord, OperationState, SessionOverride } from "../types.js";

export class MemoryStore implements CoreStore {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly audits: AuditEvent[] = [];
  private readonly operations = new Map<string, OperationRecord>();
  private readonly idempotencyKeys = new Map<string, string>();
  private readonly backups = new Map<string, BackupRecord>();
  private readonly sessionOverrides = new Map<string, SessionOverride>();

  async getJob<T = unknown>(id: string): Promise<JobRecord<T> | undefined> {
    return structuredClone(this.jobs.get(id)) as JobRecord<T> | undefined;
  }

  async saveJob<T = unknown>(job: JobRecord<T>): Promise<void> {
    this.jobs.set(job.id, structuredClone(job));
  }

  async listJobs(filter: { status?: JobStatus; type?: string; limit?: number } = {}): Promise<JobRecord[]> {
    let items = [...this.jobs.values()];
    if (filter.status) items = items.filter((job) => job.status === filter.status);
    if (filter.type) items = items.filter((job) => job.type === filter.type);
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return structuredClone(items.slice(0, filter.limit ?? items.length));
  }

  async recordAudit(event: AuditEvent): Promise<void> {
    this.audits.push(structuredClone(event));
  }

  async listAudits(filter: { operationId?: string; action?: string; limit?: number } = {}): Promise<AuditEvent[]> {
    let items = [...this.audits];
    if (filter.operationId) items = items.filter((event) => event.operationId === filter.operationId);
    if (filter.action) items = items.filter((event) => event.action === filter.action);
    items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return structuredClone(items.slice(0, filter.limit ?? items.length));
  }

  async getOperation(id: string): Promise<OperationRecord | undefined> {
    return structuredClone(this.operations.get(id));
  }

  async findOperationByStableKey(key: string): Promise<OperationRecord | undefined> {
    const operation = [...this.operations.values()]
      .filter((item) => item.plan.stableTransferKey === key)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return structuredClone(operation);
  }

  async findOperationByIdempotencyKey(key: string): Promise<OperationRecord | undefined> {
    const operationId = this.idempotencyKeys.get(key);
    return structuredClone(operationId ? this.operations.get(operationId) : undefined);
  }

  async saveOperation(operation: OperationRecord): Promise<void> {
    const previous = this.operations.get(operation.operationId);
    if (operation.idempotencyKey) {
      const owner = this.idempotencyKeys.get(operation.idempotencyKey);
      if (owner && owner !== operation.operationId) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `idempotency key ${operation.idempotencyKey} is already in use`, {
          details: { idempotencyKey: operation.idempotencyKey, operationId: owner },
        });
      }
      this.idempotencyKeys.set(operation.idempotencyKey, operation.operationId);
    }
    if (previous?.idempotencyKey && previous.idempotencyKey !== operation.idempotencyKey) {
      this.idempotencyKeys.delete(previous.idempotencyKey);
    }
    this.operations.set(operation.operationId, structuredClone(operation));
  }

  async listOperations(filter: { state?: OperationState; limit?: number } = {}): Promise<OperationRecord[]> {
    let items = [...this.operations.values()];
    if (filter.state) items = items.filter((operation) => operation.state === filter.state);
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return structuredClone(items.slice(0, filter.limit ?? items.length));
  }

  async getBackup(id: string): Promise<BackupRecord | undefined> {
    return structuredClone(this.backups.get(id));
  }

  async saveBackup(backup: BackupRecord): Promise<void> {
    this.backups.set(backup.id, structuredClone(backup));
  }

  async listBackups(filter: { operationId?: string; limit?: number } = {}): Promise<BackupRecord[]> {
    let items = [...this.backups.values()];
    if (filter.operationId) items = items.filter((backup) => backup.operationId === filter.operationId);
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return structuredClone(items.slice(0, filter.limit ?? items.length));
  }

  async deleteBackup(id: string): Promise<void> {
    this.backups.delete(id);
  }

  async getSessionOverride(conversationId: string): Promise<SessionOverride | undefined> {
    return structuredClone(this.sessionOverrides.get(conversationId));
  }

  async listSessionOverrides(): Promise<SessionOverride[]> {
    return structuredClone([...this.sessionOverrides.values()]);
  }

  async saveSessionOverride(override: SessionOverride): Promise<void> {
    this.sessionOverrides.set(override.conversationId, structuredClone(override));
  }

  async deleteSessionOverride(conversationId: string): Promise<void> {
    this.sessionOverrides.delete(conversationId);
  }

  async close(): Promise<void> {}
}
