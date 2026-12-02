import { z } from "zod";
import { CapabilitySchema, Sha256Schema, TimestampSchema } from "./manifest.js";
import { DegradationSchema, IRSchema, PathRefSchema, SourceFingerprintSchema } from "./ir.js";

export const SessionRefSchema = z.object({
  pluginId: z.string().min(1),
  instanceId: z.string().optional(),
  accountId: z.string().optional(),
  nativeId: z.string().optional(),
  projectId: z.string().optional(),
  path: PathRefSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const SessionQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.number().int().positive().max(1000).optional(),
  search: z.string().optional(),
  projectId: z.string().optional(),
  since: TimestampSchema.optional(),
  until: TimestampSchema.optional(),
  includeArchived: z.boolean().optional(),
  includeSubagents: z.boolean().optional(),
  filters: z.record(z.string(), z.unknown()).optional(),
});

export const SessionSummarySchema = z.object({
  id: z.string().min(1),
  nativeId: z.string().min(1),
  title: z.string().optional(),
  projectRef: z.object({ stableProjectKey: z.string(), name: z.string().optional() }).optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema.optional(),
  messageCount: z.number().int().nonnegative().optional(),
  model: z.string().optional(),
  lifecycle: z.enum(["active", "archived", "deleted"]).optional(),
  sourcePresence: z.enum(["present", "missing", "tombstoned"]).optional(),
  sessionKind: z.enum(["main", "fork", "subagent"]).optional(),
  sessionMode: z.enum(["chat", "project"]).optional(),
  path: PathRefSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const SessionPageSchema = z.object({
  sessions: z.array(SessionSummarySchema),
  nextCursor: z.string().nullable(),
  snapshotId: z.string().optional(),
  total: z.number().int().nonnegative().optional(),
});

export const HarnessDetectionSchema = z.object({
  installed: z.boolean(),
  healthy: z.boolean(),
  harnessId: z.string(),
  version: z.string().optional(),
  executable: z.string().optional(),
  storageRoots: z.array(PathRefSchema),
  accounts: z.array(z.object({ id: z.string(), name: z.string().optional() })).optional(),
  limitations: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const DiscoveryResultSchema = z.object({
  pluginId: z.string(),
  detection: HarnessDetectionSchema,
  sessions: SessionPageSchema,
  capabilities: z.array(CapabilitySchema),
  permissions: z.array(z.string()),
});

export const ReadSessionResultSchema = z.object({
  ir: IRSchema,
  degradations: z.array(DegradationSchema).optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export const LossItemSchema = z.object({
  path: z.string(),
  field: z.string(),
  status: z.enum(["preserved", "transformed", "degraded", "omitted"]),
  reason: z.string(),
  sourceCapability: CapabilitySchema.optional(),
  targetCapability: CapabilitySchema.optional(),
});

export const TransferStepSchema = z.object({
  id: z.string().min(1),
  action: z.string().min(1),
  sourceRef: SessionRefSchema.optional(),
  targetRef: SessionRefSchema.optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  dependsOn: z.array(z.string()).optional(),
});

export const TransferModeSchema = z.enum(["resume", "native", "handoff", "archive"]);
export const MigrationTargetModeSchema = z.enum(["reuse-source-project", "choose-existing", "custom-path"]);
export const ConflictPolicySchema = z.enum(["skip", "append", "fork", "overwrite"]);
export const BackupPolicySchema = z.enum(["always", "on-write", "none"]);

export const TransferPlanSchema = z.object({
  id: z.string().min(1),
  mode: TransferModeSchema,
  source: SessionRefSchema,
  target: SessionRefSchema,
  steps: z.array(TransferStepSchema),
  losses: z.array(LossItemSchema),
  requiredCapabilities: z.array(CapabilitySchema),
  conflictPolicy: ConflictPolicySchema,
  backupPolicy: BackupPolicySchema,
  stableTransferKey: Sha256Schema,
  planHash: Sha256Schema,
  planHashVersion: z.literal("2").optional(),
  attempt: z.number().int().positive(),
  sourceRevisionHash: Sha256Schema.optional(),
  sourceFingerprint: SourceFingerprintSchema.optional(),
  sourceMode: z.enum(["live", "snapshot"]).optional(),
  targetBaselineHash: Sha256Schema.optional(),
  policyHash: Sha256Schema.optional(),
  transformerVersion: z.string().optional(),
  selectionId: z.string().optional(),
  estimatedBytes: z.number().int().nonnegative().optional(),
  createdAt: TimestampSchema.optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export const ProjectMappingSchema = z.object({
  sourceProjectKey: z.string().min(1),
  target: z.object({
    targetInstanceId: z.string().min(1),
    targetAccountId: z.string().optional(),
    nativeProjectId: z.string().optional(),
    displayName: z.string().min(1),
    rootPath: PathRefSchema.optional(),
  }),
  strategy: z.enum(["reuse_id", "reuse_path", "reuse_name_confirmed", "create", "ungrouped", "flatten"]),
  confidence: z.number().min(0).max(1),
  confirmedBy: z.string().optional(),
  confirmedAt: TimestampSchema.optional(),
});

export const BatchTransferPlanSchema = z.object({
  batchId: z.string().min(1),
  id: z.string().optional(),
  mode: TransferModeSchema,
  items: z.array(TransferPlanSchema).min(1),
  sourceGroups: z.array(
    z.object({ sourceInstanceId: z.string(), accountId: z.string().optional(), itemIds: z.array(z.string()).min(1) }),
  ),
  targetGroups: z.array(
    z.object({
      targetInstanceId: z.string(),
      accountId: z.string().optional(),
      projectId: z.string().optional(),
      itemIds: z.array(z.string()).min(1),
    }),
  ),
  projectMappings: z.array(ProjectMappingSchema).optional(),
  policyHash: Sha256Schema,
  manifests: z.array(z.string()),
});

export const SelectionSetSchema = z.object({
  selectionId: z.string().min(1),
  sourceFilters: z.record(z.string(), z.unknown()),
  filterHash: Sha256Schema,
  querySnapshotId: z.string().min(1),
  selectedSessionKeys: z.array(Sha256Schema),
  excludedSessionKeys: z.array(Sha256Schema),
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema.optional(),
});

export const WriteOptionsSchema = z.object({
  conflictPolicy: ConflictPolicySchema.optional(),
  backupPolicy: BackupPolicySchema.optional(),
  dryRun: z.boolean().optional(),
  targetMode: MigrationTargetModeSchema.optional(),
  targetProjectId: z.string().optional(),
  targetPath: z.string().optional(),
  transformerVersion: z.string().optional(),
  policy: z.record(z.string(), z.unknown()).optional(),
});

export const PlanWriteInputSchema = z.object({
  ir: IRSchema,
  target: SessionRefSchema,
  options: WriteOptionsSchema.optional(),
  sourceRevisionHash: Sha256Schema.optional(),
  sourceFingerprint: SourceFingerprintSchema.optional(),
  targetBaselineHash: Sha256Schema.optional(),
});

export const WritePlanSchema = z.object({
  id: z.string().min(1),
  mode: TransferModeSchema,
  source: SessionRefSchema,
  target: SessionRefSchema,
  losses: z.array(LossItemSchema),
  degradations: z.array(DegradationSchema).optional(),
  requiredCapabilities: z.array(CapabilitySchema),
  assetRequirements: z.array(z.object({ assetId: z.string(), sha256: Sha256Schema, size: z.number().int().nonnegative() })),
  sourceFingerprint: SourceFingerprintSchema.optional(),
  estimatedBytes: z.number().int().nonnegative().optional(),
  dryRun: z.boolean().optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export const WriteOperationSchema = z.object({
  operationId: z.string().min(1),
  journalToken: z.string().min(1),
  state: z.enum(["STAGED", "READY", "COMMIT_UNKNOWN", "FAILED", "CANCELLED"]),
  target: SessionRefSchema.optional(),
  resumeToken: z.string().optional(),
  createdAt: TimestampSchema,
});

export const VerificationCheckSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  expected: z.unknown().optional(),
  actual: z.unknown().optional(),
  message: z.string().optional(),
});

export const VerificationReportSchema = z.object({
  ok: z.boolean(),
  checks: z.array(VerificationCheckSchema),
  degradations: z.array(DegradationSchema),
  verifiedAt: TimestampSchema,
  target: SessionRefSchema.optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export const WriteResultSchema = z.object({
  operationId: z.string().min(1),
  state: z.enum(["WRITTEN", "COMMITTED", "ALREADY_CURRENT", "FAILED"]),
  target: SessionRefSchema,
  manifestId: z.string().optional(),
  committedAt: TimestampSchema,
  verification: VerificationReportSchema.optional(),
});

export const ResumePlanSchema = z.object({
  mode: z.enum(["native", "handoff"]),
  pluginId: z.string().min(1),
  nativeId: z.string().optional(),
  command: z
    .object({
      executableId: z.string().min(1),
      argv: z.array(z.string()),
      cwd: PathRefSchema.optional(),
      env: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  handoff: z.object({ content: z.string(), path: PathRefSchema.optional(), assetId: z.string().optional() }).optional(),
  dryRun: z.boolean().optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export const OperationStateSchema = z.enum([
  "DISCOVERED",
  "SNAPSHOTTED",
  "PLANNED",
  "VALIDATED",
  "READY",
  "RESERVED",
  "STAGED",
  "WRITTEN",
  "VERIFYING",
  "COMMITTED",
  "RESUMABLE",
  "COMPLETED",
  "ALREADY_CURRENT",
  "SOURCE_MISSING",
  "TOMBSTONED",
  "ARCHIVED",
  "DRY_RUN",
  "COMMIT_UNKNOWN",
  "FAILED",
  "CANCELLED",
  "ROLLED_BACK",
]);

export type SessionRef = z.infer<typeof SessionRefSchema>;
export type SessionQuery = z.infer<typeof SessionQuerySchema>;
export type SessionSummary = z.infer<typeof SessionSummarySchema>;
export type SessionPage = z.infer<typeof SessionPageSchema>;
export type HarnessDetection = z.infer<typeof HarnessDetectionSchema>;
export type DiscoveryResult = z.infer<typeof DiscoveryResultSchema>;
export type ReadSessionResult = z.infer<typeof ReadSessionResultSchema>;
export type LossItem = z.infer<typeof LossItemSchema>;
export type TransferStep = z.infer<typeof TransferStepSchema>;
export type TransferMode = z.infer<typeof TransferModeSchema>;
export type MigrationTargetMode = z.infer<typeof MigrationTargetModeSchema>;
export type ConflictPolicy = z.infer<typeof ConflictPolicySchema>;
export type BackupPolicy = z.infer<typeof BackupPolicySchema>;
export type TransferPlan = z.infer<typeof TransferPlanSchema>;
export type ProjectMapping = z.infer<typeof ProjectMappingSchema>;
export type BatchTransferPlan = z.infer<typeof BatchTransferPlanSchema>;
export type SelectionSet = z.infer<typeof SelectionSetSchema>;
export type WriteOptions = z.infer<typeof WriteOptionsSchema>;
export type PlanWriteInput = z.infer<typeof PlanWriteInputSchema>;
export type WritePlan = z.infer<typeof WritePlanSchema>;
export type WriteOperation = z.infer<typeof WriteOperationSchema>;
export type VerificationCheck = z.infer<typeof VerificationCheckSchema>;
export type VerificationReport = z.infer<typeof VerificationReportSchema>;
export type WriteResult = z.infer<typeof WriteResultSchema>;
export type ResumePlan = z.infer<typeof ResumePlanSchema>;
export type OperationState = z.infer<typeof OperationStateSchema>;
