import { randomUUID } from "node:crypto";
import { IRSchema, type IR, type ResumePlan, type SessionRef, type TransferPlan, type VerificationReport, type WriteOperation, type WritePlan, type WriteResult } from "@harnessbridge/protocol";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { AuditLog } from "./audit-log.js";
import type { BackupManager } from "./backup-manager.js";
import type { JobQueue } from "./job-queue.js";
import type { PluginRegistry } from "./plugin-registry.js";
import type { SessionService } from "./session-service.js";
import { assertSourceFingerprintUnchanged, sourceFingerprintForTarget } from "./source-fingerprint.js";
import type { ActiveOperationState, ApplyTransferOptions, CancellableOperationState, CoreStore, OperationRecord, RollbackableOperationState } from "./types.js";

const activeStates = new Set<OperationRecord["state"]>(["PLANNED", "RESERVED", "STAGED", "WRITTEN", "VERIFYING", "COMMITTED", "COMMIT_UNKNOWN"]);
const rollbackableStates = new Set<OperationRecord["state"]>(["STAGED", "WRITTEN", "VERIFYING", "COMMITTED", "COMPLETED", "FAILED"]);
const cancellableStates = new Set<OperationRecord["state"]>(["PLANNED", "RESERVED", "STAGED"]);

export class TransferExecutor {
  constructor(
    private readonly store: CoreStore,
    private readonly registry: PluginRegistry,
    private readonly sessions: SessionService,
    private readonly jobs: JobQueue,
    private readonly audit: AuditLog,
    private readonly backups: BackupManager,
  ) {}

  private readonly stableKeyLocks = new Map<string, Promise<void>>();

  async apply(plan: TransferPlan, options: ApplyTransferOptions = {}): Promise<OperationRecord> {
    return this.withStableKeyLock(plan.stableTransferKey, () => this.applyUnlocked(plan, options));
  }

