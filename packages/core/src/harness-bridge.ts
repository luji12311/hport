import type { IR, OperationState, ResumePlan, SessionQuery, SessionRef, TransferPlan, VerificationReport } from "@harnessbridge/protocol";
import { DomainCode, PluginError, type HarnessAdapter } from "@harnessbridge/plugin-sdk";
import { AssetGateway } from "./asset-gateway.js";
import { AuditLog } from "./audit-log.js";
import { BackupManager } from "./backup-manager.js";
import { JobQueue } from "./job-queue.js";
import { PluginRegistry } from "./plugin-registry.js";
import { SessionService } from "./session-service.js";
import { MemoryStore } from "./storage/memory.js";
import { SqliteStore } from "./storage/sqlite.js";
import { TransferExecutor } from "./transfer-executor.js";
import { TransferPlanner } from "./transfer-planner.js";
import { TransferPackageService, type ExportTransferPackageOptions, type ImportTransferPackageOptions, type ImportTransferPackageResult, type TransferPackageInspection } from "./transfer-package.js";
import type { ApplyTransferOptions, CoreSettings, CoreStore, HarnessBridgeOptions, OperationRecord, PlanTransferRequest, SessionLifecycle, SessionOverride } from "./types.js";

const defaultSettings: CoreSettings = {
  defaultMode: "native",
  defaultConflictPolicy: "skip",
  defaultBackupPolicy: "always",
  pluginDirectories: [],
  jobConcurrency: 4,
};

export class HarnessBridge {
  readonly registry: PluginRegistry;
  readonly sessions: SessionService;
  readonly planner: TransferPlanner;
  readonly executor: TransferExecutor;
  readonly jobs: JobQueue;
  readonly audit: AuditLog;
  readonly backups: BackupManager;
  readonly packages: TransferPackageService;
  readonly store: CoreStore;
  private settings: CoreSettings;

  constructor(options: HarnessBridgeOptions = {}) {
    this.store = options.store ?? (options.databasePath ? new SqliteStore(options.databasePath) : new MemoryStore());
    this.settings = { ...defaultSettings, ...options.settings, pluginDirectories: options.settings?.pluginDirectories ?? [] };
    const assetGateway = options.assetGateway ?? new AssetGateway({ client: options.assetClient });
    this.registry = new PluginRegistry(assetGateway);
    for (const adapter of options.adapters ?? []) this.registry.register(adapter);
    this.jobs = options.jobQueue ?? new JobQueue(this.store, this.settings.jobConcurrency);
    this.audit = options.audit ?? new AuditLog(this.store);
    this.backups = options.backupManager ?? new BackupManager(this.store, this.settings.backupRoot);
    this.sessions = new SessionService(this.registry);
    this.planner = new TransferPlanner(this.registry, this.sessions);
    this.executor = new TransferExecutor(this.store, this.registry, this.sessions, this.jobs, this.audit, this.backups);
    this.packages = new TransferPackageService(this.sessions, this.planner, this.executor, assetGateway);
  }

  discover(pluginId?: string, query?: SessionQuery) {
    return this.sessions.discover(pluginId, query);
  }

  listSessions(pluginId?: string, query?: SessionQuery) {
    return this.sessions.listSessions(pluginId, query);
  }

  readSession(ref: SessionRef): Promise<IR>;
  readSession(pluginId: string, nativeId: string): Promise<IR>;
  async readSession(refOrPluginId: SessionRef | string, nativeId?: string): Promise<IR> {
    const ref = typeof refOrPluginId === "string" ? { pluginId: refOrPluginId, nativeId } : refOrPluginId;
    return this.sessions.readSession(ref);
  }

  planTransfer(request: PlanTransferRequest): Promise<TransferPlan> {
    return this.planner.plan({
      ...request,
      mode: request.mode ?? this.settings.defaultMode,
      conflictPolicy: request.conflictPolicy ?? this.settings.defaultConflictPolicy,
      backupPolicy: request.backupPolicy ?? this.settings.defaultBackupPolicy,
    });
  }

  async applyTransfer(planOrRequest: TransferPlan | PlanTransferRequest, options: ApplyTransferOptions = {}): Promise<OperationRecord> {
    const plan = isTransferPlan(planOrRequest) ? planOrRequest : await this.planTransfer(planOrRequest);
    return this.executor.apply(plan, options);
  }

  async getStatus(operationId: string): Promise<OperationRecord> {
    return this.executor.requireStatus(operationId);
  }

  verify(operationId: string): Promise<VerificationReport> {
    return this.executor.verify(operationId);
  }

  rollback(operationId: string): Promise<OperationRecord> {
    return this.executor.rollback(operationId);
  }

