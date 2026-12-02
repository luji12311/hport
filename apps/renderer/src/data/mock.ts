import { readInitialSettings } from '../lib/theme';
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
  InstallPluginRequest,
  MigrationCheck,
  MigrationRecord,
  MigrationRequest,
  PluginInfo,
  Project,
  Tool,
} from '../types';

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
const daysAgo = (days: number) => hoursAgo(days * 24);

export const mockTools: Tool[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    shortName: 'CC',
    color: '#d2a8ff',
    logoUrl: './tools/claude-code.svg',
    sessionCount: 128,
    connected: true,
    writable: true,
    running: false,
    version: '2.1.12',
    dataPath: 'C:\\Users\\me\\.claude\\projects',
    description: '读取和写入 Claude Code 的本地对话库',
  },
  {
    id: 'codex',
    name: 'Codex',
    shortName: 'CX',
    color: '#7ee7a8',
    logoUrl: './tools/codex.png',
    sessionCount: 86,
    connected: true,
    writable: true,
    running: false,
    recommended: true,
    version: '0.92.0',
    dataPath: 'C:\\Users\\me\\.codex\\sessions',
    description: '推荐目标：可完整接收文字、工具调用和附件',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    shortName: 'CU',
    color: '#9ecbff',
    logoUrl: './tools/cursor.svg',
    sessionCount: 54,
    connected: true,
    writable: true,
    running: false,
    version: '1.8.7',
    dataPath: '%APPDATA%\\Cursor\\User\\workspaceStorage',
    description: '适合继续开发任务，部分思考过程会转为文字',
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    shortName: 'DS',
    color: '#69b7c7',
    logoUrl: './tools/deepseek.svg',
    sessionCount: 37,
    connected: true,
    writable: false,
    running: false,
    version: '0.3.0',
    dataPath: 'C:\\Users\\me\\.dsh',
    description: '当前为只读来源，可迁移到其他工具',
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    shortName: 'WB',
    color: '#57c9b0',
    logoUrl: './tools/workbuddy.svg',
    sessionCount: 19,
    connected: true,
    writable: true,
    running: true,
    version: '2.4.1',
    dataPath: '%APPDATA%\\WorkBuddy\\sessions',
    description: '正在运行；写入前需要先关闭',
  },
  {
    id: 'mimo',
    name: 'MiMo',
    shortName: 'MI',
    color: '#ff8f6b',
    logoUrl: './tools/mimo.svg',
    sessionCount: 28,
    connected: true,
    writable: false,
    running: false,
    version: '1.6.0',
    dataPath: '%LOCALAPPDATA%\\MiMo',
    description: '当前为只读来源',
  },
];

export const mockProjects: Project[] = [
  {
    id: 'harnessbridge',
    name: 'HarnessBridge',
    path: 'E:\\projects\\harness-bridge',
    description: '跨 AI 工具会话迁移工作台',
  },
  {
    id: 'magpie-research',
    name: 'magpie-research',
    path: 'E:\\projects\\magpie-research',
    description: '桌面工作台与模型路由设计研究',
  },
  {
    id: 'ungrouped',
    name: '未分组对话',
    description: '没有关联项目的对话，也可以单独迁移',
  },
];

