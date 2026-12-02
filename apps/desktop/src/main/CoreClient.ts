import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import v8 from "node:v8";
import { app, BrowserWindow, dialog } from "electron";
import {
  createHarnessBridge,
  type HarnessBridge,
  type OperationRecord,
  type PlanTransferRequest,
} from "@harnessbridge/core";
import type {
  IR,
  OperationState,
  SessionRef,
  TransferPlan,
} from "@harnessbridge/protocol";
import type { HarnessAdapter } from "@harnessbridge/plugin-sdk";
import claudeCodeAdapter from "@harnessbridge/adapter-claude-code";
import codexAdapter from "@harnessbridge/adapter-codex";
import dshAdapter from "@harnessbridge/adapter-dsh";
import antigravityAdapter from "@harnessbridge/adapter-antigravity";
import almaAdapter from "@harnessbridge/adapter-alma";
import type {
  AppSettings,
  Conversation,
  ConversationDetail,
  ConversationMessage,
  ExportTransferPackageRequest,
  ExportTransferPackageResult,
  ImportTransferPackageRequest,
  ImportTransferPackageResult,
  InspectTransferPackageResult,
  ListConversationsOptions,
  ConversationAdminResult,
  MigrationCheck,
  MigrationItemResult,
  MigrationProgress,
  MigrationRecord,
  MigrationRequest,
  MigrationTargetLocation,
  MigrationVerificationCheck,
  MigrationVerificationLevel,
  PluginInfo,
  RuntimeInfo,
  SensitiveInfoMatch,
  Tool,
} from "../shared/types";
import { PluginManager } from "./plugins";
import { normalizePersistedSettings } from "./settings";
import { debugLog } from "./debug-log";
import {
  inspectAntigravityRuntime,
  resolveAntigravityAppExecutable,
} from "./antigravity-runtime";
import { RedactedSourceAdapter } from "./RedactedSourceAdapter";
import {
  conversationIdFromOperation,
  formatMigrationError,
  formatOperationError,
  hasCommittedWrite,
  highestVerificationLevel,
  lowestVerificationLevel,
  migrationFailureSummary,
  normalizeMigrationRecord,
  redactSensitiveIr,
  scanSensitiveIr,
  scanSensitiveText,
  statusFromOperationState,
  verificationRank,
} from "./migration-verification";

interface AdapterBinding {
  harnessId: string;
  pluginId: string;
  name: string;
  shortName: string;
  color: string;
  logoUrl?: string;
  kind?: 'cli' | 'ide' | 'desktop';
  adapter: HarnessAdapter;
  external?: boolean;
}

interface PersistedGuiSettings {
  version: 1;
  settings: Partial<AppSettings>;
}

v8.setFlagsFromString("--expose-gc");
const collectGarbage = (globalThis as typeof globalThis & { gc?: () => void }).gc;
const execFileAsync = promisify(execFile);
const DISCOVERY_TTL_MS = 10 * 60_000;

const builtinBindings: AdapterBinding[] = [
  {
    harnessId: "claude-code",
    pluginId: claudeCodeAdapter.manifest.id,
    name: "Claude Code",
    shortName: "CC",
    color: "#d2a8ff",
    logoUrl: "./tools/claude-code.svg",
    kind: "cli",
    adapter: claudeCodeAdapter,
  },
  {
    harnessId: "codex",
    pluginId: codexAdapter.manifest.id,
    name: "Codex",
    shortName: "CX",
    color: "#7ee7a8",
    logoUrl: "./tools/codex.svg",
    kind: "cli",
    adapter: codexAdapter,
  },
  {
    harnessId: "dsh",
    pluginId: dshAdapter.manifest.id,
    name: "DeepSeek Harness",
    shortName: "DS",
    color: "#3ec6f0",
    logoUrl: "./tools/deepseek.svg",
    kind: "desktop",
    adapter: dshAdapter,
  },
  {
    harnessId: "antigravity",
    pluginId: antigravityAdapter.manifest.id,
    name: "Antigravity",
    shortName: "AG",
    color: "#8b5cf6",
    logoUrl: "./tools/antigravity.png",
    kind: "ide",
    adapter: antigravityAdapter,
  },
  {
    harnessId: "alma",
    pluginId: almaAdapter.manifest.id,
    name: "Alma",
    shortName: "AL",
    color: "#f59e0b",
    logoUrl: "./tools/alma.png",
    kind: "desktop",
    adapter: almaAdapter,
  },
];

const pluginToolIdentities: Record<string, { harnessId: string; name: string; shortName: string; color: string; logoUrl?: string; kind: 'cli' | 'ide' | 'desktop' }> = {
  "com.harnessbridge.plugin.antigravity-native": { harnessId: "antigravity", name: "Antigravity", shortName: "AG", color: "#8b5cf6", logoUrl: "./tools/antigravity.png", kind: "ide" },
  "com.harnessbridge.plugin.codex": { harnessId: "codex", name: "Codex", shortName: "CX", color: "#7ee7a8", logoUrl: "./tools/codex.svg", kind: "cli" },
  "com.harnessbridge.plugin.claude-code": { harnessId: "claude-code", name: "Claude Code", shortName: "CC", color: "#d2a8ff", logoUrl: "./tools/claude-code.svg", kind: "cli" },
  "com.harnessbridge.plugin.trae": { harnessId: "trae", name: "TRAE", shortName: "TR", color: "#5eead4", logoUrl: "./tools/trae.png", kind: "ide" },
  "com.harnessbridge.plugin.cursor": { harnessId: "cursor", name: "Cursor", shortName: "CU", color: "#111111", logoUrl: "./tools/cursor.png", kind: "ide" },
  "com.harnessbridge.plugin.pi": { harnessId: "pi", name: "Pi", shortName: "PI", color: "#f4b860", logoUrl: "./tools/pi.svg", kind: "cli" },
  "com.harnessbridge.plugin.workbuddy": { harnessId: "workbuddy", name: "WorkBuddy", shortName: "WB", color: "#5eead4", logoUrl: "./tools/workbuddy.svg", kind: "ide" },
  "com.harnessbridge.plugin.qwen-code": { harnessId: "qwen-code", name: "Qwen Code", shortName: "QW", color: "#7c3aed", logoUrl: "./tools/qwen-code.png", kind: "cli" },
  "com.harnessbridge.plugin.opencode": { harnessId: "opencode", name: "OpenCode", shortName: "OC", color: "#111827", logoUrl: "./tools/opencode.png", kind: "cli" },
  "com.harnessbridge.plugin.aider": { harnessId: "aider", name: "Aider", shortName: "AI", color: "#14b8a6", logoUrl: "./tools/aider.png", kind: "cli" },
  "com.harnessbridge.plugin.continue": { harnessId: "continue", name: "Continue", shortName: "CN", color: "#f59e0b", logoUrl: "./tools/continue.png", kind: "cli" },
};

function localizedText(value: Record<string, string>, fallback: string): string {
  return value["zh-CN"] ?? value.en ?? Object.values(value)[0] ?? fallback;
}

function pluginInfoFromBinding(binding: AdapterBinding, directory: string): PluginInfo {
  const manifest = binding.adapter.manifest;
  return {
    id: manifest.id,
    name: binding.name,
    version: manifest.version,
    description: localizedText(manifest.description, ""),
    source: "builtin",
    enabled: true,
    status: "enabled",
    canToggle: false,
    capabilities: [...manifest.capabilities],
    directory,
  };
}

function externalBinding(
  manifest: AdapterBinding["adapter"]["manifest"],
  adapter: HarnessAdapter,
): AdapterBinding {
  const name = localizedText(manifest.name, manifest.id);
  return {
    harnessId: manifest.id,
    pluginId: manifest.id,
    name,
    shortName: name.slice(0, 2).toUpperCase(),
    color: "#9ecbff",
    kind: manifest.extensions?.harnessKind === "ide" ? "ide" : manifest.extensions?.harnessKind === "desktop" ? "desktop" : "cli",
    adapter,
    external: true,
  };
}

const terminalStates = new Set<OperationState>([
  "COMPLETED",
  "ALREADY_CURRENT",
  "FAILED",
  "CANCELLED",
  "ROLLED_BACK",
  "COMMIT_UNKNOWN",
]);

function clone<T>(value: T): T {
  return structuredClone(value);
}

function textFromBlocks(blocks: IR["entries"][number]["blocks"]): string {
  return blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && "text" in item) return String(item.text ?? "");
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

type Discovery = Awaited<ReturnType<HarnessBridge["discover"]>>[number];

