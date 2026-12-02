export type JsonObject = Record<string, unknown>;

export type OperationState =
  | "DISCOVERED"
  | "SNAPSHOTTED"
  | "PLANNED"
  | "VALIDATED"
  | "READY"
  | "RESERVED"
  | "STAGED"
  | "WRITTEN"
  | "VERIFYING"
  | "COMMITTED"
  | "COMMIT_UNKNOWN"
  | "RESUMABLE"
  | "COMPLETED"
  | "ALREADY_CURRENT"
  | "DRY_RUN"
  | "FAILED"
  | "CANCELLED"
  | "ROLLED_BACK";

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  apiVersion: string;
  irVersions: string[];
  capabilities: string[];
  permissions: string[];
  roles: string[];
  health: "healthy" | "degraded" | "unavailable";
  description?: string;
  manifest?: JsonObject;
}

export interface SessionInfo {
  id: string;
  nativeId: string;
  title?: string;
  cwd?: string;
  projectId?: string;
  updatedAt?: string;
  sourceInstanceId?: string;
  metadata?: JsonObject;
}

export interface DiscoverInput {
  plugin: string;
  cwd?: string;
}

export interface DiscoverResult {
  plugin: PluginInfo;
  sessions: SessionInfo[];
  warnings?: string[];
}

export interface ReadInput {
  plugin: string;
  session: string;
  cwd?: string;
  assetsDir?: string;
}

export interface SessionIR {
  id: string;
  source: {
    sourceInstanceId: string;
    pluginId: string;
    pluginVersion: string;
    harnessId: string;
    nativeId: string;
    nativeVersion?: string;
    accountId?: string;
    locator: JsonObject;
    sourceRevision?: {
      algorithm: "sha256";
      value: string;
      strategy: "stat" | "content" | "wal" | "composite";
      computedAt: string;
    };
    fingerprint?: { algorithm: "sha256"; value: string };
  };
  title?: string;
  createdAt: string;
  updatedAt?: string;
  cwd?: {
    namespace: "windows" | "wsl" | "unc" | "posix" | "unknown";
    absolutePath: string;
    original: string;
  };
  metadata?: JsonObject;
}

export interface EntryIR {
  id: string;
  seq: number;
  role: "user" | "assistant" | "system";
  blocks: Array<JsonObject>;
  createdAt?: string;
  model?: string;
  source?: JsonObject;
}

export interface AssetIR {
  id: string;
  kind: "image" | "artifact" | "file" | "attachment";
  name: string;
  mediaType: string;
  size: number;
  sha256: string;
  storage: JsonObject;
}

export interface DegradationIR {
  id: string;
  capability?: string;
  strategy: "lossless" | "text-fallback" | "placeholder" | "skip" | "error";
  count: number;
  severity: "info" | "warning" | "error";
  path: string;
  message: string;
  details?: JsonObject;
}

export interface SessionDocument {
  irVersion: string;
  session: SessionIR;
  entries: EntryIR[];
  assets: AssetIR[];
  checkpoints?: JsonObject[];
  degradations: DegradationIR[];
  handoff?: JsonObject;
  extensions?: JsonObject;
}

export type TransferMode = "resume" | "native" | "handoff" | "archive";
export type ConflictPolicy = "skip" | "append" | "fork" | "overwrite";
export type BackupPolicy = "always" | "on-write" | "none";

export interface SessionRef {
  pluginId: string;
  nativeId: string;
  instanceId?: string;
  projectId?: string;
  title?: string;
}

export interface TransferStep {
  id: string;
  kind: "snapshot" | "transform" | "backup" | "write" | "verify" | "resume";
  title: string;
  destructive?: boolean;
  metadata?: JsonObject;
}

export interface LossItem {
  path: string;
  field: string;
  status: "preserved" | "transformed" | "degraded" | "omitted";
  reason: string;
  sourceCapability?: string;
  targetCapability?: string;
}