export const mockConversations: Conversation[] = [
  {
    id: 'hb-1',
    sourceId: 'claude-code',
    projectId: 'harnessbridge',
    projectName: 'HarnessBridge',
    projectPath: 'E:\\projects\\harness-bridge',
    title: '修复 Windows 打包后的自动更新',
    preview: 'electron-builder 打包后自动更新提示签名无效，需要定位 latest.yml 与签名顺序。',
    updatedAt: hoursAgo(0.2),
    messageCount: 86,
    attachmentCount: 2,
    status: 'ready',
    model: 'Claude Sonnet 4.5',
    path: 'C:\\Users\\me\\.claude\\projects\\HarnessBridge\\8f3c.jsonl',
  },
  {
    id: 'hb-2',
    sourceId: 'claude-code',
    projectId: 'harnessbridge',
    projectName: 'HarnessBridge',
    projectPath: 'E:\\projects\\harness-bridge',
    title: '设计跨客户端会话迁移方案',
    preview: '定义统一 IR、能力矩阵、迁移预检和失败恢复策略。',
    updatedAt: hoursAgo(1),
    messageCount: 64,
    attachmentCount: 1,
    status: 'ready',
    model: 'Claude Sonnet 4.5',
  },
  {
    id: 'hb-3',
    sourceId: 'claude-code',
    projectId: 'harnessbridge',
    projectName: 'HarnessBridge',
    projectPath: 'E:\\projects\\harness-bridge',
    title: '插件市场权限模型',
    preview: '插件安装前的权限审查、来源校验与隔离运行策略。',
    updatedAt: hoursAgo(20),
    messageCount: 123,
    attachmentCount: 3,
    status: 'degraded',
    model: 'Claude Sonnet 4.5',
  },
  {
    id: 'hb-4',
    sourceId: 'claude-code',
    projectId: 'harnessbridge',
    projectName: 'HarnessBridge',
    projectPath: 'E:\\projects\\harness-bridge',
    title: '已迁移的旧对话',
    preview: '上次已经完整迁移到 Codex，源文件没有变化。',
    updatedAt: daysAgo(7),
    messageCount: 45,
    attachmentCount: 0,
    status: 'migrated',
    disabled: true,
    disabledReason: '已是最新',
  },
  {
    id: 'mp-1',
    sourceId: 'cursor',
    projectId: 'magpie-research',
    projectName: 'magpie-research',
    projectPath: 'E:\\projects\\magpie-research',
    title: '参考 magpie 设计桌面工作台',
    preview: '高密度列表、轻量胶囊导航和行内可搜索选择器。',
    updatedAt: daysAgo(3),
    messageCount: 52,
    attachmentCount: 4,
    status: 'ready',
    model: 'Cursor Auto',
  },
  {
    id: 'mp-2',
    sourceId: 'claude-code',
    projectId: 'magpie-research',
    projectName: 'magpie-research',
    projectPath: 'E:\\projects\\magpie-research',
    title: '插件权限与敏感信息扫描规则',
    preview: '为迁移管道补充密钥、token 和内网地址识别规则。',
    updatedAt: daysAgo(4),
    messageCount: 19,
    attachmentCount: 0,
    status: 'sensitive',
    sensitiveCount: 2,
    model: 'Claude Sonnet 4.5',
  },
  {
    id: 'cx-1',
    sourceId: 'codex',
    projectId: 'ungrouped',
    projectName: '未分组对话',
    title: 'Codex 独立问答：如何设计限流策略',
    preview: '令牌桶、滑动窗口与多租户公平调度。',
    updatedAt: daysAgo(1),
    messageCount: 31,
    attachmentCount: 0,
    status: 'ready',
    model: 'GPT-5.2-Codex',
  },
  {
    id: 'cx-2',
    sourceId: 'codex',
    projectId: 'ungrouped',
    projectName: '未分组对话',
    title: 'Codex 临时调试：SQLite WAL 恢复',
    preview: '数据库锁定与 WAL 检查点恢复过程。',
    updatedAt: daysAgo(3),
    messageCount: 18,
    attachmentCount: 1,
    status: 'ready',
    model: 'GPT-5.2-Codex',
  },
  {
    id: 'cx-3',
    sourceId: 'codex',
    projectId: 'ungrouped',
    projectName: '未分组对话',
    title: '读取失败的对话',
    preview: '源文件暂时无法读取，重新检查工具后可再试。',
    updatedAt: daysAgo(5),
    messageCount: 0,
    attachmentCount: 0,
    status: 'error',
    disabled: true,
    disabledReason: '暂时不可选',
  },
  {
    id: 'ds-1',
    sourceId: 'dsh',
    projectId: 'harnessbridge',
    projectName: 'HarnessBridge',
    projectPath: 'E:\\projects\\harness-bridge',
    title: 'DeepSeek Harness 会话格式调研',
    preview: 'session.v4.jsonl.zstd 的消息、缓存与工具调用结构。',
    updatedAt: daysAgo(2),
    messageCount: 37,
    attachmentCount: 0,
    status: 'ready',
    model: 'DeepSeek V4.1 Flash',
  },
  {
    id: 'wb-1',
    sourceId: 'workbuddy',
    projectId: 'ungrouped',
    projectName: '未分组对话',
    title: 'WorkBuddy 备份与归档流程',
    preview: '备份文件命名、保留周期和恢复验证。',
    updatedAt: daysAgo(6),
    messageCount: 24,
    attachmentCount: 2,
    status: 'archived',
    disabled: true,
    disabledReason: '已归档',
  },
];

