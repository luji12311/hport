export type PageId = 'library' | 'migrate' | 'transfer' | 'history' | 'plugins' | 'settings';
export type ThemeName = 'dark' | 'light';
export type InterfaceMode = 'mass' | 'pro';
export type RuntimeMode = 'real' | 'preview';
export type MigrationVerificationLevel = 'WRITTEN' | 'LISTED' | 'OPENABLE' | 'RESUMABLE';
export type MigrationItemStatus = 'pending' | 'running' | 'success' | 'failed' | 'rolled_back';

export interface RuntimeInfo {
  mode: RuntimeMode;
  label: string;
  detail?: string;
}

export interface Tool {
  id: string;
  name: string;
  shortName: string;
  color: string;
  icon?: string;
  logoUrl?: string;
  sessionCount: number;
  connected: boolean;
  writable: boolean;
  running: boolean;
  recommended?: boolean;
  version?: string;
  dataPath?: string;
  description?: string;
  kind?: 'cli' | 'ide' | 'desktop';
}

export interface Project {
  id: string;
  name: string;
  path?: string;
  description?: string;
}

export type ConversationStatus =
  | 'ready'
  | 'degraded'
  | 'sensitive'
  | 'migrated'
  | 'locked'
  | 'error'
  | 'archived'
  | 'deleted';

export interface Conversation {
  id: string;
  sourceId: string;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  title: string;
  preview: string;
  updatedAt: string;
  messageCount: number;
  attachmentCount: number;
  status: ConversationStatus;
  disabled?: boolean;
  disabledReason?: string;
  model?: string;
  path?: string;
  sessionKind?: "main" | "subagent" | "fork";
  sessionMode?: 'chat' | 'project';
  sensitiveCount?: number;
  lifecycle?: 'active' | 'archived' | 'deleted';
}

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt?: string;
  thinking?: string;
  toolCalls?: Array<{
    name: string;
    command: string;
    output: string;
  }>;
}

export interface ConversationDetail extends Conversation {
  messages: ConversationMessage[];
}

export type MigrationTargetMode = 'reuse-source-project' | 'choose-existing' | 'custom-path';

export interface MigrationOptions {
  duplicatePolicy: 'copy' | 'skip' | 'overwrite';
  backup: boolean;
  sensitiveInfo: 'prompt' | 'redact' | 'stop';
  sensitiveInfoConfirmed?: boolean;
  concurrency: number;
  failurePolicy: 'pause' | 'continue';
  targetMode?: MigrationTargetMode;
  targetProjectId?: string;
  targetPath?: string;
}

export interface MigrationRequest {
  sourceId: string;
  targetId: string;
  conversationIds: string[];
  options: MigrationOptions;
  targetMode?: MigrationTargetMode;
  targetProjectId?: string;
  targetPath?: string;
}

export interface SensitiveInfoMatch {
  conversationId: string;
  kind: 'api_key' | 'token' | 'private_key' | 'password' | 'internal_url';
  count: number;
  redactedSamples: string[];
}

export interface MigrationPreflightItem {
  conversationId: string;
  readable: boolean;
  degraded: boolean;
  sensitiveCount: number;
  canMigrate: boolean;
  warnings: string[];
}

export interface MigrationTargetLocation {
  mode: MigrationTargetMode;
  projectId?: string;
  path?: string;
  description: string;
  resolved: boolean;
}

export interface MigrationCheck {
  id: string;
  sourceId: string;
  targetId: string;
  conversationIds: string[];
  runtimeMode: RuntimeMode;
  preservedCount: number;
  degradedCount: number;
  sensitiveCount: number;
  originalKept: true;
  backupPath: string;
  targetRunning: boolean;
  canStart: boolean;
  warnings: string[];
  capabilities: string[];
  missingCapabilities: string[];
  targetLocation: MigrationTargetLocation;
  sensitiveMatches: SensitiveInfoMatch[];
  requiresSensitiveConfirmation: boolean;
  items: MigrationPreflightItem[];
  capabilitySummary: Array<{
    label: string;
    tone: 'success' | 'warning' | 'neutral';
    detail: string;
  }>;
}

export interface MigrationProgress {
  taskId: string;
  progress: number;
  stage: string;
  completed: number;
  failed: number;
  total: number;
  currentConversationId?: string;
  message?: string;
}

export interface MigrationVerificationCheck {
  level: MigrationVerificationLevel;
  ok: boolean;
  detail: string;
  checkedAt?: string;
}

export interface MigrationItemResult {
  conversationId: string;
  operationId?: string;
  status: MigrationItemStatus;
  verificationLevel?: MigrationVerificationLevel;
  verificationChecks?: MigrationVerificationCheck[];
  targetConversationId?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
  backupId?: string;
}

export interface MigrationRollbackResult {
  rolledBackConversationIds: string[];
  failedConversationIds: string[];
  errors: string[];
}

export type MigrationStatus = 'running' | 'success' | 'partial' | 'failed' | 'rolled_back';

