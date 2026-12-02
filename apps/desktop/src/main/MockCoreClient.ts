import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AppSettings,
  Conversation,
  ConversationDetail,
  ConversationAdminResult,
  ExportTransferPackageRequest,
  ExportTransferPackageResult,
  ImportTransferPackageRequest,
  ImportTransferPackageResult,
  InspectTransferPackageResult,
  ListConversationsOptions,
  MigrationCheck,
  MigrationProgress,
  MigrationRecord,
  MigrationRequest,
  PluginInfo,
  Tool,
} from "../shared/types";
import {
  buildDetail,
  mockConversations,
  mockTools,
  seedHistory,
} from "./mock-data";
import { normalizePersistedSettings } from "./settings";

interface PersistedState {
  version: 1;
  settings: Partial<AppSettings>;
  history: MigrationRecord[];
  runningToolIds: string[];
}

const clone = <T,>(value: T): T => structuredClone(value);
const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });

export class MockCoreClient {
  async getRuntimeInfo() {
    return { mode: "preview" as const, label: "预览模式", detail: "真实 Core 初始化失败，当前显示示例数据。" };
  }

  private settings: AppSettings;
  private history: MigrationRecord[];
  private readonly storagePath?: string;
  private readonly pluginDirectory: string;
  private plugins: PluginInfo[];

  constructor(storagePath?: string) {
    this.storagePath = storagePath;
    this.pluginDirectory = join(
      dirname(storagePath ?? join(process.cwd(), "mock-core.json")),
      "plugins",
    );
    this.plugins = [
      {
        id: "com.harnessbridge.adapter.claude-code",
        name: "Claude Code",
        version: "0.1.0",
        description: "读取和写入 Claude Code 原生 JSONL 会话",
        source: "builtin",
        enabled: true,
        status: "enabled",
        canToggle: false,
        capabilities: ["discover", "read", "write"],
        directory: this.pluginDirectory,
      },
      {
        id: "com.harnessbridge.adapter.codex",
        name: "Codex",
        version: "0.1.0",
        description: "读取和写入 Codex 原生 rollout JSONL 会话",
        source: "builtin",
        enabled: true,
        status: "enabled",
        canToggle: false,
        capabilities: ["discover", "read", "write"],
        directory: this.pluginDirectory,
      },
      {
        id: "com.harnessbridge.adapter.dsh",
        name: "DeepSeek Harness",
        version: "0.1.1",
        description: "读取和写入 DSH V4 原生 JSONL/Zstd 会话",
        source: "builtin",
        enabled: true,
        status: "enabled",
        canToggle: false,
        capabilities: ["discover", "read", "write"],
        directory: this.pluginDirectory,
      },
    ];
    const persisted = this.readPersistedState();
    this.settings = normalizePersistedSettings(persisted?.settings);
    this.history = persisted?.history ?? clone(seedHistory);

    if (persisted) {
      for (const tool of mockTools) {
        tool.running = persisted.runningToolIds.includes(tool.id);
      }
    }
  }

  async getTools(): Promise<Tool[]> {
    return clone(mockTools);
  }

  async listConversations(options?: ListConversationsOptions): Promise<Conversation[]> {
    const query = options?.query?.trim().toLowerCase() ?? "";
    return clone(
      mockConversations.filter((conversation) => {
        if (options?.sourceId && conversation.sourceId !== options.sourceId) return false;
        if (options?.projectId && conversation.projectId !== options.projectId) return false;
        if (!query) return true;
        return `${conversation.title} ${conversation.preview} ${conversation.projectName ?? ""}`
          .toLowerCase()
          .includes(query);
      }),
    );
  }

  async getConversation(id: string): Promise<ConversationDetail> {
    const conversation = mockConversations.find((item) => item.id === id);
    if (!conversation) throw new Error("没有找到这条对话");
    return clone(buildDetail(conversation));
  }