  private async applyUnlocked(plan: TransferPlan, options: ApplyTransferOptions): Promise<OperationRecord> {
    if (!Number.isInteger(plan.attempt) || plan.attempt < 1) throw new PluginError(DomainCode.INVALID_IR, "plan.attempt must be a positive integer");
    if (options.idempotencyKey) {
      const baseKey = options.idempotencyKey;
      const explicitRelated = (await this.store.listOperations()).filter((operation) =>
        operation.idempotencyKey === baseKey || operation.idempotencyKey?.startsWith(`${baseKey}:attempt:`),
      );
      if (explicitRelated.length) {
        const mismatched = explicitRelated.find((operation) => operation.plan.planHash !== plan.planHash);
        if (mismatched) {
          throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "idempotency key was reused with a different plan hash", {
            details: { idempotencyKey: baseKey, operationId: mismatched.operationId },
          });
        }
        const explicitExisting = explicitRelated.find((operation) => ["COMPLETED", "ALREADY_CURRENT"].includes(operation.state))
          ?? explicitRelated.find((operation) => isActiveState(operation.state));
        if (explicitExisting) return explicitExisting;
      }
    }
    const related = (await this.store.listOperations()).filter((operation) => operation.plan.stableTransferKey === plan.stableTransferKey && operation.state !== "DRY_RUN");
    const active = related.find((operation) => isActiveState(operation.state));
    if (active) {
      if (active.plan.planHash !== plan.planHash) throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "stable transfer key already has an active operation with a different plan hash");
      return active;
    }
    const completed = related.find((operation) => ["COMPLETED", "ALREADY_CURRENT"].includes(operation.state) && operation.plan.planHash === plan.planHash);
    if (completed) return completed;

    const maxAttempt = related.reduce((max, operation) => Math.max(max, operation.plan.attempt), plan.attempt);
    const attempt = related.length > 0 ? maxAttempt + 1 : plan.attempt;
    const attemptedPlan: TransferPlan = { ...plan, attempt };
    const idempotencyKey = `${options.idempotencyKey ?? plan.stableTransferKey}:attempt:${attempt}`;
    const operationId = randomUUID();
    const idempotentExisting = await this.store.findOperationByIdempotencyKey(idempotencyKey);
    if (idempotentExisting) {
      if (idempotentExisting.plan.planHash !== plan.planHash) throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "idempotency key was reused with a different plan hash");
      return idempotentExisting;
    }
    const now = new Date().toISOString();
    const operation: OperationRecord = {
      operationId,
      plan: attemptedPlan,
      state: options.dryRun ? "DRY_RUN" : "PLANNED",
      progress: options.dryRun ? 1 : 0,
      attempts: attempt,
      idempotencyKey,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.saveOperation(operation);
    await this.audit.record({ action: "transfer.planned", actor: "core", operationId, pluginId: attemptedPlan.target.pluginId, success: true, details: { planHash: attemptedPlan.planHash, stableTransferKey: attemptedPlan.stableTransferKey, attempt, idempotencyKey, dryRun: options.dryRun ?? false } });

    if (options.dryRun) return operation;

    const job = await this.jobs.enqueue({
      id: operationId,
      type: "transfer.apply",
      payload: { operationId, idempotencyKey },
      handler: async (queued, context) => {
        context.setProgress(0.05, "starting transfer");
        const signal = options.signal ? AbortSignal.any([options.signal, context.signal]) : context.signal;
        return this.execute(operationId, queued.payload.idempotencyKey, signal, (progress) => context.setProgress(progress));
      },
    });
    operation.jobId = job.id;
    await this.store.saveOperation(operation);
    if (options.wait) await this.jobs.wait(job.id);
    return (await this.store.getOperation(operationId))!;
  }

  async recoverOrphaned(): Promise<OperationRecord[]> {
    const operations = await this.store.listOperations({ limit: 10_000 });
    const recovered: OperationRecord[] = [];
    for (const operation of operations) {
      if (!["PLANNED", "RESERVED"].includes(operation.state)) continue;
      const job = operation.jobId ? await this.store.getJob(operation.jobId) : undefined;
      if (job && ["queued", "running"].includes(job.status)) continue;
      operation.state = job?.status === "cancelled" ? "CANCELLED" : "FAILED";
      operation.error = {
        message: job?.error?.message ?? "Operation job was unavailable after restart",
        code: job?.error?.code ?? "WORKER_RESTARTED",
        details: job?.error?.details,
      };
      operation.updatedAt = new Date().toISOString();
      await this.store.saveOperation(operation);
      recovered.push(operation);
    }
    return recovered;
  }

  getStatus(operationId: string): Promise<OperationRecord | undefined> {
    return this.store.getOperation(operationId);
  }

  async requireStatus(operationId: string): Promise<OperationRecord> {
    const operation = await this.store.getOperation(operationId);
    if (!operation) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `operation ${operationId} was not found`);
    return operation;
  }

  list(filter: { state?: OperationRecord["state"]; limit?: number } = {}): Promise<OperationRecord[]> {
    return this.store.listOperations(filter);
  }

  async verify(operationId: string): Promise<VerificationReport> {
    const operation = await this.requireStatus(operationId);
    if (!operation.target) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "operation has no target ref");
    const report = await this.registry.verifySession(operation.target.pluginId, operation.target, {
      planHash: operation.plan.planHash,
      sourceRevisionHash: targetSourceRevisionHash(operation.plan),
    });
    operation.verification = report;
    if (operation.state === "COMMIT_UNKNOWN") {
      if (report.ok) {
        operation.commitResult ??= {
          operationId,
          state: "COMMITTED",
          target: operation.target,
          committedAt: new Date().toISOString(),
        };
        operation.result ??= operation.commitResult;
        operation.state = "COMPLETED";
        operation.progress = 1;
      }
    } else {
      operation.state = report.ok ? ["COMMITTED", "VERIFYING"].includes(operation.state) ? "COMPLETED" : operation.state : "FAILED";
    }
    operation.updatedAt = new Date().toISOString();
    await this.store.saveOperation(operation);
    await this.audit.record({ action: "transfer.verify", actor: "core", operationId, pluginId: operation.target.pluginId, success: report.ok, details: { checks: report.checks } });
    return report;
  }

  async rollback(operationId: string): Promise<OperationRecord> {
    const operation = await this.requireStatus(operationId);
    if (operation.state === "ROLLED_BACK") return operation;
    if (!isRollbackableState(operation.state)) throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, `operation state ${operation.state} does not allow rollback`);
    if (!operation.target || !operation.journalToken) throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "operation has no rollback journal");
    const writeOperation: WriteOperation = {
      operationId,
      journalToken: operation.journalToken,
      state: "STAGED",
      target: operation.target,
      createdAt: operation.createdAt,
    };
    await this.registry.rollbackWrite(operation.target.pluginId, writeOperation);
    this.sessions.invalidate(operation.target);
    operation.state = "ROLLED_BACK";
    operation.progress = 1;
    operation.updatedAt = new Date().toISOString();
    await this.store.saveOperation(operation);
    await this.audit.record({ action: "transfer.rollback", actor: "core", operationId, pluginId: operation.target.pluginId, success: true });
    return operation;
  }

  async resume(operationId: string, options: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean } = {}): Promise<ResumePlan> {
    const operation = await this.requireStatus(operationId);
    const ref = operation.target ?? operation.plan.target;
    const plan = await this.registry.resumePlan(ref.pluginId, ref, options);
    await this.audit.record({ action: "transfer.resume.plan", actor: "core", operationId, pluginId: ref.pluginId, success: true, details: { mode: plan.mode, dryRun: options.dryRun ?? false } });
    return plan;
  }

  async cancel(operationId: string): Promise<OperationRecord> {
    const operation = await this.requireStatus(operationId);
    if (operation.state === "CANCELLED") return operation;
    if (!isCancellableState(operation.state)) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `operation state ${operation.state} does not allow cancel`);
    }
    if (operation.jobId) await this.jobs.cancel(operation.jobId);
    let adapterCancelError: string | undefined;
    if (operation.target) {
      try {
        await this.registry.cancelOperation(operation.target.pluginId, operationId);
      } catch (error) {
        adapterCancelError = String(error);
      }
    }
    const latest = await this.requireStatus(operationId);
    if (latest.state === "CANCELLED") return latest;
    if (!isCancellableState(latest.state)) return latest;
    latest.state = "CANCELLED";
    latest.updatedAt = new Date().toISOString();
    await this.store.saveOperation(latest);
    await this.audit.record({ action: "transfer.cancel", actor: "core", operationId, pluginId: latest.target?.pluginId, success: true, details: { adapterCancelError } });
    return latest;
  }

  private async execute(operationId: string, idempotencyKey: string, signal: AbortSignal, progress: (value: number) => void): Promise<unknown> {
    const operation = await this.requireStatus(operationId);
    const plan = operation.plan;
    let staged = false;
    let commitOutcomeUnknown = false;
    let commitDefinitiveState: OperationRecord["state"] | undefined;
    try {
      if (signal.aborted) throw new PluginError(DomainCode.OPERATION_CANCELLED, "transfer was cancelled");
      operation.state = "RESERVED";
      operation.updatedAt = new Date().toISOString();
      await this.store.saveOperation(operation);
      progress(0.15);

      let ir: IR;
      let sourceFingerprint: Awaited<ReturnType<typeof assertSourceFingerprintUnchanged>>;
      if (plan.sourceMode === "snapshot") {
        const plannedIr = plan.extensions?.ir;
        if (!plannedIr) throw new PluginError(DomainCode.INVALID_IR, "snapshot plan is missing extensions.ir");
        ir = IRSchema.parse(plannedIr);
        sourceFingerprint = {
          strategy: plan.sourceFingerprint?.strategy ?? ir.session.source.fingerprint?.strategy ?? "file-byte",
          value: plan.sourceRevisionHash ?? ir.session.source.fingerprint?.value ?? "",
        };
      } else {
        try {
          this.sessions.invalidate(plan.source);
          const liveIr = await this.sessions.readSession(plan.source);
          sourceFingerprint = await assertSourceFingerprintUnchanged(liveIr, {
            strategy: plan.sourceFingerprint?.strategy,
            value: plan.sourceRevisionHash,
          });
          ir = liveIr;
        } catch (error) {
          const plannedIr = plan.extensions?.ir;
          if (!(error instanceof PluginError && error.domainCode === DomainCode.SOURCE_CHANGED && plannedIr)) throw error;
          ir = IRSchema.parse(plannedIr);
          sourceFingerprint = {
            strategy: plan.sourceFingerprint?.strategy ?? ir.session.source.fingerprint?.strategy ?? "file-byte",
            value: plan.sourceRevisionHash ?? ir.session.source.fingerprint?.value ?? "",
          };
          ir.degradations.push({
            id: `source-snapshot-${operationId}`,
            strategy: "lossless",
            count: 1,
            severity: "warning",
            path: "session.source",
            message: "源会话在预检后继续更新，本次迁移使用预检时的会话快照。",
          });
          await this.audit.record({
            action: "transfer.source_snapshot_fallback",
            actor: "core",
            operationId,
            pluginId: plan.source.pluginId,
            success: true,
            details: { sourceRevisionHash: plan.sourceRevisionHash, strategy: sourceFingerprint.strategy },
          });
        }
      }
      const canonicalSourceFingerprint = { strategy: sourceFingerprint.strategy, value: sourceFingerprint.value };
      const targetSourceRevisionHash = sourceFingerprintForTarget(sourceFingerprint, plan.target.pluginId);
      if (plan.backupPolicy !== "none") {
        const backup = await this.backups.create({ operationId, kind: "source-snapshot", data: ir, metadata: { sourceRevisionHash: plan.sourceRevisionHash, sourceFingerprint: canonicalSourceFingerprint } });
        operation.backupId = backup.id;
        await this.store.saveOperation(operation);
      }
      if (plan.target.nativeId) {
        try {
          const baseline = await this.sessions.readSession(plan.target);
          await this.backups.create({ operationId, kind: "target-baseline", data: baseline });
        } catch (error) {
          if (!isSourceNotFoundError(error)) throw error;
        }
      }
      progress(0.35);

      if (plan.mode === "resume" || plan.mode === "handoff") {
        const resumeRef: SessionRef = plan.mode === "resume"
          ? plan.source
          : { ...plan.target, nativeId: plan.target.nativeId ?? plan.source.nativeId };
        const resumePlan = await this.registry.resumePlan(resumeRef.pluginId, resumeRef, { mode: plan.mode === "resume" ? "native" : "handoff" });
        operation.target = resumeRef;
        operation.result = resumePlan;
        operation.state = "COMPLETED";
        operation.progress = 1;
        operation.updatedAt = new Date().toISOString();
        await this.store.saveOperation(operation);
        await this.audit.record({ action: "transfer.completed", actor: "core", operationId, pluginId: resumeRef.pluginId, success: true, details: { mode: plan.mode, resumePlan } });
        return resumePlan;
      }

      if (plan.mode === "archive") {
        const result = { operationId, state: "ARCHIVED", backupId: operation.backupId, source: plan.source };
        operation.result = result;
        operation.state = "COMPLETED";
        operation.progress = 1;
        operation.updatedAt = new Date().toISOString();
        await this.store.saveOperation(operation);
        await this.audit.record({ action: "transfer.completed", actor: "core", operationId, pluginId: plan.source.pluginId, success: true, details: { mode: "archive", backupId: operation.backupId } });
        return result;
      }

      const writePlan = await this.registry.planWrite(plan.target.pluginId, {
        ir,
        target: plan.target,
        options: {
          conflictPolicy: plan.conflictPolicy,
          backupPolicy: plan.backupPolicy,
          dryRun: false,
          targetMode: plan.target.metadata?.targetMode as "reuse-source-project" | "choose-existing" | "custom-path" | undefined,
          targetProjectId: plan.target.projectId,
          targetPath: typeof plan.target.metadata?.targetPath === "string" ? plan.target.metadata.targetPath : undefined,
          transformerVersion: plan.transformerVersion,
        },
        sourceRevisionHash: targetSourceRevisionHash,
        sourceFingerprint: canonicalSourceFingerprint,
        targetBaselineHash: plan.targetBaselineHash,
      });
      const preparedWritePlan: WritePlan = {
        ...writePlan,
        extensions: {
          ...(plan.sourceMode === "snapshot" ? { ir, sourceMode: "snapshot" as const } : {}),
          sourceRevisionHash: targetSourceRevisionHash,
          ...(writePlan.extensions ?? {}),
          ...(typeof writePlan.extensions?.planHash === "string" ? { adapterPlanHash: writePlan.extensions.planHash } : {}),
          planHash: plan.planHash,
          stableTransferKey: plan.stableTransferKey,
          policyHash: plan.policyHash,
          sourceFingerprint: canonicalSourceFingerprint,
          canonicalSourceRevisionHash: sourceFingerprint.value,
          adapterSourceRevisionHash: targetSourceRevisionHash,
        },
      };
      const writeOperation = await this.registry.beginWrite(preparedWritePlan.target.pluginId, preparedWritePlan, {
        operationId,
        idempotencyKey,
        planHash: plan.planHash,
        signal,
      });
      staged = true;
      operation.journalToken = writeOperation.journalToken;
      operation.target = writeOperation.target ?? preparedWritePlan.target;
      operation.state = "STAGED";
      operation.progress = 0.55;
      operation.updatedAt = new Date().toISOString();
      await this.store.saveOperation(operation);
      progress(0.55);

      let result: WriteResult | undefined;
      try {
        result = await this.registry.commitWrite(preparedWritePlan.target.pluginId, writeOperation, { planHash: plan.planHash, signal });
      } catch (error) {
        const outcome = await this.readCommitOutcome(operation, writeOperation);
        if (outcome.result) {
          result = outcome.result;
        } else {
          if (outcome.state === "FAILED" || outcome.state === "CANCELLED" || outcome.state === "ROLLED_BACK") {
            commitDefinitiveState = outcome.state;
          } else {
            commitOutcomeUnknown = isAmbiguousCommitError(error)
              || !outcome.state
              || outcome.state === "STAGED"
              || outcome.state === "COMMIT_UNKNOWN";
          }
          throw error;
        }
      }
      if (!result) throw new PluginError(DomainCode.INTERNAL_ERROR, "commit returned no result");
      if (result.state === "FAILED") throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "target commit failed", { details: { result } });
      operation.target = result.target;
      operation.result = result;
      operation.commitResult = result;
      operation.state = "COMMITTED";
      operation.progress = 0.7;
      operation.updatedAt = new Date().toISOString();
      await this.store.saveOperation(operation);
      progress(0.7);

      operation.state = result.state === "ALREADY_CURRENT" ? "ALREADY_CURRENT" : "VERIFYING";
      operation.progress = 0.75;
      operation.updatedAt = new Date().toISOString();
      await this.store.saveOperation(operation);
      progress(0.75);

      const verification = await this.registry.verifySession(result.target.pluginId, result.target, {
        planHash: plan.planHash,
        sourceRevisionHash: targetSourceRevisionHash,
      });
      operation.verification = verification;
      if (!verification.ok) throw new PluginError(DomainCode.VERIFICATION_FAILED, "target verification failed", { details: { checks: verification.checks } });
      operation.state = result.state === "ALREADY_CURRENT" ? "ALREADY_CURRENT" : "COMPLETED";
      operation.progress = 1;
      operation.updatedAt = new Date().toISOString();
      await this.store.saveOperation(operation);
      this.sessions.invalidate(result.target);
      await this.audit.record({ action: "transfer.completed", actor: "core", operationId, pluginId: result.target.pluginId, success: true, details: { planHash: plan.planHash, target: result.target } });
      return result;
    } catch (error) {
      const normalized = normalizeError(error);
      let rollbackError: string | undefined;
      if (commitDefinitiveState) {
        operation.state = commitDefinitiveState;
      } else if (commitOutcomeUnknown) {
        operation.state = "COMMIT_UNKNOWN";
        operation.progress = Math.max(operation.progress, 0.75);
      } else if (staged && operation.journalToken && operation.target) {
        try {
          await this.registry.rollbackWrite(operation.target.pluginId, { operationId, journalToken: operation.journalToken, state: "STAGED", target: operation.target, createdAt: operation.createdAt });
          operation.state = "ROLLED_BACK";
        } catch (errorDuringRollback) {
          operation.state = "FAILED";
          rollbackError = errorDuringRollback instanceof Error ? errorDuringRollback.message : String(errorDuringRollback);
        }
      } else {
        operation.state = normalized.domainCode === DomainCode.OPERATION_CANCELLED ? "CANCELLED" : "FAILED";
      }
      operation.error = { message: normalized.message, code: normalized.domainCode, details: { ...normalized.details, ...(commitOutcomeUnknown ? { commitOutcomeUnknown: true } : {}), ...(rollbackError ? { rollbackError } : {}) } };
      operation.updatedAt = new Date().toISOString();
      await this.store.saveOperation(operation);
      await this.audit.record({ action: commitOutcomeUnknown ? "transfer.commit_unknown" : "transfer.failed", actor: "core", operationId, pluginId: operation.target?.pluginId ?? plan.target.pluginId, success: false, details: { code: normalized.domainCode, message: normalized.message } });
      throw normalized;
    }
  }

  async resolveCommitUnknown(operationId: string): Promise<OperationRecord> {
    const operation = await this.requireStatus(operationId);
    if (operation.state !== "COMMIT_UNKNOWN") {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `operation state ${operation.state} is not COMMIT_UNKNOWN`);
    }
    if (!operation.target || !operation.journalToken) {
      throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "operation has no commit journal to reconcile");
    }
    const writeOperation: WriteOperation = {
      operationId,
      journalToken: operation.journalToken,
      state: "COMMIT_UNKNOWN",
      target: operation.target,
      createdAt: operation.createdAt,
    };
    const outcome = await this.readCommitOutcome(operation, writeOperation);
    if (outcome.result) {
      operation.target = outcome.result.target;
      operation.result = outcome.result;
      operation.commitResult = outcome.result;
      operation.state = "COMMITTED";
      operation.updatedAt = new Date().toISOString();
      await this.store.saveOperation(operation);
      await this.verify(operationId);
      return this.requireStatus(operationId);
    }
    if (outcome.state === "FAILED" || outcome.state === "CANCELLED" || outcome.state === "ROLLED_BACK") {
      operation.state = outcome.state;
      operation.updatedAt = new Date().toISOString();
      await this.store.saveOperation(operation);
      return operation;
    }
    throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "adapter commit state is still unknown");
  }

  private async readCommitOutcome(
    operation: OperationRecord,
    writeOperation: WriteOperation,
  ): Promise<{ result?: WriteResult; state?: OperationRecord["state"] }> {
    if (!operation.target) return {};
    const adapter = this.registry.get(operation.target.pluginId);
    if (!adapter.operationStatus) return {};
    try {
      const status = await this.registry.operationStatus(operation.target.pluginId, writeOperation.operationId);
      if (["COMMITTED", "READY", "WRITTEN", "ALREADY_CURRENT"].includes(status.state)) {
        const raw = status.result as Partial<WriteResult> | WriteOperation | undefined;
        const target = raw?.target ?? operation.target;
        const rawState = (raw as Partial<WriteResult> | undefined)?.state;
        const state: WriteResult["state"] = rawState === "WRITTEN" || rawState === "COMMITTED" || rawState === "ALREADY_CURRENT"
          ? rawState
          : status.state === "WRITTEN"
            ? "WRITTEN"
            : status.state === "ALREADY_CURRENT"
              ? "ALREADY_CURRENT"
              : "COMMITTED";
        return {
          state: status.state,
          result: {
            operationId: operation.operationId,
            state,
            target,
            manifestId: (raw as Partial<WriteResult> | undefined)?.manifestId,
            committedAt: (raw as Partial<WriteResult> | undefined)?.committedAt ?? status.updatedAt,
            verification: (raw as Partial<WriteResult> | undefined)?.verification,
          },
        };
      }
      return { state: status.state };
    } catch {
      return {};
    }
  }

  private async withStableKeyLock<T>(key: string, callback: () => Promise<T>): Promise<T> {
    const previous = this.stableKeyLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.stableKeyLocks.set(key, current);
    await previous;
    try {
      return await callback();
    } finally {
      release();
      if (this.stableKeyLocks.get(key) === current) this.stableKeyLocks.delete(key);
    }
  }
}

