import { app, BrowserWindow, dialog, ipcMain, session, shell } from "electron";
import { autoUpdater } from "electron-updater";
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MigrationProgress, MigrationRequest } from "../shared/types";
import { MockCoreClient } from "./MockCoreClient";
import type { CoreClient as CoreClientInstance } from "./CoreClient";
import { applyNativeTheme, getWindowBackgroundColor } from "./theme";
import { debugLog, getElectronLogPath, initializeDebugLog } from "./debug-log";
import {
  crashLog,
  getCrashLogPath,
  getRendererCrashPagePath,
  initializeCrashGuard,
} from "./crash-guard";
import {
  validateBoolean,
  validateListOptions,
  validateMigrationRequest,
  validateOneOf,
  validateSettings,
  validateString,
} from "./validation";

const debugDataRoot = process.env.HARNESSBRIDGE_DATA_DIR?.trim() || app.getPath("userData");
initializeDebugLog(debugDataRoot);
const electronLogPath = getElectronLogPath();
app.commandLine.appendSwitch("enable-logging");
app.commandLine.appendSwitch("log-level", "0");
if (electronLogPath) app.commandLine.appendSwitch("log-file", electronLogPath);
debugLog("process", "main-module-loaded", { pid: process.pid, argv: process.argv, dataRoot: debugDataRoot });
process.on("warning", (warning) => debugLog("process", "warning", warning));
process.on("uncaughtExceptionMonitor", (error) => debugLog("process", "uncaughtExceptionMonitor", error));

app.disableHardwareAcceleration();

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

let core: MockCoreClient | CoreClientInstance;

function logStartupError(error: unknown): void {
  const message = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  crashLog("startup-error", error);
  try {
    const logPath = path.join(path.dirname(getCrashLogPath()), "startup-error.log");
    appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, "utf8");
  } catch {
    // Keep the original startup failure visible even if logging fails.
  }
}

function logTrace(message: string): void {
  try {
    const logPath = path.join(path.dirname(getCrashLogPath()), "startup-trace.log");
    appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, "utf8");
  } catch {
    // Tracing is best-effort.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function setupAutoUpdater(): void {
  if (!app.isPackaged) return;
  autoUpdater.logger = console;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("update-available", (info) => debugLog("updater", "available", { version: info.version }));
  autoUpdater.on("update-not-available", (info) => debugLog("updater", "not-available", { version: info.version }));
  autoUpdater.on("download-progress", (progress) => debugLog("updater", "progress", { percent: progress.percent }));
  autoUpdater.on("update-downloaded", (info) => {
    debugLog("updater", "downloaded", { version: info.version });
    void dialog.showMessageBox({
      type: "info",
      title: "HPort 更新已就绪",
      message: `新版本 ${info.version} 已下载`,
      detail: "立即重启完成更新，或稍后重启时自动安装。",
      buttons: ["稍后", "立即重启"],
      defaultId: 1,
      cancelId: 0,
    }).then(({ response }) => {
      if (response === 1) setImmediate(() => autoUpdater.quitAndInstall());
    });
  });
  autoUpdater.on("error", (error) => debugLog("updater", "error", { error }));
  setTimeout(() => {
    void autoUpdater.checkForUpdates().catch((error) => debugLog("updater", "check-error", { error }));
  }, 10_000);
}