  async inspectMigration(request: MigrationRequest): Promise<MigrationCheck> {
    await wait(280);
    const selected = mockConversations.filter(
      (item) =>
        request.conversationIds.includes(item.id) && item.sourceId === request.sourceId,
    );
    const degradedCount = selected.filter((item) => item.status === "degraded").length;
    const sensitiveCount = selected.reduce((sum, item) => sum + (item.sensitiveCount ?? 0), 0);
    const target = mockTools.find((tool) => tool.id === request.targetId);
    const targetRunning = Boolean(target?.running);
    const targetReadOnly = target ? !target.writable : true;
    const sensitiveBlocked =
      sensitiveCount > 0 && request.options.sensitiveInfo === "stop";
    const warnings = [
      ...(targetRunning ? ["目标工具正在运行，需要先关闭再继续。"] : []),
      ...(targetReadOnly ? ["目标工具当前是只读的，请换一个可写入的工具。"] : []),
      ...(degradedCount ? [`${degradedCount} 条对话的附件会简化，文字不受影响。`] : []),
      ...(sensitiveCount ? [`发现 ${sensitiveCount} 处敏感信息，迁移前会提示处理。`] : []),
      ...(sensitiveBlocked ? ["当前设置会阻止含敏感信息的对话迁移。"] : []),
    ];

    return {
      id: `CHK-${Date.now()}`,
      sourceId: request.sourceId,
      targetId: request.targetId,
      conversationIds: [...request.conversationIds],
      runtimeMode: "preview",
      capabilities: target?.writable ? ["read", "write"] : ["read"],
      missingCapabilities: target?.writable ? [] : ["write"],
      targetLocation: {
        mode: request.targetMode ?? "reuse-source-project",
        projectId: request.targetProjectId,
        path: request.targetPath,
        description: request.targetMode === "custom-path" ? "自定义目录" : "复用源项目",
        resolved: true,
      },
      sensitiveMatches: [],
      requiresSensitiveConfirmation: false,
      items: selected.map((item) => ({
        conversationId: item.id,
        readable: !item.disabled,
        degraded: item.status === "degraded",
        sensitiveCount: item.sensitiveCount ?? 0,
        canMigrate: !item.disabled,
        warnings: item.disabled ? [item.disabledReason ?? "会话不可用"] : [],
      })),
      preservedCount: Math.max(0, selected.length - degradedCount),
      degradedCount,
      sensitiveCount,
      originalKept: true,
      backupPath: request.options.backup
        ? `${this.settings.dataPath}\\backups\\CHK-${Date.now()}`
        : "本次迁移未开启备份",
      targetRunning,
      canStart:
        !targetRunning &&
        !targetReadOnly &&
        !sensitiveBlocked &&
        selected.length > 0 &&
        selected.every((item) => !item.disabled),
      warnings,
      capabilitySummary: [
        {
          label: "完整保留",
          tone: "success",
          detail: "文字、工具调用和思考过程",
        },
        {
          label: degradedCount ? "附件会简化" : "内容完整",
          tone: degradedCount ? "warning" : "success",
          detail: degradedCount ? "不影响继续对话" : "目标工具可完整表达",
        },
        {
          label: "原对话保留",
          tone: "success",
          detail: "只复制，不删除源内容",
        },
      ],
    };
  }