export interface MigrationRecord {
  id: string;
  sourceId: string;
  targetId: string;
  conversationIds: string[];
  runtimeMode: RuntimeMode;
  status: MigrationStatus;
  progress: number;
  createdAt: string;
  completedAt?: string;
  durationSeconds?: number;
  message?: string;
  error?: string;
  backupPath?: string;
  verificationLevel?: MigrationVerificationLevel;
  verificationChecks?: MigrationVerificationCheck[];
  items?: MigrationItemResult[];
  operationIds?: string[];
  failedConversationIds?: string[];
  rollback?: MigrationRollbackResult;
}

export interface AppSettings {
  theme: ThemeName;
  accentColor: string;
  mode: InterfaceMode;
  autoScan: boolean;
  autoBackup: boolean;
  notifications: boolean;
  sensitiveInfo: 'prompt' | 'redact' | 'stop';
  diagnosticsEnabled: boolean;
  defaultSourceId: string;
  defaultTargetId: string;
  reduceMotion: boolean;
  concurrency: number;
  logLevel: 'error' | 'warn' | 'info' | 'debug';
  dataPath: string;
  toolStyles?: Record<string, { shortName?: string; color?: string; icon?: string }>;
}

export interface ListConversationsOptions {
  sourceId?: string;
  query?: string;
  projectId?: string;
  lifecycle?: 'active' | 'archived' | 'deleted' | 'all';
}

export type PluginSource = 'builtin' | 'external';
export type PluginStatus = 'enabled' | 'disabled' | 'error';

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  source: PluginSource;
  enabled: boolean;
  status: PluginStatus;
  canToggle: boolean;
  capabilities: string[];
  directory?: string;
  path?: string;
  error?: string;
}

export interface PluginStoreItem {
  id: string;
  name: string;
  description: string;
  icon: string;
  directory: string;
  version: string;
}

export interface PluginStoreCatalog {
  version: number;
  plugins: PluginStoreItem[];
}

export interface InstallPluginRequest {
  source: 'local' | 'github' | 'gitcode';
  url?: string;
}

export interface ExportTransferPackageRequest {
  sourceId: string;
  conversationIds: string[];
  includeAssets?: boolean;
}

export interface ExportTransferPackageResult {
  output: string;
  packageId: string;
  sessions: number;
  files: number;
}

export interface TransferPackageSessionInfo {
  key: string;
  title?: string;
  entries: number;
  assets: number;
  sourcePluginId: string;
  sourceHarnessId: string;
  sourceNativeId: string;
}

export interface InspectTransferPackageResult {
  packagePath: string;
  packageId: string;
  sessions: TransferPackageSessionInfo[];
}

export interface ImportTransferPackageRequest {
  packagePath: string;
  targetId: string;
  targetPath?: string;
}

export interface ImportedTransferSessionInfo {
  key: string;
  sourceNativeId: string;
  targetNativeId?: string;
  operationId?: string;
  state?: string;
  title?: string;
}

export interface ImportTransferPackageResult {
  packageId: string;
  sessions: ImportedTransferSessionInfo[];
}

export interface ConversationAdminResult {
  conversationId: string;
  titleOverride?: string;
  lifecycle: 'active' | 'archived' | 'deleted';
  previousLifecycle?: 'active' | 'archived' | 'deleted';
  updatedAt: string;
}

export interface HarnessBridgeApi {
  getRuntimeInfo(): Promise<RuntimeInfo>;
  getTools(): Promise<Tool[]>;
  listConversations(options?: ListConversationsOptions): Promise<Conversation[]>;
  getConversation(id: string): Promise<ConversationDetail>;
  inspectMigration(request: MigrationRequest): Promise<MigrationCheck>;
  startMigration(
    request: MigrationRequest,
    onProgress?: (progress: MigrationProgress) => void,
  ): Promise<MigrationRecord>;
  getMigrationHistory(): Promise<MigrationRecord[]>;
  getSettings(): Promise<AppSettings>;
  saveSettings(settings: AppSettings): Promise<AppSettings>;
  closeTarget(toolId: string): Promise<void>;
  openTarget(toolId: string): Promise<void>;
  rollbackMigration(recordId: string): Promise<MigrationRecord>;
  listPlugins(): Promise<PluginInfo[]>;
  installPlugin(request?: InstallPluginRequest): Promise<PluginInfo | null>;
  installStorePlugin(pluginId: string): Promise<PluginInfo>;
  setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginInfo>;
  openPluginDirectory(): Promise<void>;
  exportTransferPackage(request: ExportTransferPackageRequest): Promise<ExportTransferPackageResult>;
  inspectTransferPackage(): Promise<InspectTransferPackageResult | null>;
  importTransferPackage(request: ImportTransferPackageRequest): Promise<ImportTransferPackageResult>;
  renameConversation(conversationId: string, title: string): Promise<ConversationAdminResult>;
  setConversationLifecycle(conversationId: string, lifecycle: 'active' | 'archived' | 'deleted'): Promise<ConversationAdminResult>;
}

declare global {
  interface Window {
    harnessbridge?: Partial<HarnessBridgeApi>;
  }
}