function registerIpcHandlers(): void {
  ipcMain.handle(CHANNELS.getRuntimeInfo, () => core.getRuntimeInfo());
  ipcMain.handle(CHANNELS.getTools, () => core.getTools());
  ipcMain.handle(CHANNELS.listConversations, (_event, options: unknown) =>
    core.listConversations(validateListOptions(options)),
  );
  ipcMain.handle(CHANNELS.getConversation, (_event, id: unknown) => {
    validateString(id, "id");
    return core.getConversation(id);
  });
  ipcMain.handle(CHANNELS.inspectMigration, (_event, request: unknown) =>
    core.inspectMigration(validateMigrationRequest(request)),
  );
  ipcMain.handle(CHANNELS.startMigration, async (event, envelope: unknown) => {
    if (!isRecord(envelope)) throw new Error("迁移请求无效");
    validateString(envelope.requestId, "requestId");
    const requestId = envelope.requestId;
    const request: MigrationRequest = validateMigrationRequest(envelope.request);

    return core.startMigration(request, (progress: MigrationProgress) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(CHANNELS.migrationProgress, { requestId, progress });
      }
    });
  });
  ipcMain.handle(CHANNELS.getMigrationHistory, () => core.getMigrationHistory());
  ipcMain.handle(CHANNELS.getSettings, async () => {
    const settings = await core.getSettings();
    applyNativeTheme(settings.theme);
    return settings;
  });
  ipcMain.handle(CHANNELS.saveSettings, async (_event, settings: unknown) => {
    const saved = await core.saveSettings(validateSettings(settings));
    applyNativeTheme(saved.theme);
    return saved;
  });
  ipcMain.handle(CHANNELS.closeTarget, (_event, toolId: unknown) => {
    validateString(toolId, "toolId");
    return core.closeTarget(toolId);
  });
  ipcMain.handle(CHANNELS.openTarget, (_event, toolId: unknown) => {
    validateString(toolId, "toolId");
    return core.openTarget(toolId);
  });
  ipcMain.handle(CHANNELS.rollbackMigration, (_event, recordId: unknown) => {
    validateString(recordId, "recordId");
    return core.rollbackMigration(recordId);
  });
  ipcMain.handle(CHANNELS.listPlugins, () => core.listPlugins());
  ipcMain.handle(CHANNELS.installPlugin, async (event, payload: unknown) => {
    if (isRecord(payload) && (payload.source === "github" || payload.source === "gitcode")) {
      validateString(payload.url, "url");
      return core.installPlugin(payload.url, payload.source);
    }
    const parent = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: "选择 HPort 插件文件夹",
      buttonLabel: "安装插件",
      properties: ["openDirectory"] as Array<"openDirectory">,
    };
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    return core.installPlugin(result.filePaths[0]);
  });
  ipcMain.handle(CHANNELS.installStorePlugin, (_event, pluginId: unknown) => {
    validateString(pluginId, "pluginId");
    return core.installStorePlugin(pluginId);
  });
  ipcMain.handle(CHANNELS.setPluginEnabled, (_event, payload: unknown) => {
    if (!isRecord(payload)) throw new Error("插件启停参数无效");
    validateString(payload.pluginId, "pluginId");
    validateBoolean(payload.enabled, "enabled");
    return core.setPluginEnabled(payload.pluginId, payload.enabled);
  });
  ipcMain.handle(CHANNELS.openPluginDirectory, async () => {
    const error = await shell.openPath(core.getPluginDirectory());
    if (error) throw new Error(error);
  });
  ipcMain.handle(CHANNELS.exportTransferPackage, (_event, payload: unknown) => {
    if (!isRecord(payload)) throw new Error("导出迁移包参数无效");
    validateString(payload.sourceId, "sourceId");
    if (!Array.isArray(payload.conversationIds) || payload.conversationIds.length === 0 || payload.conversationIds.some((id) => typeof id !== "string")) {
      throw new Error("conversationIds 必须是非空字符串数组");
    }
    return core.exportTransferPackage({
      sourceId: payload.sourceId,
      conversationIds: payload.conversationIds as string[],
      includeAssets: payload.includeAssets !== false,
    });
  });
  ipcMain.handle(CHANNELS.inspectTransferPackage, () => core.inspectTransferPackage());
  ipcMain.handle(CHANNELS.renameConversation, (_event, conversationId: unknown, title: unknown) => {
    validateString(conversationId, "conversationId");
    validateString(title, "title");
    return core.renameConversation(conversationId, title);
  });
  ipcMain.handle(CHANNELS.setConversationLifecycle, (_event, conversationId: unknown, lifecycle: unknown) => {
    validateString(conversationId, "conversationId");
    validateOneOf(lifecycle, "lifecycle", ["active", "archived", "deleted"] as const);
    return core.setConversationLifecycle(conversationId, lifecycle);
  });
  ipcMain.handle(CHANNELS.importTransferPackage, (_event, payload: unknown) => {
    if (!isRecord(payload)) throw new Error("导入迁移包参数无效");
    validateString(payload.packagePath, "packagePath");
    validateString(payload.targetId, "targetId");
    if (payload.targetPath !== undefined) validateString(payload.targetPath, "targetPath");
    return core.importTransferPackage({
      packagePath: payload.packagePath,
      targetId: payload.targetId,
      targetPath: payload.targetPath as string | undefined,
    });
  });
}

function getRendererUrl(): string | undefined {
  const override = process.env.HARNESSBRIDGE_RENDERER_URL?.trim();
  if (override) return override;
  if (process.env.HARNESSBRIDGE_RENDERER_MODE === "file") return undefined;
  return app.isPackaged ? undefined : "http://localhost:5173";
}

function rendererCandidates(): string[] {
  return [
    path.resolve(process.cwd(), "dist/renderer/index.html"),
    path.resolve(process.cwd(), "../renderer/dist/index.html"),
    path.resolve(process.cwd(), "dist/fallback/index.html"),
    path.resolve(app.getAppPath(), "../renderer/dist/index.html"),
    path.join(app.getAppPath(), "dist/renderer/index.html"),
    path.join(app.getAppPath(), "dist/fallback/index.html"),
  ];
}

async function loadBestRenderer(window: BrowserWindow): Promise<void> {
  for (const candidate of rendererCandidates()) {
    logTrace(`renderer candidate ${candidate} exists=${existsSync(candidate)}`);
    if (!existsSync(candidate)) continue;
    try {
      await window.loadFile(candidate);
      logTrace(`renderer loaded ${candidate}`);
      return;
    } catch (error) {
      console.error(`Failed to load renderer at ${candidate}`, error);
      logStartupError(error);
    }
  }
  console.error("HPort renderer build was not found");
}