  async startMigration(
    request: MigrationRequest,
    onProgress?: (progress: MigrationProgress) => void,
  ): Promise<MigrationRecord> {
    const target = mockTools.find((tool) => tool.id === request.targetId);
    if (!target) throw new Error("目标工具不存在");
    if (target.running) throw new Error("目标工具正在运行，请先关闭再继续。");
    if (!target.writable) throw new Error("目标工具当前是只读的，请换一个可写入的工具。");
    if (request.conversationIds.length === 0) throw new Error("请至少选择一条对话");

    const selected = mockConversations.filter(
      (item) =>
        request.conversationIds.includes(item.id) && item.sourceId === request.sourceId,
    );
    if (selected.length !== request.conversationIds.length) {
      throw new Error("部分对话不存在或不属于所选来源工具");
    }
    if (selected.some((item) => item.disabled)) {
      throw new Error("所选对话中有当前不可迁移的项目");
    }
    if (
      request.options.sensitiveInfo === "stop" &&
      selected.some((item) => (item.sensitiveCount ?? 0) > 0)
    ) {
      throw new Error("所选对话包含敏感信息，当前设置已阻止迁移");
    }

    const taskId = `MIG-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${Date.now()
      .toString()
      .slice(-6)}`;
    const total = selected.length;
    const startedAt = Date.now();
    const stages = [
      ["检查目标工具", 8],
      ["创建安全备份", 20],
      ["读取并转换对话", 48],
      ["写入目标工具", 76],
      ["校验迁移结果", 94],
      ["整理迁移报告", 100],
    ] as const;

    for (const [stage, progress] of stages) {
      await wait(380);
      onProgress?.({
        taskId,
        progress,
        stage,
        completed: Math.min(total, Math.floor((progress / 100) * total)),
        failed: 0,
        total,
        message: stage,
      });
    }

    const record: MigrationRecord = {
      id: taskId,
      sourceId: request.sourceId,
      targetId: request.targetId,
      conversationIds: [...request.conversationIds],
      runtimeMode: "preview",
      status: "success",
      progress: 100,
      createdAt: new Date(startedAt).toISOString(),
      completedAt: new Date().toISOString(),
      durationSeconds: Math.max(1, Math.round((Date.now() - startedAt) / 1000)),
      message: `${total} 条对话已迁移到 ${target.name}`,
      backupPath: request.options.backup
        ? `${this.settings.dataPath}\\backups\\${taskId}`
        : undefined,
    };
    this.history = [record, ...this.history];
    this.persist();
    return clone(record);
  }

  async getMigrationHistory(): Promise<MigrationRecord[]> {
    return clone(this.history);
  }

