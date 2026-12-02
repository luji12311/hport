import { mockApi } from '../data/mock';
import type { HarnessBridgeApi } from '../types';

const nativeApi = window.harnessbridge;

/**
 * The desktop shell injects window.harnessbridge. Each missing method falls back
 * independently so the renderer also works as a standalone browser preview.
 */
export const bridge: HarnessBridgeApi = {
  getRuntimeInfo: () => nativeApi?.getRuntimeInfo?.() ?? mockApi.getRuntimeInfo(),
  getTools: () => nativeApi?.getTools?.() ?? mockApi.getTools(),
  listConversations: (options) =>
    nativeApi?.listConversations?.(options) ?? mockApi.listConversations(options),
  getConversation: (id) => nativeApi?.getConversation?.(id) ?? mockApi.getConversation(id),
  inspectMigration: (request) =>
    nativeApi?.inspectMigration?.(request) ?? mockApi.inspectMigration(request),
  startMigration: (request, onProgress) =>
    nativeApi?.startMigration?.(request, onProgress) ?? mockApi.startMigration(request, onProgress),
  getMigrationHistory: () =>
    nativeApi?.getMigrationHistory?.() ?? mockApi.getMigrationHistory(),
  getSettings: () => nativeApi?.getSettings?.() ?? mockApi.getSettings(),
  saveSettings: (settings) => nativeApi?.saveSettings?.(settings) ?? mockApi.saveSettings(settings),
  closeTarget: (toolId) => nativeApi?.closeTarget?.(toolId) ?? mockApi.closeTarget(toolId),
  openTarget: (toolId) => nativeApi?.openTarget?.(toolId) ?? mockApi.openTarget(toolId),
  rollbackMigration: (recordId) =>
    nativeApi?.rollbackMigration?.(recordId) ?? mockApi.rollbackMigration(recordId),
  listPlugins: () => nativeApi?.listPlugins?.() ?? mockApi.listPlugins(),
  installPlugin: (request) => nativeApi?.installPlugin?.(request) ?? mockApi.installPlugin(request),
  installStorePlugin: (pluginId) =>
    nativeApi?.installStorePlugin?.(pluginId) ?? Promise.reject(new Error('Plugin store is only available in the desktop app')),
  setPluginEnabled: (pluginId, enabled) =>
    nativeApi?.setPluginEnabled?.(pluginId, enabled) ??
    mockApi.setPluginEnabled(pluginId, enabled),
  openPluginDirectory: () =>
    nativeApi?.openPluginDirectory?.() ?? mockApi.openPluginDirectory(),
  exportTransferPackage: (request) =>
    nativeApi?.exportTransferPackage?.(request) ?? mockApi.exportTransferPackage(request),
  inspectTransferPackage: () =>
    nativeApi?.inspectTransferPackage?.() ?? mockApi.inspectTransferPackage(),
  importTransferPackage: (request) =>
    nativeApi?.importTransferPackage?.(request) ?? mockApi.importTransferPackage(request),
  renameConversation: (conversationId, title) =>
    nativeApi?.renameConversation?.(conversationId, title) ?? mockApi.renameConversation(conversationId, title),
  setConversationLifecycle: (conversationId, lifecycle) =>
    nativeApi?.setConversationLifecycle?.(conversationId, lifecycle) ?? mockApi.setConversationLifecycle(conversationId, lifecycle),
};

export const isMockMode = !nativeApi;
export const hasNativeApi = Boolean(nativeApi);
