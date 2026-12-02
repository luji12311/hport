import { z } from "zod";
import { CapabilitySchema, IrVersionSchema, ApiVersionSchema, LimitsSchema, PermissionSchema, RpcMethodSchema } from "./manifest.js";
import { DegradationSchema } from "./ir.js";
import {
  DiscoveryResultSchema,
  OperationStateSchema,
  PlanWriteInputSchema,
  ReadSessionResultSchema,
  ResumePlanSchema,
  SessionQuerySchema,
  SessionRefSchema,
  TransferModeSchema,
  VerificationReportSchema,
  WriteOperationSchema,
  WritePlanSchema,
  WriteResultSchema,
} from "./transfer.js";

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.string().min(1),
  method: RpcMethodSchema,
  params: z.unknown().optional(),
});

export const JsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: RpcMethodSchema,
  params: z.unknown().optional(),
});

export const RpcErrorDataSchema = z.object({
  domainCode: z.string().min(1),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional(),
  degradations: z.array(DegradationSchema).optional(),
  traceId: z.string().optional(),
});

export const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: RpcErrorDataSchema.optional(),
});

export const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.string().nullable(),
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional(),
});

export const InitializeParamsSchema = z.object({
  protocolVersion: z.literal("1.0"),
  apiVersion: ApiVersionSchema,
  irVersions: z.array(IrVersionSchema).min(1),
  permissions: z.array(PermissionSchema),
  limits: z.object({
    maxRpcFrameBytes: z.number().int().positive(),
    maxSessionBytes: z.number().int().positive(),
    maxAssetBytes: z.number().int().positive(),
    operationTimeoutMs: z.number().int().positive(),
  }),
  hostCapabilities: z.array(z.string()),
  assetGateway: z.object({ baseUrl: z.string().url(), tokenRef: z.string().min(1) }).optional(),
});

export const InitializeResultSchema = z.object({
  protocolVersion: z.literal("1.0").optional(),
  selectedApiVersion: ApiVersionSchema,
  selectedIrVersion: IrVersionSchema,
  effectiveCapabilities: z.array(CapabilitySchema),
  effectiveLimits: LimitsSchema.optional(),
  limitations: z.array(z.string()),
  pluginInfo: z.object({ id: z.string(), version: z.string() }),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export const DiscoverParamsSchema = z.object({ query: SessionQuerySchema.optional(), cwd: z.unknown().optional() });
export const ReadParamsSchema = z.object({ ref: SessionRefSchema });
export const PlanWriteParamsSchema = z.object({ input: PlanWriteInputSchema });
export const BeginWriteParamsSchema = z.object({
  operationId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  planHash: z.string().regex(/^[a-f0-9]{64}$/i),
  plan: WritePlanSchema,
});
export const CommitWriteParamsSchema = z.object({ journalToken: z.string().min(1), planHash: z.string().optional() });
export const RollbackWriteParamsSchema = z.object({ operationId: z.string().min(1), journalToken: z.string().optional() });
export const VerifyParamsSchema = z.object({
  ref: SessionRefSchema,
  expected: z.object({ planHash: z.string().optional(), sourceRevisionHash: z.string().optional() }).optional(),
});
export const ResumePlanParamsSchema = z.object({ ref: SessionRefSchema, mode: TransferModeSchema.optional(), dryRun: z.boolean().optional() });
export const OperationStatusParamsSchema = z.object({ operationId: z.string().min(1) });
export const OperationCancelParamsSchema = z.object({ operationId: z.string().min(1) });
export const ProgressParamsSchema = z.object({
  operationId: z.string().optional(),
  phase: z.string(),
  completed: z.number().nonnegative().optional(),
  total: z.number().nonnegative().optional(),
  message: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export const LogParamsSchema = z.object({
  level: z.enum(["debug", "info", "warn", "error"]),
  message: z.string(),
  operationId: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

export const RpcParamsSchemas = {
  initialize: InitializeParamsSchema,
  shutdown: z.object({}).optional(),
  "harness.discover": DiscoverParamsSchema,
  "harness.read": ReadParamsSchema,
  "harness.planWrite": PlanWriteParamsSchema,
  "harness.beginWrite": BeginWriteParamsSchema,
  "harness.commitWrite": CommitWriteParamsSchema,
  "harness.rollbackWrite": RollbackWriteParamsSchema,
  "harness.verify": VerifyParamsSchema,
  "harness.resume.plan": ResumePlanParamsSchema,
  "operation.cancel": OperationCancelParamsSchema,
  "operation.status": OperationStatusParamsSchema,
  progress: ProgressParamsSchema,
  log: LogParamsSchema,
  detect: z.object({}).optional(),
  listSessions: z.object({ query: SessionQuerySchema.optional() }),
  readSession: ReadParamsSchema,
  planWrite: PlanWriteParamsSchema,
  beginWrite: BeginWriteParamsSchema,
  commitWrite: CommitWriteParamsSchema,
  rollbackWrite: RollbackWriteParamsSchema,
  verifySession: VerifyParamsSchema,
  resumePlan: ResumePlanParamsSchema,
  dispose: z.object({}).optional(),
} as const;

export const OperationStatusSchema = z.object({
  operationId: z.string(),
  state: OperationStateSchema,
  progress: z.number().min(0).max(1).optional(),
  message: z.string().optional(),
  updatedAt: z.string(),
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional(),
});

export const RpcResultSchemas = {
  initialize: InitializeResultSchema,
  shutdown: z.object({ ok: z.boolean() }),
  "harness.discover": DiscoveryResultSchema,
  "harness.read": ReadSessionResultSchema,
  "harness.planWrite": WritePlanSchema,
  "harness.beginWrite": WriteOperationSchema,
  "harness.commitWrite": WriteResultSchema,
  "harness.rollbackWrite": z.object({ ok: z.boolean(), operationId: z.string() }),
  "harness.verify": VerificationReportSchema,
  "harness.resume.plan": ResumePlanSchema,
  "operation.cancel": z.object({ ok: z.boolean(), operationId: z.string() }),
  "operation.status": OperationStatusSchema,
};

export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;
export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;
export type JsonRpcError = z.infer<typeof JsonRpcErrorSchema>;
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;
export type InitializeParams = z.infer<typeof InitializeParamsSchema>;
export type InitializeResult = z.infer<typeof InitializeResultSchema>;
export type BeginWriteParams = z.infer<typeof BeginWriteParamsSchema>;
export type OperationStatus = z.infer<typeof OperationStatusSchema>;
