import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import type {
  AppSettings,
  Conversation,
  ConversationDetail,
  ConversationAdminResult,
  ExportTransferPackageRequest,
  ExportTransferPackageResult,
  HarnessBridgeApi,
  ImportTransferPackageRequest,
  ImportTransferPackageResult,
  InspectTransferPackageResult,
  InstallPluginRequest,
  ListConversationsOptions,
  MigrationCheck,
  MigrationProgress,
  MigrationRecord,
  MigrationRequest,
  PluginInfo,
  Tool,
} from "../shared/types";

const CHANNELS = {
  getRuntimeInfo: "harnessbridge:get-runtime-info",
  getTools: "harnessbridge:get-tools",
  listConversations: "harnessbridge:list-conversations",
  getConversation: "harnessbridge:get-conversation",
  inspectMigration: "harnessbridge:inspect-migration",
  startMigration: "harnessbridge:start-migration",
  migrationProgress: "harnessbridge:migration-progress",
  getMigrationHistory: "harnessbridge:get-migration-history",
  getSettings: "harnessbridge:get-settings",
  saveSettings: "harnessbridge:save-settings",
  closeTarget: "harnessbridge:close-target",
  openTarget: "harnessbridge:open-target",
  rollbackMigration: "harnessbridge:rollback-migration",
  listPlugins: "harnessbridge:list-plugins",
  installPlugin: "harnessbridge:install-plugin",
  installStorePlugin: "harnessbridge:install-store-plugin",
  setPluginEnabled: "harnessbridge:set-plugin-enabled",
  openPluginDirectory: "harnessbridge:open-plugin-directory",
  exportTransferPackage: "harnessbridge:export-transfer-package",
  inspectTransferPackage: "harnessbridge:inspect-transfer-package",
  importTransferPackage: "harnessbridge:import-transfer-package",
  renameConversation: "harnessbridge:rename-conversation",
  setConversationLifecycle: "harnessbridge:set-conversation-lifecycle",
} as const;

interface StartMigrationEnvelope {
  requestId: string;
  request: MigrationRequest;
}

interface MigrationProgressEnvelope {
  requestId: string;
  progress: MigrationProgress;
}

const api: HarnessBridgeApi = {
  getRuntimeInfo: () => ipcRenderer.invoke(CHANNELS.getRuntimeInfo),
  getTools: () => ipcRenderer.invoke(CHANNELS.getTools) as Promise<Tool[]>,
  listConversations: (options?: ListConversationsOptions) =>
    ipcRenderer.invoke(CHANNELS.listConversations, options) as Promise<Conversation[]>,
  getConversation: (id: string) =>
    ipcRenderer.invoke(CHANNELS.getConversation, id) as Promise<ConversationDetail>,
  inspectMigration: (request: MigrationRequest) =>
    ipcRenderer.invoke(CHANNELS.inspectMigration, request) as Promise<MigrationCheck>,
  startMigration: async (request, onProgress) => {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const listener = (_event: IpcRendererEvent, payload: MigrationProgressEnvelope) => {
      if (payload?.requestId !== requestId) return;
      onProgress?.(payload.progress);
    };

    ipcRenderer.on(CHANNELS.migrationProgress, listener);
    try {
      const envelope: StartMigrationEnvelope = { requestId, request };
      return (await ipcRenderer.invoke(
        CHANNELS.startMigration,
        envelope,
      )) as MigrationRecord;
    } finally {
      ipcRenderer.removeListener(CHANNELS.migrationProgress, listener);
    }
  },
  getMigrationHistory: () =>
    ipcRenderer.invoke(CHANNELS.getMigrationHistory) as Promise<MigrationRecord[]>,
  getSettings: () => ipcRenderer.invoke(CHANNELS.getSettings) as Promise<AppSettings>,
  saveSettings: (settings: AppSettings) =>
    ipcRenderer.invoke(CHANNELS.saveSettings, settings) as Promise<AppSettings>,
  closeTarget: async (toolId: string) => {
    await ipcRenderer.invoke(CHANNELS.closeTarget, toolId);
  },
  openTarget: async (toolId: string) => {
    await ipcRenderer.invoke(CHANNELS.openTarget, toolId);
  },
  rollbackMigration: (recordId: string) =>
    ipcRenderer.invoke(CHANNELS.rollbackMigration, recordId) as Promise<MigrationRecord>,
  listPlugins: () => ipcRenderer.invoke(CHANNELS.listPlugins) as Promise<PluginInfo[]>,
  installPlugin: (request?: InstallPluginRequest) =>
    ipcRenderer.invoke(CHANNELS.installPlugin, request) as Promise<PluginInfo | null>,
  installStorePlugin: (pluginId: string) =>
    ipcRenderer.invoke(CHANNELS.installStorePlugin, pluginId) as Promise<PluginInfo>,
  setPluginEnabled: (pluginId: string, enabled: boolean) =>
    ipcRenderer.invoke(CHANNELS.setPluginEnabled, { pluginId, enabled }) as Promise<PluginInfo>,
  openPluginDirectory: async () => {
    await ipcRenderer.invoke(CHANNELS.openPluginDirectory);
  },
  exportTransferPackage: (request: ExportTransferPackageRequest) =>
    ipcRenderer.invoke(CHANNELS.exportTransferPackage, request) as Promise<ExportTransferPackageResult>,
  inspectTransferPackage: () =>
    ipcRenderer.invoke(CHANNELS.inspectTransferPackage) as Promise<InspectTransferPackageResult | null>,
  importTransferPackage: (request: ImportTransferPackageRequest) =>
    ipcRenderer.invoke(CHANNELS.importTransferPackage, request) as Promise<ImportTransferPackageResult>,
  renameConversation: (conversationId: string, title: string) =>
    ipcRenderer.invoke(CHANNELS.renameConversation, conversationId, title) as Promise<ConversationAdminResult>,
  setConversationLifecycle: (conversationId: string, lifecycle: "active" | "archived" | "deleted") =>
    ipcRenderer.invoke(CHANNELS.setConversationLifecycle, conversationId, lifecycle) as Promise<ConversationAdminResult>,
};

contextBridge.exposeInMainWorld("harnessbridge", api);