export class CoreClient {
  private readonly bridge: HarnessBridge;
  private readonly settingsPath: string;
  private readonly pluginManager: PluginManager;
  private settings: AppSettings;
  private bindings: AdapterBinding[];
  private readonly redactedSourceAdapter = new RedactedSourceAdapter();
  private readonly migrationHistoryPath: string;
  private readonly discoveryCachePath: string;
  private readonly batchHistory = new Map<string, MigrationRecord>();
  private readonly discoveryCache = new Map<string, { promise: Promise<Discovery | undefined>; cachedAt: number; refreshing?: boolean }>();
  private readonly discoveryTimeoutMs = 8_000;

  constructor(userDataPath: string) {
    let dataDir = userDataPath;
    try {
      mkdirSync(dataDir, { recursive: true });
    } catch {
      dataDir = path.join(os.tmpdir(), "harnessbridge");
      mkdirSync(dataDir, { recursive: true });
    }
    this.settingsPath = path.join(dataDir, "gui-settings.json");
    this.migrationHistoryPath = path.join(dataDir, "migration-history.json");
    this.discoveryCachePath = path.join(dataDir, "discovery-cache.json");
    this.loadDiscoveryCache();
    this.settings = this.readSettings();
    this.bindings = builtinBindings.map((binding) => ({ ...binding }));
    this.readMigrationHistory();
    this.bridge = createHarnessBridge({
      adapters: [
        ...this.bindings.map((binding) => binding.adapter),
        this.redactedSourceAdapter,
      ],
      databasePath: path.join(dataDir, "harnessbridge.sqlite"),
      settings: {
        defaultMode: "native",
        defaultConflictPolicy: this.settings.autoBackup ? "fork" : "skip",
        defaultBackupPolicy: this.settings.autoBackup ? "always" : "none",
        backupRoot: path.join(dataDir, "backups"),
        jobConcurrency: this.settings.concurrency,
      },
    });
    void this.bridge.recover().catch((error) => debugLog("core", "recover-error", { error: String(error) }));
    const pluginDirectory = path.join(dataDir, "plugins");
    this.pluginManager = new PluginManager({
      bridge: this.bridge,
      pluginDirectory,
      builtinPlugins: builtinBindings.map((binding) =>
        pluginInfoFromBinding(binding, pluginDirectory),
      ),
      onAdaptersChanged: () => this.syncExternalBindings(),
    });
  }

  async getRuntimeInfo(): Promise<RuntimeInfo> {
    return {
      mode: "real",
      label: "真实模式",
      detail: "已连接本机 HPort Core 与工具适配器",
    };
  }

  async initializePlugins(): Promise<void> {
    await this.pluginManager.initialize();
    this.syncExternalBindings();
  }

  async dispose(): Promise<void> {
    await this.pluginManager.dispose();
  }

  async listPlugins(): Promise<PluginInfo[]> {
    await this.pluginManager.initialize();
    const plugins = this.pluginManager.list();
    const replacedHarnessIds = new Set(
      plugins
        .filter((plugin) => plugin.source === "external")
        .map((plugin) => pluginToolIdentities[plugin.id]?.harnessId)
        .filter((value): value is string => Boolean(value)),
    );
    const replacedBuiltinIds = new Set(builtinBindings.filter((binding) => replacedHarnessIds.has(binding.harnessId)).map((binding) => binding.pluginId));
    const visible = plugins.filter((plugin) => !(plugin.source === "builtin" && replacedBuiltinIds.has(plugin.id)));
    debugLog("plugins", "list", { count: visible.length, plugins: visible.map((plugin) => ({ id: plugin.id, status: plugin.status })) });
    return visible;
  }

  async installPlugin(sourceDirectory: string, platform: "github" | "gitcode" = "github"): Promise<PluginInfo> {
    await this.pluginManager.initialize();
    const githubLike = /^https?:\/\/(github\.com|gitcode\.com)\//i.test(sourceDirectory.trim())
      || /^[^/\\]+\/[^/\\]+$/.test(sourceDirectory.trim());
    debugLog("plugins", "install-start", { sourceDirectory, platform, githubLike });
    const plugin = githubLike
      ? platform === "gitcode"
        ? await this.pluginManager.installFromGitCode(sourceDirectory)
        : await this.pluginManager.installFromGitHub(sourceDirectory)
      : await this.pluginManager.install(sourceDirectory);
    this.syncExternalBindings();
    debugLog("plugins", "install-complete", { pluginId: plugin.id, status: plugin.status, error: plugin.error });
    return plugin;
  }