function configureSessionSecurity(): void {
  const rendererUrl = getRendererUrl();
  const devOrigin = rendererUrl ? new URL(rendererUrl).origin : undefined;
  const devWsOrigin = devOrigin?.replace(/^http/, "ws");
  const contentSecurityPolicy = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${devOrigin ? ` ${devOrigin} ${devWsOrigin}` : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "frame-src 'none'",
    "form-action 'none'",
  ].join("; ");

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [contentSecurityPolicy],
      },
    });
  });
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);
}

function configureNavigationSecurity(): void {
  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    contents.on("will-navigate", (event, url) => {
      if (url === contents.getURL()) return;
      if (url.startsWith("file:")) {
        try {
          const localPath = path.resolve(fileURLToPath(url));
          if (rendererCandidates().includes(localPath) || localPath === getRendererCrashPagePath()) return;
        } catch {
          // Fall through to the navigation deny rule.
        }
      }
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
  });
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    title: "HPort",
    icon: path.join(__dirname, "../../dist/assets/icon.png"),
    backgroundColor: getWindowBackgroundColor(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });

  const windowId = window.id;
  crashLog("window-created", { windowId });
  const readyTimeout = setTimeout(() => {
    if (!window.isDestroyed() && !window.isVisible()) {
      crashLog("renderer-ready-timeout", { windowId });
      window.show();
    }
  }, 15_000);
  window.once("closed", () => {
    clearTimeout(readyTimeout);
    crashLog("window-closed", { windowId });
  });
  window.once("ready-to-show", () => {
    clearTimeout(readyTimeout);
    window.show();
  });
  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    debugLog("renderer", "preload-error", { preloadPath, error });
    logStartupError(error);
    dialog.showErrorBox("HPort 启动错误", `预加载脚本失败：${preloadPath}\n${error.message}`);
  });
  window.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    debugLog("renderer-console", message, { level, line, sourceId });
  });
  window.webContents.on("unresponsive", () => debugLog("renderer", "unresponsive", { windowId }));
  window.webContents.on("responsive", () => debugLog("renderer", "responsive", { windowId }));
  window.webContents.on("did-finish-load", () => {
    debugLog("renderer", "did-finish-load", { url: window.webContents.getURL() });
    logTrace(`did-finish-load ${window.webContents.getURL()}`);
  });
  window.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    debugLog("renderer", "did-fail-load", { errorCode, errorDescription, validatedURL });
    logTrace(`did-fail-load ${errorCode} ${errorDescription} ${validatedURL}`);
  });

  const rendererUrl = getRendererUrl();
  logTrace(`createWindow cwd=${process.cwd()} appPath=${app.getAppPath()} rendererUrl=${rendererUrl ?? "file"}`);
  if (rendererUrl) {
    void window.loadURL(rendererUrl).catch((error) => {
      console.error(`Failed to load renderer URL ${rendererUrl}`, error);
      void loadBestRenderer(window);
    });
  } else {
    void loadBestRenderer(window);
  }
  return window;
}

initializeCrashGuard();
logTrace("main module loaded");
app.setAppUserModelId("com.harnessbridge.desktop");

if (!app.requestSingleInstanceLock()) {
  crashLog("second-instance", { action: "quit" });
  app.quit();
} else {
  app.on("second-instance", (_event, argv, workingDirectory) => {
    crashLog("second-instance", { action: "focus-existing", argv, workingDirectory });
    const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });

  configureNavigationSecurity();
  logTrace("navigation security configured");

  void app.whenReady().then(async () => {
    logTrace("app ready");
    crashLog("app-ready");
    try {
      try {
        const { CoreClient } = require("./CoreClient.bundle.cjs") as {
          CoreClient: new (userDataPath: string) => CoreClientInstance;
        };
        const dataRoot = process.env.HARNESSBRIDGE_DATA_DIR?.trim() || app.getPath("userData");
        logTrace(`creating CoreClient dataRoot=${dataRoot}`);
        const coreClient = new CoreClient(path.join(dataRoot, "harnessbridge"));
        logTrace("CoreClient created");
        core = coreClient;
        try {
          await coreClient.initializePlugins();
          logTrace("plugins initialized");
        } catch (error) {
          logStartupError(error);
        }
      } catch (error) {
        logStartupError(error);
        const dataRoot = process.env.HARNESSBRIDGE_DATA_DIR?.trim() || app.getPath("userData");
        core = new MockCoreClient(path.join(dataRoot, "harnessbridge", "mock-core.json"));
      }
      const initialSettings = await core.getSettings();
      applyNativeTheme(initialSettings.theme);
      registerIpcHandlers();
      configureSessionSecurity();
      createWindow();
      setupAutoUpdater();

      let quitting = false;
      app.on("before-quit", (event) => {
        if (quitting || !("dispose" in core)) return;
        event.preventDefault();
        quitting = true;
        void core.dispose().finally(() => app.quit());
      });

      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
      });
    } catch (error) {
      logStartupError(error);
      app.quit();
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
