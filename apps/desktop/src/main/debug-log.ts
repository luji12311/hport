import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";

let debugLogPath: string | undefined;
let electronLogPath: string | undefined;
const MAX_DEBUG_BYTES = 8 * 1024 * 1024;

function normalize(value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.parse(JSON.stringify(value, (_key, nested: unknown) => {
        if (nested instanceof Error) return { name: nested.name, message: nested.message, stack: nested.stack };
        if (typeof nested === "bigint") return nested.toString();
        return nested;
      }));
    } catch {
      return String(value);
    }
  }
  return value;
}

function rotate(filePath: string): void {
  try {
    if (!existsSync(filePath) || statSync(filePath).size < MAX_DEBUG_BYTES) return;
    renameSync(filePath, `${filePath}.1`);
  } catch {
    // Logging must never break the application.
  }
}

export function initializeDebugLog(dataRoot: string): void {
  const directory = path.join(dataRoot, "harnessbridge", "logs");
  mkdirSync(directory, { recursive: true });
  debugLogPath = path.join(directory, "debug.log");
  electronLogPath = path.join(directory, "electron-debug.log");
  process.env.HARNESSBRIDGE_DEBUG_LOG = debugLogPath;
  process.env.HARNESSBRIDGE_ELECTRON_LOG = electronLogPath;
  try {
    appendFileSync(electronLogPath, `[${new Date().toISOString()}] electron-debug.log initialized\n`, "utf8");
  } catch {
    // Native log file creation is best-effort.
  }
  debugLog("debug", "logger-initialized", { dataRoot, electronLogPath });
}

export function getDebugLogPath(): string | undefined {
  return debugLogPath ?? process.env.HARNESSBRIDGE_DEBUG_LOG;
}

export function getElectronLogPath(): string | undefined {
  return electronLogPath ?? process.env.HARNESSBRIDGE_ELECTRON_LOG;
}

export function debugLog(scope: string, message: string, data?: unknown): void {
  const activePath = getDebugLogPath();
  if (!activePath) return;
  try {
    rotate(activePath);
    appendFileSync(activePath, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      scope,
      message,
      data: data === undefined ? undefined : normalize(data),
    })}\n`, "utf8");
  } catch {
    // Logging must never break the application.
  }
}