export const defaultSettings: AppSettings = {
  theme: 'dark',
  accentColor: '#0e6f7c',
  mode: 'mass',
  autoScan: true,
  autoBackup: true,
  notifications: true,
  sensitiveInfo: 'prompt',
  diagnosticsEnabled: true,
  defaultSourceId: 'claude-code',
  defaultTargetId: 'codex',
  reduceMotion: false,
  concurrency: 2,
  logLevel: 'info',
  dataPath: '%APPDATA%\\HarnessBridge',
};

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const readStorage = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : clone(fallback);
  } catch {
    return clone(fallback);
  }
};

const writeStorage = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Browser preview remains usable when storage is unavailable.
  }
};

const seedHistory: MigrationRecord[] = [
  {
    id: 'MIG-20261129-143208',
    sourceId: 'claude-code',
    targetId: 'codex',
    conversationIds: ['hb-1', 'hb-2', 'hb-3'],
    runtimeMode: 'preview',
    status: 'success',
    progress: 100,
    createdAt: hoursAgo(2),
    completedAt: hoursAgo(2),
    durationSeconds: 18,
    message: '3 条对话已迁移到 Codex',
    backupPath: 'C:\\Users\\me\\AppData\\Roaming\\HarnessBridge\\backups\\MIG-20261129-143208',
  },
  {
    id: 'MIG-20261128-190801',
    sourceId: 'cursor',
    targetId: 'workbuddy',
    conversationIds: ['mp-1'],
    runtimeMode: 'preview',
    status: 'failed',
    progress: 0,
    createdAt: daysAgo(1),
    durationSeconds: 3,
    message: '1 条对话迁移失败',
    error: '目标工具当时正在运行',
  },
  {
    id: 'BAK-20261127-141822',
    sourceId: 'workbuddy',
    targetId: 'workbuddy',
    conversationIds: ['wb-1'],
    runtimeMode: 'preview',
    status: 'success',
    progress: 100,
    createdAt: daysAgo(2),
    completedAt: daysAgo(2),
    durationSeconds: 8,
    message: '12 条对话已备份',
    backupPath: 'C:\\Users\\me\\AppData\\Roaming\\HarnessBridge\\backups\\BAK-20261127-141822',
  },
];

const buildDetail = (conversation: Conversation): ConversationDetail => ({
  ...conversation,
  messages: [
    {
      id: `${conversation.id}-m1`,
      role: 'user',
      content: conversation.preview,
      createdAt: conversation.updatedAt,
    },
    {
      id: `${conversation.id}-m2`,
      role: 'assistant',
      content:
        conversation.status === 'degraded'
          ? '我先保留对话文字和工具调用，附件会在目标工具里以简化形式保存。迁移后仍可继续这段对话。'
          : '可以。我会先检查来源和目标工具的格式，再生成迁移预览；默认创建副本并保留源对话。',
      thinking: '先确认 schema 与能力差异，再决定哪些内容需要降级保留。',
      toolCalls: [
        {
          name: 'bash',
          command: 'harnessbridge inspect --source claude-code --target codex',
          output: 'preflight ok · 86 messages · 2 attachments · backup enabled',
        },
      ],
    },
    {
      id: `${conversation.id}-m3`,
      role: 'assistant',
      content: '检查完成。原对话会保留，写入前自动备份；失败项可以在迁移记录里单独重试。',
    },
  ],
});