  async installStorePlugin(pluginId: string): Promise<PluginInfo> {
    await this.pluginManager.initialize();
    const registryPath = path.join(app.getAppPath(), "dist", "plugins", "registry.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf8")) as { plugins?: Array<{ id: string; directory: string }> };
    const entry = registry.plugins?.find((plugin) => plugin.id === pluginId);
    if (!entry) throw new Error(`插件商店中没有 ${pluginId}`);
    const sourceDirectory = path.join(app.getAppPath(), "dist", "plugins", entry.directory);
    const stagingDirectory = path.join(this.pluginManager.directory, ".staging", `${entry.directory}-${Date.now()}`);
    const copyDirectory = (source: string, destination: string) => {
      mkdirSync(destination, { recursive: true });
      for (const child of readdirSync(source, { withFileTypes: true })) {
        const sourceChild = path.join(source, child.name);
        const destinationChild = path.join(destination, child.name);
        if (child.isDirectory()) copyDirectory(sourceChild, destinationChild);
        else copyFileSync(sourceChild, destinationChild);
      }
    };
    try {
      copyDirectory(sourceDirectory, stagingDirectory);
      const plugin = await this.pluginManager.install(stagingDirectory, entry.directory);
      this.syncExternalBindings();
      return plugin;
    } finally {
      rmSync(stagingDirectory, { recursive: true, force: true });
    }
  }

  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginInfo> {
    await this.pluginManager.initialize();
    debugLog("plugins", "set-enabled", { pluginId, enabled });
    const plugin = await this.pluginManager.setEnabled(pluginId, enabled);
    this.syncExternalBindings();
    debugLog("plugins", "set-enabled-complete", { pluginId, enabled, status: plugin.status, error: plugin.error });
    return plugin;
  }

  getPluginDirectory(): string {
    return this.pluginManager.directory;
  }

  async exportTransferPackage(request: ExportTransferPackageRequest): Promise<ExportTransferPackageResult> {
    const binding = this.bindings.find((item) => item.harnessId === request.sourceId || item.pluginId === request.sourceId);
    if (!binding) throw new Error(`未注册的 AI 工具: ${request.sourceId}`);
    if (!request.conversationIds.length) throw new Error("请至少选择一条对话");
    const conversations = await this.listConversations({ sourceId: request.sourceId });
    const selected = conversations.filter((conversation) => request.conversationIds.includes(conversation.id));
    if (selected.length !== request.conversationIds.length) throw new Error("部分对话已变化，请刷新后重试");
    const parent = BrowserWindow.getFocusedWindow() ?? undefined;
    const defaultPath = path.join(os.homedir(), "Documents", `HPort-${new Date().toISOString().slice(0, 10)}.hcp`);
    const result = parent
      ? await dialog.showSaveDialog(parent, { title: "导出跨设备迁移包", defaultPath, filters: [{ name: "HPort 迁移包", extensions: ["hcp"] }] })
      : await dialog.showSaveDialog({ title: "导出跨设备迁移包", defaultPath, filters: [{ name: "HPort 迁移包", extensions: ["hcp"] }] });
    if (result.canceled || !result.filePath) throw new Error("已取消导出");
    const manifest = await this.bridge.exportPackage({
      refs: selected.map((conversation) => {
        const ref = this.parseConversationId(conversation.id);
        return { pluginId: ref.pluginId, nativeId: ref.nativeId };
      }),
      outputPath: result.filePath,
      includeAssets: request.includeAssets !== false,
    });
    return { output: result.filePath, packageId: manifest.packageId, sessions: manifest.sessions.length, files: manifest.files.length };
  }

  async inspectTransferPackage(): Promise<InspectTransferPackageResult | null> {
    const parent = BrowserWindow.getFocusedWindow() ?? undefined;
    const result = parent
      ? await dialog.showOpenDialog(parent, { title: "选择跨设备迁移包", properties: ["openFile"], filters: [{ name: "HPort 迁移包", extensions: ["hcp"] }] })
      : await dialog.showOpenDialog({ title: "选择跨设备迁移包", properties: ["openFile"], filters: [{ name: "HPort 迁移包", extensions: ["hcp"] }] });
    if (result.canceled || !result.filePaths[0]) return null;
    const inspected = await this.bridge.inspectPackage(result.filePaths[0]);
    return {
      packagePath: result.filePaths[0],
      packageId: inspected.manifest.packageId,
      sessions: inspected.sessions.map((session) => ({
        key: session.key,
        title: session.ir.session.title,
        entries: session.ir.entries.length,
        assets: session.ir.assets.length,
        sourcePluginId: session.ir.session.source.pluginId,
        sourceHarnessId: session.ir.session.source.harnessId,
        sourceNativeId: session.ir.session.source.nativeId,
      })),
    };
  }

  async importTransferPackage(request: ImportTransferPackageRequest): Promise<ImportTransferPackageResult> {
    const binding = this.bindings.find((item) => item.harnessId === request.targetId || item.pluginId === request.targetId);
    if (!binding) throw new Error(`未注册的 AI 工具: ${request.targetId}`);
    const result = await this.bridge.importPackage({
      packagePath: request.packagePath,
      targetPluginId: binding.pluginId,
      targetPath: request.targetPath,
      wait: true,
    });
    this.invalidateDiscoveries();
    return { packageId: result.packageId, sessions: result.sessions };
  }

  private syncExternalBindings(): void {
    const external = this.pluginManager.listEnabledAdapters().map(({ manifest, adapter }) => externalBinding(manifest, adapter));
    const installedHarnessIds = new Set(
      this.pluginManager.listEnabledAdapters()
        .map(({ manifest }) => pluginToolIdentities[manifest.id]?.harnessId)
        .filter((value): value is string => Boolean(value)),
    );
    const replacedHarnessIds = installedHarnessIds;
    this.bindings = [
      ...builtinBindings.filter((binding) => !replacedHarnessIds.has(binding.harnessId)),
      ...external.map((binding) => pluginToolIdentities[binding.pluginId] ? { ...binding, ...pluginToolIdentities[binding.pluginId] } : binding),
    ];
  }

  private invalidateDiscoveries(): void {
    this.discoveryCache.clear();
  }

  private loadDiscoveryCache(): void {
    try {
      const raw = JSON.parse(readFileSync(this.discoveryCachePath, "utf8")) as { version?: number; entries?: Record<string, { discovery?: Discovery; cachedAt?: number }> };
      if (raw.version !== 1 || !raw.entries) return;
      for (const [pluginId, entry] of Object.entries(raw.entries)) {
        if (!entry.discovery || !entry.cachedAt) continue;
        this.discoveryCache.set(pluginId, { promise: Promise.resolve(entry.discovery), cachedAt: entry.cachedAt });
      }
      debugLog("discovery", "persistent-cache-loaded", { count: this.discoveryCache.size });
    } catch {
      // First run or invalid cache: discover normally.
    }
  }

  private persistDiscovery(pluginId: string, discovery: Discovery): void {
    try {
      const current = existsSync(this.discoveryCachePath)
        ? JSON.parse(readFileSync(this.discoveryCachePath, "utf8")) as { version?: number; entries?: Record<string, unknown> }
        : { version: 1, entries: {} };
      const entries = current.entries ?? {};
      entries[pluginId] = { discovery, cachedAt: Date.now() };
      writeFileSync(this.discoveryCachePath, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
    } catch (error) {
      debugLog("discovery", "persistent-cache-write-error", { pluginId, error: String(error) });
    }
  }

  private startDiscovery(binding: AdapterBinding): Promise<Discovery | undefined> {
    const startedAt = Date.now();
    debugLog("discovery", "scan-plugin-start", { pluginId: binding.pluginId });
    const discoveryPromise = this.bridge.discover(binding.pluginId, {
      includeSubagents: true,
      limit: binding.external ? 1000 : 2000,
    }).then(([discovery]) => discovery).catch((error) => {
      debugLog("discovery", "scan-plugin-error", { pluginId: binding.pluginId, durationMs: Date.now() - startedAt, error });
      return undefined;
    });
    const accept = (discovery: Discovery | undefined) => {
      if (!discovery) return;
      const cacheEntry = { promise: Promise.resolve(discovery), cachedAt: Date.now() };
      this.discoveryCache.set(binding.pluginId, cacheEntry);
      this.persistDiscovery(binding.pluginId, discovery);
      debugLog("discovery", "scan-plugin", { pluginId: binding.pluginId, durationMs: Date.now() - startedAt, sessions: discovery.sessions.total });
    };
    void discoveryPromise.then(accept);
    return new Promise<Discovery | undefined>((resolve) => {
      const timer = setTimeout(() => {
        debugLog("discovery", "scan-plugin-timeout", { pluginId: binding.pluginId, durationMs: Date.now() - startedAt });
        resolve(undefined);
      }, this.discoveryTimeoutMs);
      void discoveryPromise.then((discovery) => {
        clearTimeout(timer);
        resolve(discovery);
      });
    });
  }

  private getDiscovery(binding: AdapterBinding): Promise<Discovery | undefined> {
    const cached = this.discoveryCache.get(binding.pluginId);
    if (cached && Date.now() - cached.cachedAt <= DISCOVERY_TTL_MS) {
      debugLog("discovery", "cache-hit", { pluginId: binding.pluginId, ageMs: Date.now() - cached.cachedAt });
      return cached.promise;
    }
    if (cached) {
      if (!cached.refreshing) {
        cached.refreshing = true;
        setTimeout(() => { void this.startDiscovery(binding); }, 10_000);
      }
      debugLog("discovery", "stale-cache", { pluginId: binding.pluginId, ageMs: Date.now() - cached.cachedAt });
      return cached.promise;
    }
    const promise = this.startDiscovery(binding);
    this.discoveryCache.set(binding.pluginId, { promise, cachedAt: Date.now() });
    return promise;
  }

  private async getDiscoveries(): Promise<Array<Discovery | undefined>> {
    const startedAt = Date.now();
    debugLog("discovery", "scan-start", { bindings: this.bindings.map((binding) => binding.pluginId) });
    const result = await Promise.all(this.bindings.map((binding) => this.getDiscovery(binding)));
    debugLog("discovery", "scan-complete", { durationMs: Date.now() - startedAt });
    return result;
  }

  async getTools(): Promise<Tool[]> {
    const discoveries = await this.getDiscoveries();
    const tools = await Promise.all(this.bindings.map(async (binding, index) => {
      const discovery = discoveries[index];
      const sessions = discovery?.sessions.sessions ?? [];
      const antigravityRuntime = binding.harnessId === "antigravity"
        ? await inspectAntigravityRuntime(
            discovery?.detection.storageRoots[0]?.absolutePath,
            discovery?.detection,
          )
        : undefined;
      const antigravityNativePlugin = binding.external && discovery?.detection.harnessId === "antigravity";
      const connected = antigravityRuntime
        ? antigravityRuntime.installed
        : antigravityNativePlugin
          ? Boolean(discovery?.detection.installed)
          : Boolean(discovery?.detection.installed && discovery.detection.healthy);
      const running = antigravityRuntime
        ? antigravityRuntime.running
        : await this.isTargetRunning(discovery?.detection.executable);
      const limitations = discovery?.detection.limitations?.join("；");
      const nativeWritable = Boolean(discovery?.capabilities.includes("write"));
      const conciseDescription = binding.harnessId === "pi"
        ? nativeWritable ? "原生写入 · 支持官方续聊" : "只读 · 支持官方续聊"
        : binding.harnessId === "workbuddy"
          ? nativeWritable ? "原生写入 · 本地会话" : "只读 · 本地会话"
          : binding.harnessId === "trae"
            ? nativeWritable ? "原生写入 · 本机安装" : "只读 · 原生库加密"
            : undefined;
      return {
        id: binding.harnessId,
        name: binding.name,
        shortName: binding.shortName,
        color: binding.color,
        logoUrl: binding.logoUrl,
        kind: binding.kind,
        sessionCount: discovery?.sessions.total ?? sessions.length,
        connected,
        writable: Boolean(discovery?.capabilities.includes("write")),
        running,
        recommended: binding.harnessId === "codex",
        version: discovery?.detection.version,
        dataPath: antigravityRuntime?.dataRoot ?? discovery?.detection.storageRoots[0]?.absolutePath,
        description: conciseDescription ?? (antigravityRuntime && !antigravityRuntime.installed
          ? antigravityRuntime.reason
          : antigravityRuntime?.running
            ? "原生写入前需要关闭 Antigravity"
            : antigravityNativePlugin
              ? running
                ? "正在运行，原生写入前请关闭 Antigravity"
                : "已就绪，原生写入前保持 Antigravity 关闭"
              : limitations),
      };
    }));
    debugLog("tools", "list", { count: tools.length, tools: tools.map((tool) => ({ id: tool.id, sessions: tool.sessionCount, connected: tool.connected, running: tool.running })) });
    return tools;
  }

  async listConversations(options?: ListConversationsOptions): Promise<Conversation[]> {
    const result: Conversation[] = [];
    const candidates = this.bindings.filter((binding) => !options?.sourceId || options.sourceId === binding.harnessId);
    const overrides = new Map((await this.bridge.listSessionOverrides()).map((override) => [override.conversationId, override]));
    const lifecycleFilter = options?.lifecycle ?? "active";
    const sessionLists = options?.query || options?.projectId
      ? await Promise.all(candidates.map((binding) => this.bridge.listSessions(binding.pluginId, {
          search: options?.query,
          projectId: options?.projectId,
          includeSubagents: true,
          includeArchived: options?.lifecycle === "archived" || options?.lifecycle === "all",
          limit: 2000,
        })))
      : await Promise.all(candidates.map(async (binding) => (await this.getDiscovery(binding))?.sessions.sessions ?? []));
    for (let index = 0; index < candidates.length; index += 1) {
      const binding = candidates[index];
      const sessions = sessionLists[index];
      for (const session of sessions) {
        const conversationId = `${binding.pluginId}:${session.nativeId}`;
        const override = overrides.get(conversationId);
        const lifecycle = override?.lifecycle ?? session.lifecycle ?? "active";
        if (lifecycleFilter !== "all" && lifecycle !== lifecycleFilter) continue;
        const sourceUnavailable =
          session.lifecycle === "deleted" ||
          session.sourcePresence === "missing" ||
          session.sourcePresence === "tombstoned";
        const disabled = sourceUnavailable || lifecycle !== "active";
        const title = override?.titleOverride ?? session.title ?? session.nativeId;
        result.push({
          id: conversationId,
          sourceId: binding.harnessId,
          projectId: session.projectRef?.stableProjectKey,
          projectName: session.projectRef?.name,
          title,
          preview: title,
          updatedAt: session.updatedAt ?? session.createdAt,
          messageCount: session.messageCount ?? 0,
          attachmentCount: 0,
          status: sourceUnavailable ? "error" : lifecycle === "archived" ? "archived" : lifecycle === "deleted" ? "deleted" : "ready",
          disabled,
          disabledReason: sourceUnavailable ? "源对话当前不可用" : lifecycle === "archived" ? "已归档" : lifecycle === "deleted" ? "已删除，可在回收站恢复" : undefined,
          model: session.model,
          path: session.path?.absolutePath,
          sessionKind: session.sessionKind,
          sessionMode: session.sessionMode ?? (session.metadata?.sessionMode === "project" ? "project" : session.metadata?.sessionMode === "chat" ? "chat" : undefined),
          sensitiveCount: 0,
          lifecycle,
        });
      }
    }
    result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    debugLog("conversations", "list", { options, count: result.length });
    return result;
  }

  async renameConversation(conversationId: string, title: string): Promise<ConversationAdminResult> {
    const override = await this.bridge.renameConversation(conversationId, title);
    this.invalidateDiscoveries();
    return override;
  }

  async setConversationLifecycle(conversationId: string, lifecycle: "active" | "archived" | "deleted"): Promise<ConversationAdminResult> {
    const override = await this.bridge.setConversationLifecycle(conversationId, lifecycle);
    this.invalidateDiscoveries();
    return override;
  }

  async getConversation(id: string): Promise<ConversationDetail> {
    const ref = this.parseConversationId(id);
    const binding = this.bindingByPluginId(ref.pluginId);
    const ir = await this.bridge.readSession(ref.pluginId, ref.nativeId);
    const override = await this.bridge.getSessionOverride(id);
    if (override?.titleOverride) ir.session.title = override.titleOverride;
    const messages: ConversationMessage[] = ir.entries
      .filter((entry) => entry.role === "user" || entry.role === "assistant" || entry.role === "system")
      .map((entry) => {
        const toolCalls = entry.blocks
          .filter((block) => block.type === "tool_call")
          .map((block) => {
            const callId = block.id;
            const outputEntry = ir.entries.find((candidate) =>
              candidate.blocks.some(
                (candidateBlock) =>
                  candidateBlock.type === "tool_result" && candidateBlock.toolCallId === callId,
              ),
            );
            const outputBlock = outputEntry?.blocks.find(
              (candidateBlock) =>
                candidateBlock.type === "tool_result" && candidateBlock.toolCallId === callId,
            );
            return {
              name: block.name,
              command: JSON.stringify(block.arguments ?? {}),
              output:
                outputBlock?.type === "tool_result" ? resultText(outputBlock.content) : "",
            };
          });
        const thinking = entry.blocks
          .flatMap((block) =>
            block.type === "reasoning" && block.text ? [block.text] : [],
          )
          .join("\n");
        return {
          id: entry.id,
          role: entry.role,
          content: textFromBlocks(entry.blocks),
          createdAt: entry.createdAt,
          thinking: thinking || undefined,
          toolCalls: toolCalls.length ? toolCalls : undefined,
        };
      });
    return {
      id,
      sourceId: binding.harnessId,
      projectId: ir.session.projectRef?.stableProjectKey,
      projectName: ir.session.projectRef?.name,
      projectPath: ir.session.projectRef?.rootPath?.absolutePath,
      title: ir.session.title ?? ref.nativeId,
      preview: messages.find((message) => message.content)?.content.slice(0, 120) ?? "",
      updatedAt: ir.session.updatedAt ?? ir.session.createdAt,
      messageCount: messages.length,
      attachmentCount: ir.assets.length,
      status: ir.degradations.some((item) => item.severity === "warning" || item.severity === "error")
        ? "degraded"
        : "ready",
      model: ir.session.model,
      path: ir.session.source.sourceRoot?.absolutePath,
      sensitiveCount: 0,
      lifecycle: override?.lifecycle ?? "active",
      messages,
    };
  }

  async inspectMigration(request: MigrationRequest): Promise<MigrationCheck> {
    const inspectStartedAt = Date.now();
    const markInspect = (stage: string, data: Record<string, unknown> = {}) => debugLog("migration", "inspect-timing", { stage, durationMs: Date.now() - inspectStartedAt, ...data });
    debugLog("migration", "inspect-start", { sourceId: request.sourceId, targetId: request.targetId, count: request.conversationIds.length });
    const source = this.bindingByHarnessId(request.sourceId);
    const target = this.bindingByHarnessId(request.targetId);
    const conversations = await this.listConversations({ sourceId: request.sourceId });
    markInspect("source-list", { count: conversations.length });
    const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]));
    const selected = request.conversationIds.map((id) => byId.get(id));
    if (selected.some((conversation) => !conversation)) {
      throw new Error("部分对话不属于所选来源工具，请刷新后重试");
    }

    const targetDetection = await this.bridge.registry.detect(target.pluginId);
    markInspect("target-detect");
    const targetCapabilities = target.adapter.manifest.capabilities;
    const requiredCapabilities = ["write", "verify", "atomic_write"] as const;
    const missingCapabilities = requiredCapabilities.filter(
      (capability) => !targetCapabilities.includes(capability),
    );
    const targetWritable = targetCapabilities.includes("write");
    const antigravityRuntime = target.harnessId === "antigravity"
      ? await inspectAntigravityRuntime(
          targetDetection.storageRoots[0]?.absolutePath,
          targetDetection,
        )
      : undefined;
    const targetRunning = antigravityRuntime
      ? antigravityRuntime.running
      : await this.isTargetRunning(targetDetection.executable);
    const targetMustBeStopped = targetRunning;
    markInspect("target-running", { targetRunning });
    const targetLocation = await this.resolveTargetLocation(request);
    markInspect("target-location", { targetMode: targetLocation.targetMode });
    const sensitiveMatches: SensitiveInfoMatch[] = [];
    const items: MigrationCheck["items"] = [];
    let sourceProjectPath: string | undefined;

    for (const conversation of selected) {
      if (!conversation) continue;
      const warnings: string[] = [];
      let readable = false;
      let degraded = false;
      let sensitiveCount = 0;
      let canMigrate = false;
      try {
        const ref = this.parseConversationId(conversation.id);
        if (ref.pluginId !== source.pluginId) throw new Error("对话来源不匹配");
        const sourceRef: SessionRef = {
          pluginId: ref.pluginId,
          nativeId: ref.nativeId,
        };
        const ir = await this.bridge.readSession(sourceRef);
        markInspect("source-read", { conversationId: conversation.id, entries: ir.entries.length });
        readable = true;
        sourceProjectPath ??= ir.session.projectRef?.rootPath?.absolutePath ?? ir.session.cwd?.absolutePath;
        const irDegradations = ir.degradations.filter(
          (degradation) => degradation.severity === "warning" || degradation.severity === "error",
        );
        const matches = scanSensitiveIr(ir);
        sensitiveCount = matches.reduce((sum, match) => sum + match.count, 0);
        for (const match of matches) {
          sensitiveMatches.push({ conversationId: conversation.id, ...match });
        }
        if (missingCapabilities.length > 0) {
          warnings.push(`目标工具缺少能力：${missingCapabilities.join("、")}`);
        } else {
          const prepared = await this.prepareMigrationSource(request, conversation.id, ir, sourceRef);
          markInspect("source-prepared", { conversationId: conversation.id });
          const plan = await this.bridge.planTransfer({
            source: prepared.sourceRef,
            targetPluginId: target.pluginId,
            nativeId: ref.nativeId,
            ir: prepared.ir,
            mode: "native",
            conflictPolicy: this.mapConflictPolicy(request.options.duplicatePolicy),
            backupPolicy: request.options.backup ? "always" : "none",
            targetMode: targetLocation.targetMode,
            targetProjectId: targetLocation.targetProjectId,
            targetPath: targetLocation.targetPath,
            dryRun: true,
          });
          markInspect("target-plan", { conversationId: conversation.id });
          const planDegradations = plan.losses.filter(
            (loss) => loss.status === "degraded" || loss.status === "omitted",
          );
          degraded = irDegradations.length > 0 || planDegradations.length > 0;
          if (degraded) {
            warnings.push(
              `检测到 ${irDegradations.length + planDegradations.length} 项内容降级，迁移结果会逐条标注。`,
            );
          }
        }
        canMigrate = !conversation.disabled && readable;
        if (conversation.disabled) warnings.push(conversation.disabledReason ?? "源对话当前不可迁移");
      } catch (error) {
        warnings.push(formatMigrationError(error));
      }
      items.push({
        conversationId: conversation.id,
        readable,
        degraded,
        sensitiveCount,
        canMigrate,
        warnings,
      });
    }

    const sensitiveCount = sensitiveMatches.reduce((sum, match) => sum + match.count, 0);
    const sensitiveBlocked = sensitiveCount > 0 && request.options.sensitiveInfo === "stop";
    const degradedCount = items.filter((item) => item.degraded).length;
    const preservedCount = items.filter((item) => item.readable && !item.degraded).length;
    const warnings = [
      ...(targetMustBeStopped ? ["目标工具正在运行，请先关闭再继续。"] : []),
      ...(antigravityRuntime && !antigravityRuntime.installed && antigravityRuntime.reason
        ? [antigravityRuntime.reason]
        : []),
      ...(targetWritable ? [] : ["目标工具当前只支持读取，请换一个可写入的工具。"]),
      ...(missingCapabilities.length ? [`目标工具缺少能力：${missingCapabilities.join("、")}`] : []),
      ...(targetLocation.warning ? [targetLocation.warning] : []),
      ...items.flatMap((item) => item.warnings.map((warning) => `${item.conversationId}: ${warning}`)),
      ...(sensitiveCount
        ? [`发现 ${sensitiveCount} 处敏感信息，策略：${request.options.sensitiveInfo}。`]
        : []),
      ...(sensitiveBlocked ? ["当前设置会阻止含敏感信息的对话迁移。"] : []),
    ];
    const canStart =
      items.length > 0 &&
      targetWritable &&
      missingCapabilities.length === 0 &&
      !targetMustBeStopped &&
      (!antigravityRuntime || antigravityRuntime.installed) &&
      !targetLocation.warning &&
      items.every((item) => item.canMigrate) &&
      !sensitiveBlocked;
    const check: MigrationCheck = {
      id: `CHK-${Date.now()}`,
      sourceId: request.sourceId,
      targetId: request.targetId,
      conversationIds: [...request.conversationIds],
      runtimeMode: "real",
      preservedCount,
      degradedCount,
      sensitiveCount,
      originalKept: true,
      backupPath: request.options.backup
        ? path.join(path.dirname(this.settingsPath), "backups")
        : "本次迁移未开启备份",
      targetRunning,
      canStart,
      warnings,
      capabilities: [...targetCapabilities],
      missingCapabilities: [...missingCapabilities],
      targetLocation: {
        mode: targetLocation.targetMode,
        projectId: targetLocation.targetProjectId,
        path: targetLocation.targetPath ?? sourceProjectPath,
        description: targetLocation.description,
        resolved: targetLocation.resolved,
      },
      sensitiveMatches,
      requiresSensitiveConfirmation:
        sensitiveCount > 0 && request.options.sensitiveInfo === "prompt",
      items,
      capabilitySummary: [
        {
          label: degradedCount ? "部分内容降级" : "内容完整",
          tone: degradedCount ? "warning" : "success",
          detail: `${preservedCount} 条完整，${degradedCount} 条降级`,
        },
        {
          label: "目标能力",
          tone: missingCapabilities.length ? "warning" : "success",
          detail: missingCapabilities.length
            ? `缺少 ${missingCapabilities.join("、")}`
            : "写入、校验、原子提交均可用",
        },
        {
          label: "目标位置",
          tone: targetLocation.warning ? "warning" : "success",
          detail: targetLocation.description,
        },
        {
          label: "敏感信息",
          tone: sensitiveCount ? "warning" : "success",
          detail: sensitiveCount
            ? `${sensitiveCount} 处 · ${request.options.sensitiveInfo}`
            : "未发现已知密钥、令牌、密码或内网地址",
        },
        { label: "原对话保留", tone: "success", detail: "只复制，不删除源内容" },
      ],
    };
    debugLog("migration", "inspect-complete", { checkId: check.id, count: items.length, canStart, durationMs: Date.now() - inspectStartedAt, sensitiveCount, degradedCount });
    return check;
  }

  async startMigration(
    request: MigrationRequest,
    onProgress?: (progress: MigrationProgress) => void,
  ): Promise<MigrationRecord> {
    const check = await this.inspectMigration(request);
    if (!check.canStart) {
      throw new Error(check.warnings.join("；") || "迁移预检未通过");
    }
    if (check.requiresSensitiveConfirmation && !request.options.sensitiveInfoConfirmed) {
      throw new Error("检测到敏感信息，请先确认迁移策略后再开始");
    }

    const source = this.bindingByHarnessId(request.sourceId);
    const target = this.bindingByHarnessId(request.targetId);
    const targetLocation = await this.resolveTargetLocation(request);
    const taskId = `MIG-${Date.now()}`;
    const startedAt = Date.now();
    const total = request.conversationIds.length;
    const items: MigrationItemResult[] = request.conversationIds.map((conversationId) => ({
      conversationId,
      status: "pending",
    }));
    const record: MigrationRecord = {
      id: taskId,
      sourceId: request.sourceId,
      targetId: request.targetId,
      conversationIds: [...request.conversationIds],
      runtimeMode: "real",
      status: "running",
      progress: 0,
      createdAt: new Date(startedAt).toISOString(),
      message: "迁移任务已创建",
      backupPath: request.options.backup
        ? path.join(path.dirname(this.settingsPath), "backups")
        : undefined,
      items,
      operationIds: [],
      failedConversationIds: [],
    };
    this.batchHistory.set(taskId, record);
    this.persistMigrationHistory();
    debugLog("migration", "start", { taskId, sourceId: request.sourceId, targetId: request.targetId, count: total, concurrency: request.options.concurrency, failurePolicy: request.options.failurePolicy });

    const sourceDiscovery = await this.getDiscovery(source);
    const sourcePaths = new Map((sourceDiscovery?.sessions.sessions ?? []).map((session) => [session.nativeId, session.path]));
    let nextIndex = 0;
    let completed = 0;
    let failed = 0;
    let settled = 0;
    let pauseRequested = false;

    const emitProgress = (currentConversationId?: string, stage = "正在处理") => {
      onProgress?.({
        taskId,
        progress: total === 0 ? 0 : Math.min(99, Math.round((settled / total) * 100)),
        stage,
        completed,
        failed,
        total,
        currentConversationId,
        message: `${completed} 个成功，${failed} 个失败，${Math.max(0, total - settled)} 个待处理`,
      });
    };

    const migrateItem = async (item: MigrationItemResult): Promise<void> => {
      const conversationId = item.conversationId;
      item.status = "running";
      item.startedAt = new Date().toISOString();
      emitProgress(conversationId, "正在读取并写入对话");
      const ref = this.parseConversationId(conversationId);
      if (ref.pluginId !== source.pluginId) throw new Error("部分对话不属于所选来源工具");
      const sourcePath = sourcePaths.get(ref.nativeId);
      const sourceRef: SessionRef = {
        pluginId: ref.pluginId,
        nativeId: ref.nativeId,
        ...(sourcePath ? { path: sourcePath } : {}),
      };
      const ir = await this.bridge.readSession(sourceRef);
      const prepared = await this.prepareMigrationSource(request, conversationId, ir, sourceRef);
      const plan = await this.bridge.planTransfer({
        source: prepared.sourceRef,
        targetPluginId: target.pluginId,
        targetNativeId: randomUUID(),
        ir: prepared.ir,
        mode: "native",
        conflictPolicy: this.mapConflictPolicy(request.options.duplicatePolicy),
        backupPolicy: request.options.backup ? "always" : "none",
        targetMode: targetLocation.targetMode,
        targetProjectId: targetLocation.targetProjectId,
        targetPath: targetLocation.targetPath,
        dryRun: false,
      });
      let operation = await this.bridge.applyTransfer(plan, { wait: false });
      item.operationId = operation.operationId;
      record.operationIds?.push(operation.operationId);
      this.persistMigrationHistory();
      while (!terminalStates.has(operation.state)) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        operation = await this.bridge.getStatus(operation.operationId);
        const overall = total === 0
          ? 0
          : Math.min(99, Math.round(((settled + operation.progress) / total) * 100));
        onProgress?.({
          taskId,
          progress: overall,
          stage: this.stageForState(operation.state),
          completed,
          failed,
          total,
          currentConversationId: conversationId,
          message: `${conversationId} · ${this.stageForState(operation.state)}`,
        });
      }
      const verification = await this.verifyMigrationOperation(operation, target);
      item.verificationChecks = verification.checks;
      item.verificationLevel = verification.level;
      item.targetConversationId = operation.target?.nativeId
        ? `${operation.target.pluginId}:${operation.target.nativeId}`
        : undefined;
      item.backupId = operation.backupId;
      if (operation.state === "COMPLETED" || operation.state === "ALREADY_CURRENT") {
        item.status = "success";
        item.completedAt = new Date().toISOString();
      } else {
        item.status = "failed";
        item.error = formatOperationError(operation) ?? `操作未完成：${operation.state}`;
        item.completedAt = new Date().toISOString();
      }
    };

    const worker = async (): Promise<void> => {
      while (!pauseRequested) {
        const index = nextIndex;
        if (index >= total) return;
        nextIndex += 1;
        const item = items[index];
        if (!item) return;
        try {
          await migrateItem(item);
          if (item.status === "success") completed += 1;
          else failed += 1;
        } catch (error) {
          item.status = "failed";
          item.error = formatMigrationError(error);
          item.completedAt = new Date().toISOString();
          failed += 1;
          if (request.options.failurePolicy === "pause") pauseRequested = true;
          debugLog("migration", "item-error", { taskId, conversationId: item.conversationId, error: item.error });
        } finally {
          settled += 1;
          emitProgress(item.conversationId, item.status === "failed" ? "当前对话失败" : "当前对话已完成");
          this.releaseMigrationMemory();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (item.status === "failed" && request.options.failurePolicy === "pause") {
          pauseRequested = true;
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(request.options.concurrency, total) }, () => worker()),
    );

    const successfulItems = items.filter((item) => item.status === "success");
    const failedItems = items.filter((item) => item.status === "failed");
    const pendingItems = items.filter((item) => item.status === "pending");
    const failedConversationIds = [...failedItems, ...pendingItems].map((item) => item.conversationId);
    const verificationLevel = lowestVerificationLevel(
      successfulItems.map((item) => item.verificationLevel),
    );
    const allListed = successfulItems.length === total && successfulItems.every(
      (item) => verificationRank(item.verificationLevel) >= verificationRank("LISTED"),
    );
    const status = failedItems.length === 0 && pendingItems.length === 0 && allListed
      ? "success"
      : completed > 0
        ? "partial"
        : "failed";
    const message = status === "success"
      ? `${completed} 个对话已迁移到 ${target.name}，最低验证等级 ${verificationLevel ?? "WRITTEN"}`
      : `${completed} 个成功，${failedItems.length} 个失败，${pendingItems.length} 个未开始`;
    record.status = status;
    record.progress = 100;
    record.completedAt = new Date().toISOString();
    record.durationSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    record.message = message;
    record.verificationLevel = verificationLevel;
    record.failedConversationIds = failedConversationIds;
    record.error = status === "success"
      ? undefined
      : migrationFailureSummary(failedItems)
        ?? (failedConversationIds.length
          ? "部分对话未完成，可在迁移记录中重试未完成部分。"
          : "写入已完成，但部分对话未确认在目标列表中可见。");
    this.persistMigrationHistory();
    this.invalidateDiscoveries();
    onProgress?.({
      taskId,
      progress: 100,
      stage: status === "success" ? "迁移完成" : "迁移结束，需要处理",
      completed,
      failed: failedItems.length,
      total,
      message,
    });
    debugLog("migration", "complete", { taskId, completed, failed: failedItems.length, pending: pendingItems.length, status, verificationLevel, durationMs: Date.now() - startedAt, operationIds: record.operationIds });
    return clone(record);
  }

  async getMigrationHistory(): Promise<MigrationRecord[]> {
    const operations = await this.bridge.listOperations({ limit: 1000 });
    const batchRecords = Array.from(this.batchHistory.values()).map((record) =>
      normalizeMigrationRecord(record, "real"),
    );
    const knownOperationIds = new Set(
      batchRecords.flatMap((record) => record.operationIds ?? []),
    );
    const operationRecords = operations
      .filter((operation) => !knownOperationIds.has(operation.operationId))
      .map((operation) => this.operationToRecord(operation));
    return [...batchRecords, ...operationRecords].sort(
      (left, right) => right.createdAt.localeCompare(left.createdAt),
    );
  }

  async getSettings(): Promise<AppSettings> {
    return clone(this.settings);
  }

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    const previousSettings = this.settings;
    const previousCoreSettings = this.bridge.getSettings();
    this.settings = clone(settings);
    this.bridge.updateSettings({
      defaultMode: "native",
      defaultConflictPolicy: this.mapConflictPolicy(settings.autoBackup ? "copy" : "skip"),
      defaultBackupPolicy: settings.autoBackup ? "always" : "none",
      backupRoot: path.join(path.dirname(this.settingsPath), "backups"),
      jobConcurrency: settings.concurrency,
    });
    try {
      this.persistSettings();
    } catch (error) {
      this.settings = previousSettings;
      this.bridge.updateSettings(previousCoreSettings);
      throw error;
    }
    return clone(this.settings);
  }

  async closeTarget(toolId: string): Promise<void> {
    const executable = await this.executableForTool(toolId);
    const processName = path.basename(executable);
    const normalizedName = processName.toLowerCase().replace(/\.exe$/, "");
    const processNames = normalizedName === "antigravity"
      ? ["Antigravity.exe", "language_server.exe"]
      : normalizedName === "alma"
        ? [processName, "alma-server.exe"]
        : [processName];
    const errors: string[] = [];
    for (const name of processNames) {
      try {
        if (process.platform === "win32") {
          await execFileAsync("taskkill", ["/IM", name, "/F"], { windowsHide: true });
        } else {
          await execFileAsync("pkill", ["-f", name]);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/not found|no running instance|没有找到|没有运行/i.test(message)) errors.push(message);
      }
    }
    if (errors.length > 0) throw new Error(errors.join("；"));
    this.invalidateDiscoveries();
  }

  async openTarget(toolId: string): Promise<void> {
    const executable = await this.executableForTool(toolId);
    if (process.platform === "win32" && !existsSync(executable)) {
      await execFileAsync("cmd", ["/c", "start", "", path.basename(executable)], { windowsHide: true });
    } else {
      const child = spawn(executable, [], { detached: true, stdio: "ignore", windowsHide: false });
      child.once("error", (error) => debugLog("process", "open-target-error", { toolId, executable, error }));
      child.unref();
    }
    this.invalidateDiscoveries();
  }

  async rollbackMigration(recordId: string): Promise<MigrationRecord> {
    debugLog("migration", "rollback-start", { recordId });
    const record = this.batchHistory.get(recordId);
    if (!record) {
      const operation = await this.bridge.rollback(recordId);
      return this.operationToRecord(operation);
    }

    const candidates = (record.items ?? []).filter(
      (item) =>
        item.operationId &&
        item.status !== "rolled_back" &&
        (item.verificationLevel !== undefined || item.status === "success"),
    );
    const rolledBackConversationIds: string[] = [];
    const rollbackFailedConversationIds: string[] = [];
    const errors: string[] = [];
    for (const item of candidates) {
      if (!item.operationId) continue;
      try {
        const operation = await this.bridge.rollback(item.operationId);
        if (operation.state === "ROLLED_BACK") {
          item.status = "rolled_back";
          item.completedAt = new Date().toISOString();
          rolledBackConversationIds.push(item.conversationId);
        } else {
          rollbackFailedConversationIds.push(item.conversationId);
          errors.push(`${item.conversationId}: ${formatOperationError(operation) ?? "回滚未完成"}`);
        }
        debugLog("migration", "rollback-operation", { recordId, operationId: item.operationId, state: operation.state, error: operation.error });
      } catch (error) {
        rollbackFailedConversationIds.push(item.conversationId);
        errors.push(`${item.conversationId}: ${formatMigrationError(error)}`);
        debugLog("migration", "rollback-operation-error", { recordId, operationId: item.operationId, error });
      }
    }
    record.rollback = {
      rolledBackConversationIds,
      failedConversationIds: rollbackFailedConversationIds,
      errors,
    };
    record.status = errors.length === 0
      ? "rolled_back"
      : rolledBackConversationIds.length > 0
        ? "partial"
        : "failed";
    record.progress = 100;
    record.completedAt = new Date().toISOString();
    record.message = errors.length === 0
      ? `已回滚 ${rolledBackConversationIds.length} 个已写入项目，源对话未改动`
      : `${rolledBackConversationIds.length} 个已回滚，${errors.length} 个回滚失败`;
    record.error = errors.length ? errors.join("；") : undefined;
    this.persistMigrationHistory();
    this.invalidateDiscoveries();
    debugLog("migration", "rollback-complete", { recordId, rolledBack: rolledBackConversationIds.length, errors });
    return clone(record);
  }

  private async resolveTargetLocation(request: MigrationRequest): Promise<{
    targetMode: NonNullable<MigrationRequest["targetMode"]>;
    targetProjectId?: string;
    targetPath?: string;
    description: string;
    resolved: boolean;
    warning?: string;
  }> {
    const targetMode = request.options.targetMode ?? request.targetMode ?? "reuse-source-project";
    if (targetMode === "reuse-source-project") {
      return {
        targetMode,
        description: "复用源项目，目标工具按需创建同名工作区",
        resolved: true,
      };
    }

    const explicitPath = (request.options.targetPath ?? request.targetPath ?? "").trim();
    if (targetMode === "custom-path") {
      if (!explicitPath) {
        return {
          targetMode,
          description: "待填写自定义目标路径",
          resolved: false,
          warning: "请填写自定义目标路径",
        };
      }
      const inspected = this.inspectCustomTargetPath(explicitPath);
      return {
        targetMode,
        targetPath: inspected.path,
        description: inspected.writable
          ? `自定义目录可写：${inspected.path}`
          : `自定义目录当前不可写：${inspected.path}`,
        resolved: inspected.writable,
        warning: inspected.warning,
      };
    }

    const targetProjectId = (request.options.targetProjectId ?? request.targetProjectId ?? "").trim();
    if (!targetProjectId) {
      return {
        targetMode,
        description: "待选择目标项目",
        resolved: false,
        warning: "请选择一个已有的目标项目",
      };
    }
    if (explicitPath) {
      return {
        targetMode,
        targetProjectId,
        targetPath: explicitPath,
        description: `已有目标项目：${explicitPath}`,
        resolved: true,
      };
    }
    const matches = await this.listConversations({ sourceId: request.targetId, projectId: targetProjectId });
    if (matches.length === 0) {
      return {
        targetMode,
        targetProjectId,
        description: `目标项目不存在：${targetProjectId}`,
        resolved: false,
        warning: "所选目标项目已不存在，请刷新后重新选择",
      };
    }
    let targetPath = explicitPath || matches.find((conversation) => conversation.projectPath)?.projectPath;
    if (!targetPath && matches[0]) {
      try {
        const targetRef = this.parseConversationId(matches[0].id);
        const targetIr = await this.bridge.readSession(targetRef.pluginId, targetRef.nativeId);
        targetPath = targetIr.session.projectRef?.rootPath?.absolutePath ?? targetIr.session.cwd?.absolutePath;
      } catch (error) {
        debugLog("migration", "target-project-path-error", { targetId: request.targetId, targetProjectId, error });
      }
    }
    return {
      targetMode,
      targetProjectId,
      targetPath,
      description: targetPath ?? `已有目标项目：${targetProjectId}`,
      resolved: true,
    };
  }

  private inspectCustomTargetPath(rawPath: string): {
    path: string;
    writable: boolean;
    warning?: string;
  } {
    const resolvedPath = path.resolve(rawPath);
    let existingPath = resolvedPath;
    while (!existsSync(existingPath)) {
      const parent = path.dirname(existingPath);
      if (parent === existingPath) break;
      existingPath = parent;
    }
    try {
      const stat = statSync(existingPath);
      if (!stat.isDirectory()) {
        return { path: resolvedPath, writable: false, warning: "目标路径已存在，但不是目录" };
      }
      accessSync(existingPath, constants.W_OK);
      return { path: resolvedPath, writable: true };
    } catch (error) {
      return {
        path: resolvedPath,
        writable: false,
        warning: `目标目录不可写：${formatMigrationError(error)}`,
      };
    }
  }

  private async prepareMigrationSource(
    request: MigrationRequest,
    conversationId: string,
    ir: IR,
    originalRef: SessionRef,
  ): Promise<{ sourceRef: SessionRef; ir: IR }> {
    if (request.options.sensitiveInfo !== "redact") {
      return { sourceRef: originalRef, ir };
    }
    const redacted = redactSensitiveIr(ir);
    if (redacted.redactedCount === 0) {
      return { sourceRef: originalRef, ir };
    }
    const sourceRef = this.redactedSourceAdapter.put(redacted.ir);
    sourceRef.metadata = {
      ...(sourceRef.metadata ?? {}),
      originalPluginId: originalRef.pluginId,
      originalNativeId: originalRef.nativeId,
      conversationId,
      redactedCount: redacted.redactedCount,
    };
    return { sourceRef, ir: redacted.ir };
  }

  private async executableForTool(toolId: string, mustExist = false): Promise<string> {
    const binding = this.bindings.find((item) => item.harnessId === toolId || item.pluginId === toolId);
    if (!binding) throw new Error(`未注册的 AI 工具: ${toolId}`);
    if (binding.harnessId === "antigravity") {
      const executable = resolveAntigravityAppExecutable();
      if (executable) return executable;
      if (mustExist) {
        throw new Error("未找到 Antigravity.exe，请检查安装位置或设置 ANTIGRAVITY_EXE。");
      }
      return "Antigravity.exe";
    }
    const discoveries = await this.getDiscoveries();
    const index = this.bindings.findIndex((item) => item.pluginId === binding.pluginId);
    const executable = discoveries[index]?.detection.executable;
    if (!executable || (mustExist && !existsSync(executable))) {
      throw new Error(`${binding.name} 未提供可用的可执行文件路径`);
    }
    return executable;
  }

  private async isTargetRunning(executable?: string): Promise<boolean> {
    if (!executable) return false;
    const processName = path.basename(executable).toLowerCase();
    try {
      if (process.platform === "win32") {
        const names = processName === "alma.exe"
          ? [processName, "alma-server.exe"]
          : processName === "antigravity" || processName === "antigravity.exe"
            ? ["antigravity.exe", "language_server.exe"]
            : [processName];
        const results = await Promise.all(names.map((name) => execFileAsync("tasklist", ["/FI", `IMAGENAME eq ${name}`, "/FO", "CSV", "/NH"], {
          windowsHide: true,
        })));
        return results.some(({ stdout }) => names.some((name) => stdout.toLowerCase().includes(`"${name}"`)));
      }
      const { stdout } = await execFileAsync("ps", ["-A", "-o", "comm="]);
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim().toLowerCase())
        .some((line) => line === processName || line.endsWith(`/${processName}`));
    } catch (error) {
      debugLog("migration", "target-running-check-error", { executable, error });
      return false;
    }
  }

  private async verifyMigrationOperation(
    operation: OperationRecord,
    target: AdapterBinding,
  ): Promise<{
    level?: MigrationVerificationLevel;
    checks: MigrationVerificationCheck[];
  }> {
    let current = operation;
    if (!current.verification && current.target) {
      try {
        await this.bridge.verify(current.operationId);
        current = await this.bridge.getStatus(current.operationId);
      } catch (error) {
        debugLog("migration", "verify-operation-error", { operationId: current.operationId, error });
      }
    }
    const checkedAt = new Date().toISOString();
    const checks: MigrationVerificationCheck[] = [];
    const written = hasCommittedWrite(current);
    const operationError = formatOperationError(current);
    checks.push({
      level: "WRITTEN",
      ok: written,
      detail: written
        ? "目标工具已接受写入"
        : `目标提交未完成：${operationError ?? current.state}`,
      checkedAt,
    });
    if (!written) return { checks };

    const targetNativeId = current.target?.nativeId ?? current.plan.target.nativeId;
    let listed = false;
    let listedDetail = "目标列表未找到迁移会话";
    try {
      const sessions = await this.bridge.listSessions(target.pluginId, {
        includeSubagents: false,
        limit: 1000,
      });
      listed = Boolean(targetNativeId && sessions.some((session) => session.nativeId === targetNativeId));
      if (listed) listedDetail = `目标列表可见：${targetNativeId}`;
    } catch (error) {
      listedDetail = `目标列表检查失败：${formatMigrationError(error)}`;
    }
    checks.push({ level: "LISTED", ok: listed, detail: listedDetail, checkedAt });
    if (!listed) return { level: highestVerificationLevel(checks), checks };

    let openable = false;
    let resumable = false;
    let openableDetail = "目标工具未提供可打开的 resume plan";
    try {
      const resumePlan = await this.bridge.resume(current.operationId, { mode: "native" });
      openable = Boolean(resumePlan.nativeId || resumePlan.command || resumePlan.handoff);
      resumable = openable
        && target.adapter.manifest.capabilities.includes("resume.native")
        && resumePlan.mode === "native"
        && Boolean(resumePlan.nativeId || resumePlan.command);
      openableDetail = openable
        ? resumePlan.command
          ? `可执行打开：${resumePlan.command.executableId}`
          : resumePlan.nativeId
            ? `可打开原生会话：${resumePlan.nativeId}`
            : "可打开交接文件"
        : "resume plan 缺少可打开目标";
    } catch (error) {
      openableDetail = `打开能力检查失败：${formatMigrationError(error)}`;
    }
    checks.push({ level: "OPENABLE", ok: openable, detail: openableDetail, checkedAt });
    checks.push({
      level: "RESUMABLE",
      ok: resumable,
      detail: resumable
        ? "目标工具支持原生继续对话"
        : "目标工具未确认原生继续能力",
      checkedAt,
    });
    return { level: highestVerificationLevel(checks), checks };
  }

  private releaseMigrationMemory(): void {
    const sessions = (this.bridge as unknown as { sessions?: { clearCache?: () => void } }).sessions;
    sessions?.clearCache?.();
    collectGarbage?.();
  }

  private parseConversationId(id: string): SessionRef & { nativeId: string } {
    const separator = id.indexOf(":");
    if (separator <= 0 || separator === id.length - 1) {
      throw new Error(`对话 ID 无效: ${id}`);
    }
    return {
      pluginId: id.slice(0, separator),
      nativeId: id.slice(separator + 1),
    };
  }

  private bindingByPluginId(pluginId: string): AdapterBinding {
    const binding = this.bindings.find((item) => item.pluginId === pluginId);
    if (!binding) throw new Error(`未注册的适配器: ${pluginId}`);
    return binding;
  }

  private bindingByHarnessId(harnessId: string): AdapterBinding {
    const binding = this.bindings.find((item) => item.harnessId === harnessId);
    if (!binding) throw new Error(`未注册的 AI 工具: ${harnessId}`);
    return binding;
  }

  private mapConflictPolicy(policy: MigrationRequest["options"]["duplicatePolicy"]) {
    if (policy === "copy") return "fork" as const;
    if (policy === "skip") return "skip" as const;
    return "overwrite" as const;
  }

  private stageForState(state: OperationState): string {
    switch (state) {
      case "DISCOVERED":
      case "SNAPSHOTTED":
        return "正在读取对话";
      case "PLANNED":
      case "VALIDATED":
      case "READY":
      case "RESERVED":
        return "正在检查目标工具";
      case "STAGED":
      case "WRITTEN":
        return "正在写入目标工具";
      case "VERIFYING":
        return "正在检查迁移结果";
      case "COMMITTED":
      case "RESUMABLE":
      case "COMPLETED":
      case "ALREADY_CURRENT":
        return "迁移完成";
      case "FAILED":
      case "COMMIT_UNKNOWN":
        return "迁移未完成";
      case "CANCELLED":
        return "已取消";
      case "ROLLED_BACK":
        return "已恢复原样";
      default:
        return "正在处理";
    }
  }

  private operationToRecord(operation: OperationRecord): MigrationRecord {
    const sourceMetadata = operation.plan.source.metadata ?? {};
    const sourcePluginId = typeof sourceMetadata.originalPluginId === "string"
      ? sourceMetadata.originalPluginId
      : operation.plan.source.pluginId;
    const targetPluginId = operation.plan.target.pluginId;
    const source = this.bindings.find((binding) => binding.pluginId === sourcePluginId);
    const target = this.bindings.find((binding) => binding.pluginId === targetPluginId);
    const conversationId = typeof sourceMetadata.conversationId === "string"
      ? sourceMetadata.conversationId
      : conversationIdFromOperation(operation);
    const status = statusFromOperationState(operation.state);
    const terminal = !["running"].includes(status);
    const written = hasCommittedWrite(operation);
    const operationError = formatOperationError(operation);
    const verificationChecks: MigrationVerificationCheck[] = written || status === "failed" || status === "rolled_back"
      ? [{
          level: "WRITTEN",
          ok: written,
          detail: written
            ? operation.verification?.ok
              ? "目标已写入，并通过核心内容校验"
              : "目标已写入；历史记录未复检目标列表"
            : `目标提交未完成：${operationError ?? operation.state}`,
          checkedAt: operation.updatedAt,
        }]
      : [];
    const itemStatus = status === "success"
      ? "success"
      : status === "rolled_back"
        ? "rolled_back"
        : status === "failed"
          ? "failed"
          : "running";
    return normalizeMigrationRecord({
      id: operation.operationId,
      sourceId: source?.harnessId ?? sourcePluginId,
      targetId: target?.harnessId ?? targetPluginId,
      conversationIds: conversationId ? [conversationId] : [],
      runtimeMode: "real",
      status,
      progress: Math.round(operation.progress * 100),
      createdAt: operation.createdAt,
      completedAt: terminal ? operation.updatedAt : undefined,
      durationSeconds: terminal
        ? Math.max(1, Math.round((Date.parse(operation.updatedAt) - Date.parse(operation.createdAt)) / 1000))
        : undefined,
      message: status === "success"
        ? "已写入并通过核心校验（历史记录未复检目标列表）"
        : status === "rolled_back"
          ? "该操作已回滚"
          : status === "running"
            ? this.stageForState(operation.state)
            : operationError ?? "操作失败",
      error: operationError,
      backupPath: operation.backupId,
      verificationLevel: written ? "WRITTEN" : undefined,
      verificationChecks,
      items: [{
        conversationId,
        operationId: operation.operationId,
        status: itemStatus,
        verificationLevel: written ? "WRITTEN" : undefined,
        verificationChecks,
        targetConversationId: operation.target?.nativeId
          ? `${operation.target.pluginId}:${operation.target.nativeId}`
          : undefined,
        error: operationError,
        startedAt: operation.createdAt,
        completedAt: terminal ? operation.updatedAt : undefined,
        backupId: operation.backupId,
      }],
      operationIds: [operation.operationId],
      failedConversationIds: status === "failed" && conversationId ? [conversationId] : [],
    }, "real");
  }

  private readMigrationHistory(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.migrationHistoryPath, "utf8")) as {
        version?: number;
        records?: MigrationRecord[];
      };
      if (parsed.version !== 1 || !Array.isArray(parsed.records)) return;
      for (const record of parsed.records) {
        const normalized = normalizeMigrationRecord(record, "real");
        this.batchHistory.set(normalized.id, normalized);
      }
    } catch {
      // First run or an unreadable legacy ledger.
    }
  }

  private persistMigrationHistory(): void {
    try {
      mkdirSync(path.dirname(this.migrationHistoryPath), { recursive: true });
      const temporaryPath = `${this.migrationHistoryPath}.tmp`;
      writeFileSync(
        temporaryPath,
        JSON.stringify({
          version: 1,
          records: Array.from(this.batchHistory.values()),
        }, null, 2),
        "utf8",
      );
      renameSync(temporaryPath, this.migrationHistoryPath);
    } catch (error) {
      debugLog("migration", "history-persist-error", { error });
    }
  }

  private readSettings(): AppSettings {
    try {
      const parsed = JSON.parse(readFileSync(this.settingsPath, "utf8")) as PersistedGuiSettings;
      if (parsed.version === 1 && parsed.settings) {
        return normalizePersistedSettings(parsed.settings);
      }
    } catch {
      // Use defaults on first run.
    }
    return normalizePersistedSettings(undefined);
  }

  private persistSettings(): void {
    try {
      mkdirSync(path.dirname(this.settingsPath), { recursive: true });
      const temporaryPath = `${this.settingsPath}.tmp`;
      writeFileSync(
        temporaryPath,
        JSON.stringify({ version: 1, settings: this.settings } satisfies PersistedGuiSettings, null, 2),
        "utf8",
      );
      renameSync(temporaryPath, this.settingsPath);
    } catch (error) {
      debugLog("settings", "persist-error", { error });
      throw new Error(`设置保存失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
