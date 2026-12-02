import type { IR, OperationState, SessionRef, TransferPlan, VerificationReport, WriteResult } from "@harnessbridge/protocol";

export type { OperationState } from "@harnessbridge/protocol";

export type ActiveOperationState = Extract<OperationState, "PLANNED" | "RESERVED" | "STAGED" | "WRITTEN" | "VERIFYING" | "COMMITTED" | "COMMIT_UNKNOWN">;
export type RollbackableOperationState = Extract<OperationState, "STAGED" | "WRITTEN" | "VERIFYING" | "COMMITTED" | "COMPLETED" | "FAILED">;
export type CancellableOperationState = Extract<OperationState, "PLANNED" | "RESERVED" | "STAGED">;

export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface JobRecord<T = unknown> {
  id: string;
  type: string;
  status: JobStatus;
  payload: T;
  progress: number;
  attempts: number;
  maxAttempts: number;
  result?: unknown;
  error?: { message: string; code?: string; details?: Record<string, unknown> };
  createdAt: string;
  updatedAt: string;
}

export interface AuditEvent {
  id: string;
  timestamp: string;
  action: string;
  actor: string;
  operationId?: string;
  pluginId?: string;
  success: boolean;
  details?: Record<string, unknown>;
  traceId?: string;
}

export interface OperationRecord {
  operationId: string;
  plan: TransferPlan;
  state: OperationState;
  progress: number;
  attempts: number;
  idempotencyKey?: string;
  jobId?: string;
  backupId?: string;
  journalToken?: string;
  target?: SessionRef;
  result?: unknown;
  commitResult?: WriteResult;
  verification?: VerificationReport;
  error?: { message: string; code?: string; details?: Record<string, unknown> };
  createdAt: string;
  updatedAt: string;
}

export interface BackupRecord {
  id: string;
  operationId: string;
  kind: "source-snapshot" | "target-baseline" | "repair-copy";
  path?: string;
  size: number;
  sha256?: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface CoreSettings {
  defaultMode: "resume" | "native" | "handoff" | "archive";
  defaultConflictPolicy: "skip" | "append" | "fork" | "overwrite";
  defaultBackupPolicy: "always" | "on-write" | "none";
  backupRoot?: string;
  pluginDirectories: string[];
  jobConcurrency: number;
}

export type SessionLifecycle = "active" | "archived" | "deleted";

export interface SessionOverride {
  conversationId: string;
  titleOverride?: string;
  lifecycle: SessionLifecycle;
  previousLifecycle?: SessionLifecycle;
  updatedAt: string;
}

export interface CoreStore {
  getJob<T = unknown>(id: string): Promise<JobRecord<T> | undefined>;
  saveJob<T = unknown>(job: JobRecord<T>): Promise<void>;
  listJobs(filter?: { status?: JobStatus; type?: string; limit?: number }): Promise<JobRecord[]>;
  recordAudit(event: AuditEvent): Promise<void>;
  listAudits(filter?: { operationId?: string; action?: string; limit?: number }): Promise<AuditEvent[]>;
  getOperation(id: string): Promise<OperationRecord | undefined>;
  findOperationByStableKey(key: string): Promise<OperationRecord | undefined>;
  findOperationByIdempotencyKey(key: string): Promise<OperationRecord | undefined>;
  saveOperation(operation: OperationRecord): Promise<void>;
  listOperations(filter?: { state?: OperationState; limit?: number }): Promise<OperationRecord[]>;
  getBackup(id: string): Promise<BackupRecord | undefined>;
  saveBackup(backup: BackupRecord): Promise<void>;
  listBackups(filter?: { operationId?: string; limit?: number }): Promise<BackupRecord[]>;
  deleteBackup(id: string): Promise<void>;
  getSessionOverride(conversationId: string): Promise<SessionOverride | undefined>;
  listSessionOverrides(): Promise<SessionOverride[]>;
  saveSessionOverride(override: SessionOverride): Promise<void>;
  deleteSessionOverride(conversationId: string): Promise<void>;
  close(): Promise<void>;
}

export interface PlanTransferRequest {
  source?: SessionRef | string;
  target?: SessionRef | string;
  sourcePluginId?: string;
  targetPluginId?: string;
  nativeId?: string;
  targetNativeId?: string;
  targetMode?: "reuse-source-project" | "choose-existing" | "custom-path";
  targetProjectId?: string;
  targetPath?: string;
  ir?: IR;
  mode?: "resume" | "native" | "handoff" | "archive";
  conflictPolicy?: "skip" | "append" | "fork" | "overwrite";
  backupPolicy?: "always" | "on-write" | "none";
  transformerVersion?: string;
  policy?: Record<string, unknown>;
  sourceRevisionHash?: string;
  sourceMode?: "live" | "snapshot";
  targetBaselineHash?: string;
  selectionId?: string;
  attempt?: number;
  dryRun?: boolean;
}

export interface ApplyTransferOptions {
  wait?: boolean;
  dryRun?: boolean;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface HarnessBridgeOptions {
  store?: CoreStore;
  databasePath?: string;
  adapters?: import("@harnessbridge/plugin-sdk").HarnessAdapter[];
  assetGateway?: import("./asset-gateway.js").AssetGateway;
  assetClient?: import("@harnessbridge/plugin-sdk").AssetClient;
  settings?: Partial<CoreSettings>;
  audit?: import("./audit-log.js").AuditLog;
  jobQueue?: import("./job-queue.js").JobQueue;
  backupManager?: import("./backup-manager.js").BackupManager;
}
