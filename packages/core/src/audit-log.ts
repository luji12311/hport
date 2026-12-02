import { randomUUID } from "node:crypto";
import type { AuditEvent, CoreStore } from "./types.js";

export class AuditLog {
  constructor(private readonly store: CoreStore) {}

  async record(input: Omit<AuditEvent, "id" | "timestamp"> & { id?: string; timestamp?: string }): Promise<AuditEvent> {
    const event: AuditEvent = {
      ...input,
      id: input.id ?? randomUUID(),
      timestamp: input.timestamp ?? new Date().toISOString(),
    };
    await this.store.recordAudit(event);
    return event;
  }

  list(filter: { operationId?: string; action?: string; limit?: number } = {}): Promise<AuditEvent[]> {
    return this.store.listAudits(filter);
  }
}
