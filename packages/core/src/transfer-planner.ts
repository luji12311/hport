import { randomUUID } from "node:crypto";
import {
  computeStableTransferKey,
  hashCanonical,
  type BatchTransferPlan,
  type Capability,
  type IR,
  type SessionRef,
  type TransferMode,
  type TransferPlan,
} from "@harnessbridge/protocol";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { PluginRegistry } from "./plugin-registry.js";
import type { SessionService } from "./session-service.js";
import { resolveSourceFingerprint, sourceFingerprintForTarget } from "./source-fingerprint.js";
import type { PlanTransferRequest } from "./types.js";

export interface PlanOptions {
  conflictPolicy?: "skip" | "append" | "fork" | "overwrite";
  backupPolicy?: "always" | "on-write" | "none";
  transformerVersion?: string;
  policy?: Record<string, unknown>;
  sourceRevisionHash?: string;
  targetBaselineHash?: string;
  selectionId?: string;
  attempt?: number;
}

export class TransferPlanner {
  constructor(
    private readonly registry: PluginRegistry,
    private readonly sessions: SessionService,
  ) {}

  async plan(request: PlanTransferRequest, options: PlanOptions = {}): Promise<TransferPlan> {
    const source = normalizeRef(request.source, request.sourcePluginId, request.nativeId);
    const target = normalizeRef(request.target, request.targetPluginId, request.targetNativeId, request.targetProjectId);
    if (request.targetMode || request.targetPath) {
      target.metadata = {
        ...(target.metadata ?? {}),
        ...(request.targetMode ? { targetMode: request.targetMode } : {}),
        ...(request.targetPath ? { targetPath: request.targetPath } : {}),
      };
    }
    if (!source.nativeId && !request.ir) throw new PluginError(DomainCode.INVALID_IR, "source.nativeId or ir is required");
    const ir = request.ir ?? await this.sessions.readSession(source);
    const sourceMode = request.sourceMode ?? "live";
    if (sourceMode === "snapshot" && !request.ir) throw new PluginError(DomainCode.INVALID_IR, "snapshot sourceMode requires request.ir");
    const mode = request.mode ?? (options.policy?.mode as TransferMode | undefined) ?? "native";
    const requiredCapabilities = requiredForMode(mode);
    for (const capability of requiredCapabilities) this.registry.assertCapability(target.pluginId, capability);

    const conflictPolicy = request.conflictPolicy ?? options.conflictPolicy ?? "skip";
    const backupPolicy = request.backupPolicy ?? options.backupPolicy ?? "always";
    const transformerVersion = request.transformerVersion ?? options.transformerVersion ?? "hcp-1";
    const policyHash = hashCanonical({
      sourceMode,
      ...(options.policy ?? { conflictPolicy, backupPolicy, transformerVersion }),
      ...(request.targetMode ? { targetMode: request.targetMode } : {}),
      ...(target.projectId ? { targetProjectId: target.projectId } : {}),
      ...(request.targetPath ? { targetPath: request.targetPath } : {}),
    });
    const resolvedSourceFingerprint = sourceMode === "snapshot"
      ? {
          strategy: ir.session.source.fingerprint?.strategy ?? ir.session.source.sourceRevision?.strategy ?? "content" as const,
          value: ir.session.source.fingerprint?.value ?? ir.session.source.sourceRevision?.value ?? hashCanonical(ir),
        }
      : await resolveSourceFingerprint(ir, request.sourceRevisionHash ?? options.sourceRevisionHash);
    const sourceFingerprint = { strategy: resolvedSourceFingerprint.strategy, value: resolvedSourceFingerprint.value };
    const sourceRevisionHash = sourceFingerprint.value;
    const targetSourceRevisionHash = sourceFingerprintForTarget(resolvedSourceFingerprint, target.pluginId);
    const targetBaselineHash = request.targetBaselineHash ?? options.targetBaselineHash;

    let writePlan;
    try {
      writePlan = await this.registry.planWrite(target.pluginId, {
        ir,
        target,
        options: {
          conflictPolicy,
          backupPolicy,
          dryRun: request.dryRun,
          targetMode: request.targetMode,
          targetProjectId: request.targetProjectId,
          targetPath: request.targetPath,
          transformerVersion,
          policy: options.policy,
        },
        sourceRevisionHash: targetSourceRevisionHash,
        sourceFingerprint,
        targetBaselineHash,
      });
    } catch (error) {
      if (mode === "native" || mode === "archive") throw error;
      writePlan = undefined;
    }

    const resolvedTarget = writePlan?.target ?? target;
    const stableTransferKey = computeStableTransferKey({
      sourceInstanceId: ir.session.source.sourceInstanceId,
      sourceAccountId: ir.session.source.accountId,
      sourceHarnessId: ir.session.source.harnessId,
      sourceNativeId: ir.session.source.nativeId,
      targetInstanceId: resolvedTarget.instanceId ?? resolvedTarget.pluginId,
      targetAccountId: resolvedTarget.accountId,
      targetProjectId: resolvedTarget.projectId,
      targetPath: typeof resolvedTarget.metadata?.targetPath === "string"
        ? resolvedTarget.metadata.targetPath
        : request.targetPath ?? resolvedTarget.path?.absolutePath,
      mode,
      transformVersion: transformerVersion,
    });
    const id = writePlan?.id ?? randomUUID();
    const createdAt = new Date().toISOString();
    const attempt = request.attempt ?? options.attempt ?? 1;
    if (!Number.isInteger(attempt) || attempt < 1) throw new PluginError(DomainCode.INVALID_IR, "attempt must be a positive integer");
    const extensionsBase = {
      ...(sourceMode === "snapshot" ? { ir, sourceMode } : {}),
      sourceRevisionHash: targetSourceRevisionHash,
      ...(writePlan?.extensions ?? {}),
      ...(typeof writePlan?.extensions?.planHash === "string" ? { adapterPlanHash: writePlan.extensions.planHash } : {}),
      stableTransferKey,
      policyHash,
      sourceFingerprint,
      canonicalSourceRevisionHash: sourceRevisionHash,
      adapterSourceRevisionHash: targetSourceRevisionHash,
    };
    const planBase = {
      id,
      mode,
      source,
      target: resolvedTarget,
      steps: [
        { id: `${id}-snapshot`, action: "snapshot-source", sourceRef: source },
        { id: `${id}-backup`, action: "create-backup", dependsOn: [`${id}-snapshot`] },
        ...(mode === "native" || mode === "archive" ? [{ id: `${id}-write`, action: "write-target", targetRef: resolvedTarget, dependsOn: [`${id}-backup`] }] : []),
        { id: `${id}-verify`, action: "verify-target", targetRef: resolvedTarget },
        { id: `${id}-resume`, action: "build-resume-plan", targetRef: resolvedTarget, dependsOn: [`${id}-verify`] },
      ],
      losses: writePlan?.losses ?? [],
      requiredCapabilities,
      conflictPolicy,
      backupPolicy,
      stableTransferKey,
      attempt,
      sourceRevisionHash,
      sourceFingerprint,
      sourceMode,
      targetBaselineHash,
      policyHash,
      transformerVersion,
      selectionId: request.selectionId ?? options.selectionId,
      estimatedBytes: writePlan?.estimatedBytes ?? Buffer.byteLength(JSON.stringify(ir)),
      extensions: extensionsBase,
      createdAt,
    };
    const planHash = hashCanonical(planBase);
    return {
      ...planBase,
      planHash,
      planHashVersion: "2" as const,
      extensions: { ...extensionsBase, planHash },
    };
  }

