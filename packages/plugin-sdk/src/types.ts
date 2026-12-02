import type {
  AdapterManifest,
  BeginWriteParams,
  DiscoveryResult,
  HarnessDetection,
  IR,
  OperationStatus,
  PlanWriteInput,
  ReadSessionResult,
  ResumePlan,
  SessionPage,
  SessionQuery,
  SessionRef,
  VerificationReport,
  WriteOperation,
  WritePlan,
  WriteResult,
} from "@harnessbridge/protocol";

export interface AssetClient {
  readonly baseUrl: string;
  upload(assetId: string, data: Uint8Array, contentType?: string): Promise<{ assetId: string; sha256: string; size: number }>;
  head(assetId: string): Promise<{ assetId: string; size: number; mediaType?: string; sha256?: string }>;
  get(assetId: string, range?: { start: number; end?: number }): Promise<Uint8Array>;
  putChunk(assetId: string, offset: number, data: Uint8Array): Promise<{ offset: number; size: number }>;
  complete(assetId: string, sha256: string): Promise<{ assetId: string; sha256: string; size: number }>;
  delete(assetId: string): Promise<void>;
}

export interface PluginLogger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface PluginContext {
  readonly manifest: AdapterManifest;
  readonly assetClient: AssetClient;
  readonly signal: AbortSignal;
  readonly permissions: readonly string[];
  readonly effectiveCapabilities: readonly string[];
  reportProgress(progress: {
    operationId?: string;
    phase: string;
    completed?: number;
    total?: number;
    message?: string;
    data?: Record<string, unknown>;
  }): void;
  log: PluginLogger;
}

export interface BeginWriteOptions {
  operationId: string;
  idempotencyKey: string;
  planHash: string;
  signal?: AbortSignal;
}

export interface CommitWriteOptions {
  planHash?: string;
  signal?: AbortSignal;
}

export interface HarnessAdapter {
  readonly manifest: AdapterManifest;
  detect(ctx: PluginContext): Promise<HarnessDetection>;
  listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage>;
  readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult>;
  planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan>;
  beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation>;
  commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult>;
  verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport>;
  resumePlan(ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan>;
  rollbackWrite?(ctx: PluginContext, operation: WriteOperation): Promise<{ ok: boolean; operationId: string }>;
  operationStatus?(ctx: PluginContext, operationId: string): Promise<OperationStatus>;
  cancelOperation?(ctx: PluginContext, operationId: string): Promise<{ ok: boolean; operationId: string }>;
  dispose?(): Promise<void> | void;
}

export type PluginAdapter = HarnessAdapter;
export type Adapter = HarnessAdapter;
export type { BeginWriteParams, DiscoveryResult, IR, PlanWriteInput, ReadSessionResult, ResumePlan, SessionRef, VerificationReport, WriteOperation, WritePlan, WriteResult };