const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => {
    window.setTimeout(resolve, milliseconds);
  });

const mockPlugins: PluginInfo[] = [
  {
    id: 'com.harnessbridge.adapter.claude-code',
    name: 'Claude Code',
    version: '0.1.0',
    description: '读取和写入 Claude Code 原生 JSONL 会话',
    source: 'builtin',
    enabled: true,
    status: 'enabled',
    canToggle: false,
    capabilities: ['discover', 'read', 'write'],
    directory: 'C:\\Users\\me\\AppData\\Roaming\\HarnessBridge\\harnessbridge\\plugins',
  },
  {
    id: 'com.harnessbridge.adapter.codex',
    name: 'Codex',
    version: '0.1.0',
    description: '读取和写入 Codex 原生 rollout JSONL 会话',
    source: 'builtin',
    enabled: true,
    status: 'enabled',
    canToggle: false,
    capabilities: ['discover', 'read', 'write'],
    directory: 'C:\\Users\\me\\AppData\\Roaming\\HarnessBridge\\harnessbridge\\plugins',
  },
  {
    id: 'com.harnessbridge.adapter.dsh',
    name: 'DeepSeek Harness',
    version: '0.1.1',
    description: '读取和写入 DSH V4 原生 JSONL/Zstd 会话',
    source: 'builtin',
    enabled: true,
    status: 'enabled',
    canToggle: false,
    capabilities: ['discover', 'read', 'write'],
    directory: 'C:\\Users\\me\\AppData\\Roaming\\HarnessBridge\\harnessbridge\\plugins',
  },
  {
    id: 'com.example.adapter.local-notes',
    name: 'Local Notes',
    version: '0.2.0',
    description: '示例外部插件，展示本地目录加载与启停状态。',
    source: 'external',
    enabled: true,
    status: 'enabled',
    canToggle: true,
    capabilities: ['discover', 'read'],
    directory: 'C:\\Users\\me\\AppData\\Roaming\\HarnessBridge\\harnessbridge\\plugins\\local-notes',
    path: 'C:\\Users\\me\\AppData\\Roaming\\HarnessBridge\\harnessbridge\\plugins\\local-notes',
  },
];

