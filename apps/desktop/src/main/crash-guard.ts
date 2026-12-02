import { app, BrowserWindow, dialog } from "electron";
import type { RenderProcessGoneDetails, WebContents } from "electron";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";

let crashLogPath: string | undefined;
let rendererCrashPagePath: string | undefined;
let guardInitialized = false;
const recoveringWebContents = new WeakSet<WebContents>();
const rendererReloadAttempts = new WeakMap<WebContents, number>();

function ensureLogPaths(): void {
  if (crashLogPath && rendererCrashPagePath) return;
  const dataRoot = process.env.HARNESSBRIDGE_DATA_DIR?.trim() || app.getPath("userData");
  const logDirectory = path.join(dataRoot, "harnessbridge", "logs");
  mkdirSync(logDirectory, { recursive: true });
  crashLogPath = path.join(logDirectory, "crash.log");
  rendererCrashPagePath = path.join(logDirectory, "renderer-crash.html");
}

function normalizeLogValue(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.parse(
        JSON.stringify(value, (_key, nested: unknown) => {
          if (nested instanceof Error) {
            return { name: nested.name, message: nested.message, stack: nested.stack };
          }
          if (typeof nested === "bigint") return nested.toString();
          return nested;
        }),
      );
    } catch {
      return inspect(value, { depth: 6, breakLength: 160 });
    }
  }
  return value;
}

export function getCrashLogPath(): string {
  ensureLogPaths();
  return crashLogPath!;
}

export function getRendererCrashPagePath(): string {
  ensureLogPaths();
  return rendererCrashPagePath!;
}

export function crashLog(event: string, details?: unknown): void {
  try {
    ensureLogPaths();
    const entry = {
      timestamp: new Date().toISOString(),
      event,
      ...(details === undefined ? {} : { details: normalizeLogValue(details) }),
    };
    appendFileSync(crashLogPath!, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Crash logging is best-effort and must never create a second failure.
  }
}

function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function buildRendererCrashPage(details: RenderProcessGoneDetails): string {
  const reason = escapeHtml(details.reason);
  const exitCode = escapeHtml(details.exitCode);
  const logPath = escapeHtml(getCrashLogPath());
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>HPort 界面暂时崩溃</title>
    <style>
      :root { color-scheme: dark; font-family: "HPort Sans", "Noto Sans SC", system-ui, sans-serif; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0c10; color: #f4f4f6; }
      main { width: min(680px, calc(100vw - 48px)); padding: 36px; border: 1px solid #2a2d36; border-radius: 16px; background: #12141a; box-shadow: 0 24px 80px #0008; }
      h1 { margin: 0 0 16px; font-size: 26px; }
      p { margin: 12px 0; line-height: 1.7; color: #c7c9d1; }
      code { color: #7dd3fc; overflow-wrap: anywhere; }
      pre { margin: 20px 0 0; padding: 16px; border-radius: 10px; background: #090a0e; color: #aeb3c2; white-space: pre-wrap; }
    </style>
  </head>
  <body>
    <main>
      <h1>HPort 界面暂时崩溃</h1>
      <p>主进程仍在运行，当前窗口已切换到只读错误页。你的会话与设置数据仍保留在磁盘上。</p>
      <p>请关闭并重新打开 HPort。如果问题重复出现，请把日志文件提交给维护者：</p>
      <p><code>${logPath}</code></p>
      <pre>renderer reason: ${reason}\nrenderer exit code: ${exitCode}</pre>
    </main>
  </body>
</html>`;
}

function showRendererCrashPage(webContents: WebContents, details: RenderProcessGoneDetails): void {
  if (webContents.isDestroyed()) return;
  const window = BrowserWindow.fromWebContents(webContents);
  if (!window || window.isDestroyed()) return;

  try {
    const pagePath = getRendererCrashPagePath();
    writeFileSync(pagePath, buildRendererCrashPage(details), "utf8");
    const recoveryWindow = new BrowserWindow({
      width: 820,
      height: 620,
      show: false,
      title: "HPort 界面暂时崩溃",
      backgroundColor: "#0b0c10",
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    });
    recoveryWindow.once("ready-to-show", () => recoveryWindow.show());
    crashLog("renderer-recovery", {
      action: "open-recovery-window",
      webContentsId: webContents.id,
      pagePath,
    });
    void recoveryWindow.loadFile(pagePath).catch((error: unknown) => {
      crashLog("renderer-recovery-failed", { webContentsId: webContents.id, error });
      recoveryWindow.show();
      dialog.showErrorBox(
        "HPort 界面崩溃",
        `渲染进程已退出，错误页加载失败。\n原因：${details.reason}\n退出码：${details.exitCode}\n日志：${getCrashLogPath()}`,
      );
    });
    window.close();
  } catch (error) {
    crashLog("renderer-recovery-failed", { webContentsId: webContents.id, error });
    window.show();
  }
}

export function initializeCrashGuard(): void {
  if (guardInitialized) return;
  guardInitialized = true;

  ensureLogPaths();
  crashLog("startup", {
    pid: process.pid,
    ppid: process.ppid,
    platform: process.platform,
    arch: process.arch,
    versions: process.versions,
    appVersion: app.getVersion(),
    appPath: app.getAppPath(),
    userDataPath: app.getPath("userData"),
    dataRoot: process.env.HARNESSBRIDGE_DATA_DIR?.trim() || app.getPath("userData"),
  });

  process.once("exit", (code) => crashLog("exit", { code }));
  process.on("uncaughtException", (error) => crashLog("uncaughtException", error));
  process.on("unhandledRejection", (reason) => crashLog("unhandledRejection", reason));

  app.on("will-quit", () => crashLog("app-will-quit"));
  app.on("quit", () => crashLog("app-quit"));
  app.on("child-process-gone", (_event, details) => {
    crashLog("child-process-gone", details);
  });
  app.on("render-process-gone", (_event, webContents, details) => {
    let url: string | undefined;
    try {
      url = webContents.getURL();
    } catch {
      // The web contents may already be gone while the process is shutting down.
    }
    crashLog("render-process-gone", {
      webContentsId: webContents.id,
      url,
      ...details,
    });
    const reloadAttempts = rendererReloadAttempts.get(webContents) ?? 0;
    if (reloadAttempts < 2 && !recoveringWebContents.has(webContents)) {
      rendererReloadAttempts.set(webContents, reloadAttempts + 1);
      crashLog("renderer-auto-reload", { webContentsId: webContents.id, attempt: reloadAttempts + 1, url });
      setTimeout(() => {
        if (!webContents.isDestroyed()) webContents.reload();
      }, 400);
      return;
    }
    if (recoveringWebContents.has(webContents)) {
      crashLog("renderer-recovery-skipped", { webContentsId: webContents.id, reason: details.reason });
      return;
    }
    recoveringWebContents.add(webContents);
    showRendererCrashPage(webContents, details);
  });
}