  async getSettings(): Promise<AppSettings> {
    return clone(this.settings);
  }

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    this.settings = clone(settings);
    this.persist();
    return clone(this.settings);
  }

  async closeTarget(toolId: string): Promise<void> {
    await wait(320);
    const tool = mockTools.find((item) => item.id === toolId);
    if (!tool) throw new Error("目标工具不存在");
    tool.running = false;
    this.persist();
  }

  async openTarget(toolId: string): Promise<void> {
    await wait(120);
    const tool = mockTools.find((item) => item.id === toolId);
    if (!tool) throw new Error("目标工具不存在");
    tool.running = true;
    this.persist();
  }

  async rollbackMigration(recordId: string): Promise<MigrationRecord> {
    await wait(420);
    const record = this.history.find((item) => item.id === recordId);
    if (!record) throw new Error("迁移记录不存在");
    record.status = "rolled_back";
    record.progress = 100;
    record.completedAt = new Date().toISOString();
    record.message = "已使用写前备份恢复原样";
    record.error = undefined;
    this.persist();
    return clone(record);
  }

  async renameConversation(conversationId: string, title: string): Promise<ConversationAdminResult> {
    return { conversationId, titleOverride: title, lifecycle: "active", updatedAt: new Date().toISOString() };
  }

  async setConversationLifecycle(conversationId: string, lifecycle: "active" | "archived" | "deleted"): Promise<ConversationAdminResult> {
    return { conversationId, lifecycle, previousLifecycle: "active", updatedAt: new Date().toISOString() };
  }

  async listPlugins(): Promise<PluginInfo[]> {
    return clone(this.plugins);
  }

  async installPlugin(_sourceDirectory: string): Promise<PluginInfo> {
    const plugin: PluginInfo = {
      id: `com.mock.plugin.${Date.now()}`,
      name: "Mock 外部插件",
      version: "0.0.0",
      description: "用于桌面降级模式的插件管理预览",
      source: "external",
      enabled: true,
      status: "enabled",
      canToggle: true,
      capabilities: ["discover", "read"],
      directory: this.pluginDirectory,
      path: this.pluginDirectory,
    };
    this.plugins.push(plugin);
    return clone(plugin);
  }

  async installStorePlugin(pluginId: string): Promise<PluginInfo> {
    const plugin: PluginInfo = {
      id: pluginId,
      name: "Mock 商店插件",
      version: "0.0.0",
      description: "用于桌面降级模式的插件商店预览",
      source: "external",
      enabled: true,
      status: "enabled",
      canToggle: true,
      capabilities: ["discover", "read"],
      directory: this.pluginDirectory,
      path: this.pluginDirectory,
    };
    this.plugins.push(plugin);
    return clone(plugin);
  }

  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginInfo> {
    const plugin = this.plugins.find((item) => item.id === pluginId);
    if (!plugin) throw new Error("插件不存在");
    if (!plugin.canToggle) throw new Error("内置插件始终启用");
    plugin.enabled = enabled;
    plugin.status = enabled ? "enabled" : "disabled";
    plugin.error = undefined;
    return clone(plugin);
  }

  async exportTransferPackage(request: ExportTransferPackageRequest): Promise<ExportTransferPackageResult> {
    await wait(300);
    return { output: join(this.pluginDirectory, "mock-transfer.hcp"), packageId: `mock-${Date.now()}`, sessions: request.conversationIds.length, files: request.conversationIds.length + 1 };
  }

  async inspectTransferPackage(): Promise<InspectTransferPackageResult | null> {
    await wait(200);
    const conversation = mockConversations[0];
    const nativeId = conversation.id.split(':').at(-1) ?? conversation.id;
    return {
      packagePath: join(this.pluginDirectory, "mock-transfer.hcp"),
      packageId: "mock-package",
      sessions: [{ key: nativeId, title: conversation.title, entries: conversation.messageCount, assets: conversation.attachmentCount, sourcePluginId: "mock", sourceHarnessId: "mock", sourceNativeId: nativeId }],
    };
  }

  async importTransferPackage(request: ImportTransferPackageRequest): Promise<ImportTransferPackageResult> {
    await wait(300);
    return { packageId: "mock-package", sessions: [{ key: "mock-session", sourceNativeId: "mock-source", targetNativeId: `mock-${Date.now()}`, operationId: `mock-op-${Date.now()}`, state: "COMPLETED", title: "Mock 导入会话" }] };
  }

  getPluginDirectory(): string {
    try {
      mkdirSync(this.pluginDirectory, { recursive: true });
    } catch {
      // Mock mode remains usable when the directory is read-only.
    }
    return this.pluginDirectory;
  }

  private readPersistedState(): PersistedState | undefined {
    if (!this.storagePath) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(this.storagePath, "utf8")) as Partial<PersistedState>;
      if (
        parsed.version !== 1 ||
        !parsed.settings ||
        !Array.isArray(parsed.history) ||
        !Array.isArray(parsed.runningToolIds)
      ) {
        return undefined;
      }
      return parsed as PersistedState;
    } catch {
      return undefined;
    }
  }

  private persist(): void {
    if (!this.storagePath) return;
    try {
      mkdirSync(dirname(this.storagePath), { recursive: true });
      const state: PersistedState = {
        version: 1,
        settings: this.settings,
        history: this.history,
        runningToolIds: mockTools.filter((tool) => tool.running).map((tool) => tool.id),
      };
      const temporaryPath = `${this.storagePath}.tmp`;
      writeFileSync(temporaryPath, JSON.stringify(state, null, 2), "utf8");
      renameSync(temporaryPath, this.storagePath);
    } catch {
      // Mock mode stays usable even when the user data directory is read-only.
    }
  }
}