export const mockApi = {
  async getRuntimeInfo() {
    return { mode: 'preview' as const, label: '预览模式', detail: '当前使用示例数据，未连接本机 HarnessBridge Core。' };
  },

  async getTools(): Promise<Tool[]> {
    return clone(mockTools);
  },

  async listConversations(options?: {
    sourceId?: string;
    query?: string;
    projectId?: string;
  }): Promise<Conversation[]> {
    const query = options?.query?.trim().toLowerCase() ?? '';
    return clone(
      mockConversations.filter((conversation) => {
        if (options?.sourceId && conversation.sourceId !== options.sourceId) return false;
        if (options?.projectId && conversation.projectId !== options.projectId) return false;
        if (!query) return true;
        return `${conversation.title} ${conversation.preview} ${conversation.projectName ?? ''}`
          .toLowerCase()
          .includes(query);
      }),
    );
  },

  async getConversation(id: string): Promise<ConversationDetail> {
    const conversation = mockConversations.find((item) => item.id === id);
    if (!conversation) throw new Error('没有找到这条对话');
    return clone(buildDetail(conversation));
  },

  async inspectMigration(request: MigrationRequest): Promise<MigrationCheck> {
    await wait(280);
    const selected = mockConversations.filter((item) => request.conversationIds.includes(item.id));
    const degradedCount = selected.filter((item) => item.status === 'degraded').length;
    const sensitiveCount = selected.reduce((sum, item) => sum + (item.sensitiveCount ?? 0), 0);
    const target = mockTools.find((tool) => tool.id === request.targetId);
    const targetRunning = Boolean(target?.running);
    const warnings = [
      ...(targetRunning ? ['目标工具正在运行，需要先关闭再继续。'] : []),
      ...(degradedCount ? [`${degradedCount} 条对话的附件会简化，文字不受影响。`] : []),
      ...(sensitiveCount ? [`发现 ${sensitiveCount} 处敏感信息，迁移前会提示处理。`] : []),
    ];
    return {
      id: `CHK-${Date.now()}`,
      sourceId: request.sourceId,
      targetId: request.targetId,
      conversationIds: [...request.conversationIds],
      runtimeMode: 'preview',
      capabilities: target?.writable ? ['read', 'write'] : ['read'],
      missingCapabilities: target?.writable ? [] : ['write'],
      targetLocation: {
        mode: request.targetMode ?? 'reuse-source-project',
        projectId: request.targetProjectId,
        path: request.targetPath,
        description: request.targetMode === 'custom-path' ? '自定义目录' : '复用源项目',
        resolved: true,
      },
      sensitiveMatches: [],
      requiresSensitiveConfirmation: false,
      items: selected.map((item) => ({
        conversationId: item.id,
        readable: !item.disabled,
        degraded: item.status === 'degraded',
        sensitiveCount: item.sensitiveCount ?? 0,
        canMigrate: !item.disabled,
        warnings: item.disabled ? [item.disabledReason ?? '会话不可用'] : [],
      })),
      preservedCount: selected.length - degradedCount,
      degradedCount,
      sensitiveCount,
      originalKept: true,
      backupPath: `C:\\Users\\me\\AppData\\Roaming\\HarnessBridge\\backups\\CHK-${Date.now()}`,
      targetRunning,
      canStart: !targetRunning && selected.length > 0,
      warnings,
      capabilitySummary: [
        {
          label: '完整保留',
          tone: 'success',
          detail: '文字、工具调用和思考过程',
        },
        {
          label: degradedCount ? '附件会简化' : '内容完整',
          tone: degradedCount ? 'warning' : 'success',
          detail: degradedCount ? '不影响继续对话' : '目标工具可完整表达',
        },
        {
          label: '原对话保留',
          tone: 'success',
          detail: '只复制，不删除源内容',
        },
      ],
    };
  },

  async startMigration(
    request: MigrationRequest,
    onProgress?: (progress: import('../types').MigrationProgress) => void,
  ): Promise<MigrationRecord> {
    const target = mockTools.find((tool) => tool.id === request.targetId);
    if (target?.running) throw new Error('目标工具正在运行，请先关闭再继续。');
    const taskId = `MIG-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${Date.now()
      .toString()
      .slice(-6)}`;
    const total = request.conversationIds.length;
    const startedAt = Date.now();
    const stages = [
      ['检查目标工具', 8],
      ['创建安全备份', 20],
      ['读取并转换对话', 48],
      ['写入目标工具', 76],
      ['校验迁移结果', 94],
      ['整理迁移报告', 100],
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
      runtimeMode: 'preview',
    status: 'success',
      progress: 100,
      createdAt: new Date(startedAt).toISOString(),
      completedAt: new Date().toISOString(),
      durationSeconds: Math.max(1, Math.round((Date.now() - startedAt) / 1000)),
      message: `${total} 条对话已迁移到 ${target?.name ?? '目标工具'}`,
      backupPath: `C:\\Users\\me\\AppData\\Roaming\\HarnessBridge\\backups\\${taskId}`,
    };
    const history = readStorage<MigrationRecord[]>('harnessbridge-history', seedHistory);
    writeStorage('harnessbridge-history', [record, ...history]);
    return clone(record);
  },

  async getMigrationHistory(): Promise<MigrationRecord[]> {
    return readStorage<MigrationRecord[]>('harnessbridge-history', seedHistory);
  },

  async getSettings(): Promise<AppSettings> {
    return readInitialSettings(defaultSettings);
  },

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    writeStorage('harnessbridge-settings', settings);
    return clone(settings);
  },

  async closeTarget(toolId: string): Promise<void> {
    await wait(320);
    const tool = mockTools.find((item) => item.id === toolId);
    if (tool) tool.running = false;
  },

  async openTarget(toolId: string): Promise<void> {
    await wait(120);
    const tool = mockTools.find((item) => item.id === toolId);
    if (!tool) throw new Error('目标工具不存在');
  },

  async rollbackMigration(recordId: string): Promise<MigrationRecord> {
    await wait(420);
    const history = readStorage<MigrationRecord[]>('harnessbridge-history', seedHistory);
    const next = history.map((record) =>
      record.id === recordId
        ? {
            ...record,
            status: 'rolled_back' as const,
            progress: 100,
            completedAt: new Date().toISOString(),
            message: '已使用写前备份恢复原样',
          }
        : record,
    );
    writeStorage('harnessbridge-history', next);
    const record = next.find((item) => item.id === recordId);
    if (!record) throw new Error('迁移记录不存在');
    return clone(record);
  },

  async listPlugins(): Promise<PluginInfo[]> {
    return clone(mockPlugins);
  },

  async installPlugin(_request?: InstallPluginRequest): Promise<PluginInfo | null> {
    return null;
  },

  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginInfo> {
    const plugin = mockPlugins.find((item) => item.id === pluginId);
    if (!plugin) throw new Error('插件不存在');
    if (!plugin.canToggle) throw new Error('内置插件始终启用');
    plugin.enabled = enabled;
    plugin.status = enabled ? 'enabled' : 'disabled';
    plugin.error = undefined;
    return clone(plugin);
  },

  async openPluginDirectory(): Promise<void> {
    // Browser preview has no filesystem shell.
  },

  async exportTransferPackage(request: ExportTransferPackageRequest): Promise<ExportTransferPackageResult> {
    return { output: 'mock-transfer.hcp', packageId: 'mock-package', sessions: request.conversationIds.length, files: request.conversationIds.length + 1 };
  },

  async inspectTransferPackage(): Promise<InspectTransferPackageResult | null> {
    return {
      packagePath: 'mock-transfer.hcp',
      packageId: 'mock-package',
      sessions: [{ key: 'mock-session', title: 'Mock 迁移会话', entries: 4, assets: 0, sourcePluginId: 'mock', sourceHarnessId: 'mock', sourceNativeId: 'mock-source' }],
    };
  },

  async importTransferPackage(_request: ImportTransferPackageRequest): Promise<ImportTransferPackageResult> {
    return { packageId: 'mock-package', sessions: [{ key: 'mock-session', sourceNativeId: 'mock-source', targetNativeId: 'mock-target', operationId: 'mock-operation', state: 'COMPLETED', title: 'Mock 迁移会话' }] };
  },

  async renameConversation(conversationId: string, title: string): Promise<ConversationAdminResult> {
    const conversation = mockConversations.find((item) => item.id === conversationId);
    if (conversation) conversation.title = title;
    return { conversationId, titleOverride: title, lifecycle: conversation?.lifecycle ?? 'active', updatedAt: new Date().toISOString() };
  },

  async setConversationLifecycle(conversationId: string, lifecycle: 'active' | 'archived' | 'deleted'): Promise<ConversationAdminResult> {
    const conversation = mockConversations.find((item) => item.id === conversationId);
    if (conversation) conversation.lifecycle = lifecycle;
    return { conversationId, lifecycle, previousLifecycle: 'active', updatedAt: new Date().toISOString() };
  },
};