function isActiveState(state: OperationRecord["state"]): state is ActiveOperationState {
  return activeStates.has(state);
}

function isRollbackableState(state: OperationRecord["state"]): state is RollbackableOperationState {
  return rollbackableStates.has(state);
}

function isCancellableState(state: OperationRecord["state"]): state is CancellableOperationState {
  return cancellableStates.has(state);
}

function targetSourceRevisionHash(plan: TransferPlan): string | undefined {
  const adapterHash = plan.extensions?.adapterSourceRevisionHash;
  return typeof adapterHash === "string" ? adapterHash : plan.sourceRevisionHash;
}

function isSourceNotFoundError(error: unknown): boolean {
  if (error instanceof PluginError) return error.domainCode === DomainCode.SOURCE_NOT_FOUND;
  return (error as { code?: unknown } | undefined)?.code === DomainCode.SOURCE_NOT_FOUND;
}

function normalizeError(error: unknown): PluginError {
  if (error instanceof PluginError) return error;
  const code = (error as { code?: unknown } | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (typeof code === "string" && Object.values(DomainCode).includes(code as DomainCode)) {
    return new PluginError(code as DomainCode, message, {
      cause: error,
      details: (error as { details?: Record<string, unknown> }).details,
    });
  }
  return new PluginError(DomainCode.INTERNAL_ERROR, message, { cause: error });
}

function isAmbiguousCommitError(error: unknown): boolean {
  const rawCode = (error as { code?: unknown } | undefined)?.code;
  if (typeof rawCode === "string" && [
    "NATIVE_WRITE_FAILED",
    "VERIFICATION_FAILED",
    "TARGET_NOT_FOUND",
    "INVALID_TARGET",
    "OPERATION_NOT_FOUND",
  ].includes(rawCode)) return false;

  const normalized = normalizeError(error);
  const definitiveCodes = new Set<DomainCode>([
    DomainCode.SOURCE_CHANGED,
    DomainCode.SOURCE_NOT_FOUND,
    DomainCode.INVALID_NATIVE_FORMAT,
    DomainCode.INVALID_IR,
    DomainCode.TARGET_WRITE_CONFLICT,
    DomainCode.VERIFICATION_FAILED,
    DomainCode.ASSET_MISSING,
    DomainCode.ASSET_CORRUPT,
    DomainCode.OFFSET_MISMATCH,
    DomainCode.CAPABILITY_UNAVAILABLE,
    DomainCode.PERMISSION_DENIED,
    DomainCode.QUOTA_EXCEEDED,
    DomainCode.UNSUPPORTED_FEATURE,
  ]);
  return !definitiveCodes.has(normalized.domainCode);
}