  async planBatch(requests: PlanTransferRequest[], options: PlanOptions = {}): Promise<BatchTransferPlan> {
    const items = await Promise.all(requests.map((request) => this.plan(request, options)));
    const batchId = randomUUID();
    const sourceGroups = groupSources(items);
    const targetGroups = groupTargets(items);
    return {
      batchId,
      id: batchId,
      mode: items[0]?.mode ?? "native",
      items,
      sourceGroups,
      targetGroups,
      policyHash: hashCanonical(options.policy ?? {}),
      manifests: items.map((item) => `manifest-${item.id}`),
    };
  }
}

function normalizeRef(ref: SessionRef | string | undefined, pluginId: string | undefined, nativeId?: string, projectId?: string): SessionRef {
  if (typeof ref === "string") return { pluginId: ref, nativeId, projectId };
  if (ref) return { ...ref, nativeId: ref.nativeId ?? nativeId, projectId: ref.projectId ?? projectId };
  if (!pluginId) throw new PluginError(DomainCode.INVALID_IR, "source and target plugin ids are required");
  return { pluginId, nativeId, projectId };
}

function requiredForMode(mode: TransferMode): Capability[] {
  switch (mode) {
    case "native": return ["write", "verify", "atomic_write"];
    case "archive": return ["write", "verify"];
    case "handoff": return ["resume.handoff"];
    case "resume": return ["resume.native"];
  }
}

function groupSources(items: TransferPlan[]) {
  const groups = new Map<string, { sourceInstanceId: string; accountId?: string; itemIds: string[] }>();
  for (const item of items) {
    const sourceInstanceId = item.source.instanceId ?? item.source.pluginId;
    const key = JSON.stringify([sourceInstanceId, item.source.accountId ?? null]);
    const group = groups.get(key) ?? { sourceInstanceId, ...(item.source.accountId ? { accountId: item.source.accountId } : {}), itemIds: [] };
    group.itemIds.push(item.id);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function groupTargets(items: TransferPlan[]) {
  const groups = new Map<string, { targetInstanceId: string; accountId?: string; projectId?: string; itemIds: string[] }>();
  for (const item of items) {
    const targetInstanceId = item.target.instanceId ?? item.target.pluginId;
    const key = JSON.stringify([targetInstanceId, item.target.accountId ?? null, item.target.projectId ?? null]);
    const group = groups.get(key) ?? {
      targetInstanceId,
      ...(item.target.accountId ? { accountId: item.target.accountId } : {}),
      ...(item.target.projectId ? { projectId: item.target.projectId } : {}),
      itemIds: [],
    };
    group.itemIds.push(item.id);
    groups.set(key, group);
  }
  return [...groups.values()];
}