  resume(operationId: string, options: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean } = {}): Promise<ResumePlan> {
    return this.executor.resume(operationId, options);
  }

  cancel(operationId: string): Promise<OperationRecord> {
    return this.executor.cancel(operationId);
  }

  resolveCommitUnknown(operationId: string): Promise<OperationRecord> {
    return this.executor.resolveCommitUnknown(operationId);
  }

  exportPackage(options: ExportTransferPackageOptions) {
    return this.packages.exportPackage(options);
  }

  inspectPackage(packagePath: string): Promise<TransferPackageInspection> {
    return this.packages.inspectPackage(packagePath);
  }

  importPackage(options: ImportTransferPackageOptions): Promise<ImportTransferPackageResult> {
    return this.packages.importPackage(options);
  }

  async listSessionOverrides(): Promise<SessionOverride[]> {
    return this.store.listSessionOverrides();
  }

  async getSessionOverride(conversationId: string): Promise<SessionOverride | undefined> {
    return this.store.getSessionOverride(conversationId);
  }

  async renameConversation(conversationId: string, title: string): Promise<SessionOverride> {
    const normalized = title.trim();
    if (!normalized) throw new PluginError(DomainCode.INVALID_IR, "Conversation title is required");
    const existing = await this.store.getSessionOverride(conversationId);
    const override: SessionOverride = {
      conversationId,
      titleOverride: normalized,
      lifecycle: existing?.lifecycle ?? "active",
      previousLifecycle: existing?.previousLifecycle,
      updatedAt: new Date().toISOString(),
    };
    await this.store.saveSessionOverride(override);
    await this.audit.record({ id: crypto.randomUUID(), timestamp: override.updatedAt, action: "session.rename", actor: "desktop", success: true, details: { conversationId, title: normalized } });
    return override;
  }

  async setConversationLifecycle(conversationId: string, lifecycle: SessionLifecycle): Promise<SessionOverride> {
    const existing = await this.store.getSessionOverride(conversationId);
    const current = existing?.lifecycle ?? "active";
    if (current === lifecycle) return existing ?? { conversationId, lifecycle: "active", updatedAt: new Date().toISOString() };
    const override: SessionOverride = {
      conversationId,
      titleOverride: existing?.titleOverride,
      lifecycle,
      previousLifecycle: lifecycle === "active" && current === "deleted" ? existing?.previousLifecycle ?? "active" : current,
      updatedAt: new Date().toISOString(),
    };
    await this.store.saveSessionOverride(override);
    await this.audit.record({ id: crypto.randomUUID(), timestamp: override.updatedAt, action: `session.${lifecycle}`, actor: "desktop", success: true, details: { conversationId, previousLifecycle: current, lifecycle } });
    return override;
  }

  getSettings(): CoreSettings {
    return structuredClone(this.settings);
  }

  updateSettings(patch: Partial<CoreSettings>): CoreSettings {
    this.settings = { ...this.settings, ...patch, pluginDirectories: patch.pluginDirectories ?? this.settings.pluginDirectories };
    return this.getSettings();
  }

  async listOperations(filter: { state?: OperationState; limit?: number } = {}): Promise<OperationRecord[]> {
    return this.executor.list(filter);
  }

  async waitForOperation(operationId: string): Promise<OperationRecord> {
    const operation = await this.executor.requireStatus(operationId);
    if (!operation.jobId) return operation;
    await this.jobs.wait(operation.jobId).catch(() => undefined);
    return this.executor.requireStatus(operationId);
  }

  registerAdapter(adapter: HarnessAdapter): void {
    this.registry.register(adapter);
  }

  async recover(): Promise<{ jobs: Awaited<ReturnType<JobQueue["recoverOrphaned"]>>; operations: Awaited<ReturnType<TransferExecutor["recoverOrphaned"]>> }> {
    const jobs = await this.jobs.recoverOrphaned();
    const operations = await this.executor.recoverOrphaned();
    return { jobs, operations };
  }

  async close(): Promise<void> {
    await this.jobs.close();
    await this.store.close();
  }
}

export function createHarnessBridge(options: HarnessBridgeOptions = {}): HarnessBridge {
  return new HarnessBridge(options);
}

export async function createHarnessBridgeAsync(options: HarnessBridgeOptions = {}): Promise<HarnessBridge> {
  if (options.store || !options.databasePath) return createHarnessBridge(options);
  const store = await SqliteStore.open(options.databasePath);
  const bridge = createHarnessBridge({ ...options, store });
  await bridge.recover();
  return bridge;
}

export function isTransferPlan(value: TransferPlan | PlanTransferRequest): value is TransferPlan {
  return "planHash" in value && "stableTransferKey" in value && "steps" in value;
}

let defaultBridge: HarnessBridge | undefined;
function getDefaultBridge(): HarnessBridge {
  defaultBridge ??= createHarnessBridge();
  return defaultBridge;
}

export const discover = (pluginId?: string, query?: SessionQuery) => getDefaultBridge().discover(pluginId, query);
export const listSessions = (pluginId?: string, query?: SessionQuery) => getDefaultBridge().listSessions(pluginId, query);
export function readSession(ref: SessionRef): Promise<IR>;
export function readSession(pluginId: string, nativeId: string): Promise<IR>;
export function readSession(refOrPluginId: SessionRef | string, nativeId?: string): Promise<IR> {
  return typeof refOrPluginId === "string" ? getDefaultBridge().readSession(refOrPluginId, nativeId!) : getDefaultBridge().readSession(refOrPluginId);
}
export const planTransfer = (request: PlanTransferRequest) => getDefaultBridge().planTransfer(request);
export const applyTransfer = (planOrRequest: TransferPlan | PlanTransferRequest, options?: ApplyTransferOptions) => getDefaultBridge().applyTransfer(planOrRequest, options);
export const getStatus = (operationId: string) => getDefaultBridge().getStatus(operationId);
export const verify = (operationId: string) => getDefaultBridge().verify(operationId);
export const rollback = (operationId: string) => getDefaultBridge().rollback(operationId);
export const resume = (operationId: string, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }) => getDefaultBridge().resume(operationId, options);
export const cancel = (operationId: string) => getDefaultBridge().cancel(operationId);
export const resolveCommitUnknown = (operationId: string) => getDefaultBridge().resolveCommitUnknown(operationId);
export const getSettings = () => getDefaultBridge().getSettings();
export const updateSettings = (patch: Partial<CoreSettings>) => getDefaultBridge().updateSettings(patch);

export { DomainCode, PluginError };