export interface TransferPlan {
  id: string;
  mode: TransferMode;
  source: SessionRef;
  target: SessionRef;
  steps: TransferStep[];
  losses: LossItem[];
  requiredCapabilities: string[];
  conflictPolicy: ConflictPolicy;
  backupPolicy: BackupPolicy;
  stableTransferKey: string;
  planHash: string;
  attempt: number;
  dryRun?: boolean;
  extensions?: JsonObject;
}

export interface PlanInput {
  source: string;
  target: string;
  input: SessionDocument;
  mode?: TransferMode;
  conflictPolicy?: ConflictPolicy;
  backupPolicy?: BackupPolicy;
  dryRun?: boolean;
}

export interface OperationEvent {
  at: string;
  type: string;
  message: string;
  data?: JsonObject;
}

export interface Operation {
  id: string;
  planId: string;
  planHash: string;
  state: OperationState;
  progress: number;
  mode: TransferMode;
  source: SessionRef;
  target: SessionRef & { nativeId: string };
  createdAt: string;
  updatedAt: string;
  dryRun: boolean;
  events: OperationEvent[];
  result?: JsonObject;
  error?: JsonObject;
}

export interface ApplyInput {
  plan: TransferPlan;
  yes?: boolean;
  nonInteractive?: boolean;
  dryRun?: boolean;
}

export interface VerificationCheck {
  name: string;
  ok: boolean;
  message: string;
  details?: JsonObject;
}

export interface VerificationResult {
  operationId: string;
  ok: boolean;
  checkedAt: string;
  checks: VerificationCheck[];
}

export interface ResumeInput {
  operationId: string;
  mode?: "native" | "handoff";
  dryRun?: boolean;
}

export interface ResumePlan {
  operationId: string;
  mode: "native" | "handoff";
  dryRun: boolean;
  launched: boolean;
  simulated: boolean;
  command?: string[];
  cwd?: string;
  prompt?: string;
  handoffFile?: string;
  reason?: string;
}

export interface ExportPackageInput {
  plugin: string;
  session: string;
  output: string;
  includeAssets?: boolean;
}

export interface ExportPackageResult {
  output: string;
  packageId: string;
  sessions: number;
  files: number;
}

export interface InspectPackageResult {
  manifest: JsonObject;
  sessions: Array<{ key: string; title?: string; entries: number; assets: number }>;
}

export interface ImportPackageInput {
  packagePath: string;
  target: string;
  targetPath?: string;
  pathMappings?: Array<{ from: string; to: string }>;
  conflictPolicy?: "skip" | "append" | "fork" | "overwrite";
  backupPolicy?: "always" | "on-write" | "none";
  dryRun?: boolean;
  yes?: boolean;
}

export interface ImportPackageResult {
  packageId: string;
  sessions: Array<{ key: string; sourceNativeId: string; targetNativeId?: string; operationId?: string; state?: string; title?: string }>;
  operations: Operation[];
}

export interface HarnessService {
  listPlugins(): Promise<PluginInfo[]>;
  discover(input: DiscoverInput): Promise<DiscoverResult>;
  read(input: ReadInput): Promise<SessionDocument>;
  plan(input: PlanInput): Promise<TransferPlan>;
  apply(input: { plan: TransferPlan; dryRun?: boolean }): Promise<Operation>;
  status(operationId: string): Promise<Operation>;
  verify(operationId: string): Promise<VerificationResult>;
  rollback(operationId: string): Promise<Operation>;
  resume(input: ResumeInput): Promise<ResumePlan>;
  cancel(operationId: string): Promise<Operation>;
  resolve?(operationId: string): Promise<Operation>;
  exportPackage?(input: ExportPackageInput): Promise<ExportPackageResult>;
  inspectPackage?(packagePath: string): Promise<InspectPackageResult>;
  importPackage?(input: ImportPackageInput): Promise<ImportPackageResult>;
}

export interface CliContext {
  service: HarnessService;
  env: NodeJS.ProcessEnv;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}
