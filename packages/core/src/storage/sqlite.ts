import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { AuditEvent, BackupRecord, CoreStore, JobRecord, JobStatus, OperationRecord, OperationState, SessionOverride } from "../types.js";

interface Statement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

export class SqliteStore implements CoreStore {
  private readonly db: SqliteDatabase;

  constructor(filename: string) {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as unknown as {
      DatabaseSync: new (path: string) => SqliteDatabase;
    };
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        progress REAL NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 1,
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
      CREATE TABLE IF NOT EXISTS audits (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        operation_id TEXT,
        plugin_id TEXT,
        success INTEGER NOT NULL,
        details TEXT,
        trace_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audits_operation ON audits(operation_id);
      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        stable_transfer_key TEXT NOT NULL,
        state TEXT NOT NULL,
        plan TEXT NOT NULL,
        progress REAL NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        idempotency_key TEXT,
        job_id TEXT,
        backup_id TEXT,
        journal_token TEXT,
        target TEXT,
        result TEXT,
        commit_result TEXT,
        verification TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operations_key ON operations(stable_transfer_key);
      CREATE TABLE IF NOT EXISTS backups (
        id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        path TEXT,
        size INTEGER NOT NULL,
        sha256 TEXT,
        created_at TEXT NOT NULL,
        metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_backups_operation ON backups(operation_id);
      CREATE TABLE IF NOT EXISTS session_overrides (
        conversation_id TEXT PRIMARY KEY,
        title_override TEXT,
        lifecycle TEXT NOT NULL,
        previous_lifecycle TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_overrides_lifecycle ON session_overrides(lifecycle);
    `);

    const operationColumns = new Set(
      (this.db.prepare("PRAGMA table_info(operations)").all() as Array<Record<string, unknown>>).map((row) => String(row.name)),
    );
    if (!operationColumns.has("idempotency_key")) this.db.exec("ALTER TABLE operations ADD COLUMN idempotency_key TEXT");
    if (!operationColumns.has("commit_result")) this.db.exec("ALTER TABLE operations ADD COLUMN commit_result TEXT");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_idempotency ON operations(idempotency_key)");
    const activeStates = ["PLANNED", "RESERVED", "STAGED", "WRITTEN", "VERIFYING", "COMMITTED", "COMMIT_UNKNOWN"];
    const duplicateActive = this.db.prepare(`SELECT stable_transfer_key FROM operations WHERE state IN (${activeStates.map(() => "?").join(",")}) GROUP BY stable_transfer_key HAVING COUNT(*) > 1 LIMIT 1`).get(...activeStates);
    if (!duplicateActive) {
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_active_key ON operations(stable_transfer_key) WHERE state IN ('PLANNED','RESERVED','STAGED','WRITTEN','VERIFYING','COMMITTED','COMMIT_UNKNOWN')");
    }
  }

  static async open(filename: string): Promise<SqliteStore> {
    if (filename !== ":memory:") await mkdir(dirname(filename), { recursive: true });
    return new SqliteStore(filename);
  }

  async getJob<T = unknown>(id: string): Promise<JobRecord<T> | undefined> {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? jobFromRow(row) as JobRecord<T> : undefined;
  }

  async saveJob<T = unknown>(job: JobRecord<T>): Promise<void> {
    this.db.prepare(`INSERT INTO jobs
      (id,type,status,payload,progress,attempts,max_attempts,result,error,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET type=excluded.type,status=excluded.status,payload=excluded.payload,progress=excluded.progress,attempts=excluded.attempts,max_attempts=excluded.max_attempts,result=excluded.result,error=excluded.error,updated_at=excluded.updated_at`)
      .run(job.id, job.type, job.status, JSON.stringify(job.payload), job.progress, job.attempts, job.maxAttempts, json(job.result), json(job.error), job.createdAt, job.updatedAt);
  }

  async listJobs(filter: { status?: JobStatus; type?: string; limit?: number } = {}): Promise<JobRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.status) { clauses.push("status = ?"); params.push(filter.status); }
    if (filter.type) { clauses.push("type = ?"); params.push(filter.type); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(filter.limit ?? -1);
    const rows = this.db.prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`).all(...params) as Record<string, unknown>[];
    return rows.map(jobFromRow);
  }

  async recordAudit(event: AuditEvent): Promise<void> {
    this.db.prepare(`INSERT OR REPLACE INTO audits
      (id,timestamp,action,actor,operation_id,plugin_id,success,details,trace_id)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(event.id, event.timestamp, event.action, event.actor, event.operationId ?? null, event.pluginId ?? null, event.success ? 1 : 0, json(event.details), event.traceId ?? null);
  }

  async listAudits(filter: { operationId?: string; action?: string; limit?: number } = {}): Promise<AuditEvent[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.operationId) { clauses.push("operation_id = ?"); params.push(filter.operationId); }
    if (filter.action) { clauses.push("action = ?"); params.push(filter.action); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(filter.limit ?? -1);
    const rows = this.db.prepare(`SELECT * FROM audits ${where} ORDER BY timestamp DESC LIMIT ?`).all(...params) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id), timestamp: String(row.timestamp), action: String(row.action), actor: String(row.actor),
      operationId: row.operation_id == null ? undefined : String(row.operation_id), pluginId: row.plugin_id == null ? undefined : String(row.plugin_id),
      success: Boolean(row.success), details: parseJson(row.details), traceId: row.trace_id == null ? undefined : String(row.trace_id),
    }));
  }

  async getOperation(id: string): Promise<OperationRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM operations WHERE operation_id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? operationFromRow(row) : undefined;
  }

  async findOperationByStableKey(key: string): Promise<OperationRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM operations WHERE stable_transfer_key = ? ORDER BY created_at DESC LIMIT 1").get(key) as Record<string, unknown> | undefined;
    return row ? operationFromRow(row) : undefined;
  }

  async findOperationByIdempotencyKey(key: string): Promise<OperationRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM operations WHERE idempotency_key = ?").get(key) as Record<string, unknown> | undefined;
    return row ? operationFromRow(row) : undefined;
  }

  async saveOperation(operation: OperationRecord): Promise<void> {
    this.db.prepare(`INSERT INTO operations
      (operation_id,stable_transfer_key,state,plan,progress,attempts,idempotency_key,job_id,backup_id,journal_token,target,result,commit_result,verification,error,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(operation_id) DO UPDATE SET stable_transfer_key=excluded.stable_transfer_key,state=excluded.state,plan=excluded.plan,progress=excluded.progress,attempts=excluded.attempts,idempotency_key=excluded.idempotency_key,job_id=excluded.job_id,backup_id=excluded.backup_id,journal_token=excluded.journal_token,target=excluded.target,result=excluded.result,commit_result=excluded.commit_result,verification=excluded.verification,error=excluded.error,updated_at=excluded.updated_at`)
      .run(
        operation.operationId,
        operation.plan.stableTransferKey,
        operation.state,
        JSON.stringify(operation.plan),
        operation.progress,
        operation.attempts,
        operation.idempotencyKey ?? null,
        operation.jobId ?? null,
        operation.backupId ?? null,
        operation.journalToken ?? null,
        json(operation.target),
        json(operation.result),
        json(operation.commitResult),
        json(operation.verification),
        json(operation.error),
        operation.createdAt,
        operation.updatedAt,
      );
  }

  async listOperations(filter: { state?: OperationState; limit?: number } = {}): Promise<OperationRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.state) { clauses.push("state = ?"); params.push(filter.state); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(filter.limit ?? -1);
    const rows = this.db.prepare(`SELECT * FROM operations ${where} ORDER BY created_at DESC LIMIT ?`).all(...params) as Record<string, unknown>[];
    return rows.map(operationFromRow);
  }

  async getBackup(id: string): Promise<BackupRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM backups WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? backupFromRow(row) : undefined;
  }

  async saveBackup(backup: BackupRecord): Promise<void> {
    this.db.prepare(`INSERT OR REPLACE INTO backups
      (id,operation_id,kind,path,size,sha256,created_at,metadata) VALUES (?,?,?,?,?,?,?,?)`)
      .run(backup.id, backup.operationId, backup.kind, backup.path ?? null, backup.size, backup.sha256 ?? null, backup.createdAt, json(backup.metadata));
  }

  async listBackups(filter: { operationId?: string; limit?: number } = {}): Promise<BackupRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.operationId) { clauses.push("operation_id = ?"); params.push(filter.operationId); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(filter.limit ?? -1);
    const rows = this.db.prepare(`SELECT * FROM backups ${where} ORDER BY created_at DESC LIMIT ?`).all(...params) as Record<string, unknown>[];
    return rows.map(backupFromRow);
  }

  async deleteBackup(id: string): Promise<void> {
    this.db.prepare("DELETE FROM backups WHERE id = ?").run(id);
  }

  async getSessionOverride(conversationId: string): Promise<SessionOverride | undefined> {
    const row = this.db.prepare("SELECT * FROM session_overrides WHERE conversation_id = ?").get(conversationId) as Record<string, unknown> | undefined;
    return row ? sessionOverrideFromRow(row) : undefined;
  }

  async listSessionOverrides(): Promise<SessionOverride[]> {
    const rows = this.db.prepare("SELECT * FROM session_overrides ORDER BY updated_at DESC").all() as Record<string, unknown>[];
    return rows.map(sessionOverrideFromRow);
  }

  async saveSessionOverride(override: SessionOverride): Promise<void> {
    this.db.prepare(`INSERT INTO session_overrides
      (conversation_id,title_override,lifecycle,previous_lifecycle,updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(conversation_id) DO UPDATE SET title_override=excluded.title_override,lifecycle=excluded.lifecycle,previous_lifecycle=excluded.previous_lifecycle,updated_at=excluded.updated_at`)
      .run(override.conversationId, override.titleOverride ?? null, override.lifecycle, override.previousLifecycle ?? null, override.updatedAt);
  }

  async deleteSessionOverride(conversationId: string): Promise<void> {
    this.db.prepare("DELETE FROM session_overrides WHERE conversation_id = ?").run(conversationId);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function parseJson(value: unknown): Record<string, unknown> | undefined {
  return value == null ? undefined : JSON.parse(String(value)) as Record<string, unknown>;
}

function jobFromRow(row: Record<string, unknown>): JobRecord {
  return {
    id: String(row.id), type: String(row.type), status: String(row.status) as JobStatus, payload: JSON.parse(String(row.payload)),
    progress: Number(row.progress), attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts),
    result: row.result == null ? undefined : JSON.parse(String(row.result)), error: row.error == null ? undefined : JSON.parse(String(row.error)),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

function operationFromRow(row: Record<string, unknown>): OperationRecord {
  return {
    operationId: String(row.operation_id), plan: JSON.parse(String(row.plan)), state: String(row.state) as OperationState,
    progress: Number(row.progress), attempts: Number(row.attempts),
    idempotencyKey: row.idempotency_key == null ? undefined : String(row.idempotency_key),
    jobId: row.job_id == null ? undefined : String(row.job_id),
    backupId: row.backup_id == null ? undefined : String(row.backup_id), journalToken: row.journal_token == null ? undefined : String(row.journal_token),
    target: row.target == null ? undefined : JSON.parse(String(row.target)), result: row.result == null ? undefined : JSON.parse(String(row.result)),
    commitResult: row.commit_result == null ? undefined : JSON.parse(String(row.commit_result)),
    verification: row.verification == null ? undefined : JSON.parse(String(row.verification)), error: row.error == null ? undefined : JSON.parse(String(row.error)),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

function sessionOverrideFromRow(row: Record<string, unknown>): SessionOverride {
  return {
    conversationId: String(row.conversation_id),
    titleOverride: row.title_override == null ? undefined : String(row.title_override),
    lifecycle: String(row.lifecycle) as SessionOverride["lifecycle"],
    previousLifecycle: row.previous_lifecycle == null ? undefined : String(row.previous_lifecycle) as SessionOverride["previousLifecycle"],
    updatedAt: String(row.updated_at),
  };
}

function backupFromRow(row: Record<string, unknown>): BackupRecord {
  return {
    id: String(row.id), operationId: String(row.operation_id), kind: String(row.kind) as BackupRecord["kind"], path: row.path == null ? undefined : String(row.path),
    size: Number(row.size), sha256: row.sha256 == null ? undefined : String(row.sha256), createdAt: String(row.created_at), metadata: parseJson(row.metadata),
  };
}
