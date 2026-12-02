import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface AntigravityRuntimeStatus {
  installed: boolean;
  running: boolean;
  healthy: boolean;
  appExecutable?: string;
  languageServerExecutable?: string;
  dataRoot: string;
  hubAddress?: string;
  reason?: string;
}

function environmentPath(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? path.resolve(value) : undefined;
}

function localAppData(): string {
  return process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
}

export function antigravityAppExecutableCandidates(): string[] {
  const programFiles = process.env.PROGRAMFILES?.trim();
  const programFilesX86 = process.env["PROGRAMFILES(X86)"]?.trim();
  return [
    environmentPath("ANTIGRAVITY_EXE"),
    environmentPath("ANTIGRAVITY_APP_EXE"),
    path.join(localAppData(), "Programs", "Antigravity", "Antigravity.exe"),
    ...(programFiles ? [path.join(programFiles, "Antigravity", "Antigravity.exe")] : []),
    ...(programFilesX86 ? [path.join(programFilesX86, "Antigravity", "Antigravity.exe")] : []),
    "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
    "/usr/lib/antigravity/antigravity",
    "/opt/antigravity/antigravity",
  ].filter((value): value is string => Boolean(value));
}

export function antigravityLanguageServerCandidates(): string[] {
  return [
    environmentPath("ANTIGRAVITY_AGENTAPI_EXE"),
    environmentPath("ANTIGRAVITY_LANGUAGE_SERVER_EXE"),
    environmentPath("ANTIGRAVITY_LS_EXE"),
    path.join(localAppData(), "Programs", "Antigravity", "resources", "bin", "language_server.exe"),
    "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
    "/usr/lib/antigravity/resources/bin/language_server",
  ].filter((value): value is string => Boolean(value));
}

export function resolveAntigravityAppExecutable(): string | undefined {
  return antigravityAppExecutableCandidates().find((candidate) => existsSync(candidate));
}

export function resolveAntigravityLanguageServerExecutable(): string | undefined {
  return antigravityLanguageServerCandidates().find((candidate) => existsSync(candidate));
}

export function antigravityDataRoot(discoveredRoot?: string): string {
  return environmentPath("ANTIGRAVITY_HOME")
    ?? (discoveredRoot ? path.resolve(discoveredRoot) : path.join(os.homedir(), ".gemini", "antigravity"));
}

async function isProcessRunning(processNames: string[]): Promise<boolean> {
  const normalizedNames = processNames.map((name) => name.toLowerCase());
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], {
        windowsHide: true,
      });
      const output = String(stdout).toLowerCase();
      return normalizedNames.some((name) => output.includes(`"${name}"`));
    }
    const { stdout } = await execFileAsync("ps", ["-A", "-o", "comm="]);
    return String(stdout)
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .some((line) => normalizedNames.some((name) => {
        const comparableName = name.replace(/\.exe$/, "");
        return line === comparableName || line.endsWith(`/${comparableName}`);
      }));
  } catch {
    return false;
  }
}

function normalizeHubAddress(value: string): string {
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function isPortReachable(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(address);
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    let socket: net.Socket | undefined;
    const finish = (reachable: boolean): void => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      resolve(reachable);
    };
    socket = net.createConnection({
      host: parsed.hostname,
      port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
    });
    socket.setTimeout(900);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

interface HubRuntime {
  address: string;
  csrfToken: string;
  pid?: number;
}

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readHubRuntimes(dataRoot: string): Promise<HubRuntime[]> {
  const envAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const envCsrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (envAddress && envCsrfToken) {
    return [{ address: normalizeHubAddress(envAddress), csrfToken: envCsrfToken }];
  }

  const daemonDirectory = path.join(dataRoot, "daemon");
  const hubFiles = (await fs.readdir(daemonDirectory).catch(() => []))
    .filter((name) => /^hub_.*\.json$/i.test(name))
    .map((name) => path.join(daemonDirectory, name));
  const hubs = await Promise.all(hubFiles.map(async (filePath) => ({
    filePath,
    modifiedAt: (await fs.stat(filePath).catch(() => undefined))?.mtimeMs ?? 0,
  })));
  hubs.sort((left, right) => right.modifiedAt - left.modifiedAt);

  const runtimes: HubRuntime[] = [];
  for (const hub of hubs) {
    const info = await fs.readFile(hub.filePath, "utf8")
      .then((text) => JSON.parse(text) as Record<string, unknown>)
      .catch(() => undefined);
    if (!info || !info.httpPort || !info.csrfToken) continue;
    const pid = Number(info.pid);
    if (info.pid && (!Number.isFinite(pid) || !isPidRunning(pid))) continue;
    runtimes.push({
      address: `http://127.0.0.1:${Number(info.httpPort)}`,
      csrfToken: String(info.csrfToken),
      ...(info.pid ? { pid } : {}),
    });
  }
  return runtimes;
}

export async function inspectAntigravityRuntime(
  discoveredRoot?: string,
  detection?: { healthy?: boolean; limitations?: string[] },
): Promise<AntigravityRuntimeStatus> {
  const dataRoot = antigravityDataRoot(discoveredRoot);
  const appExecutable = resolveAntigravityAppExecutable();
  const languageServerExecutable = resolveAntigravityLanguageServerExecutable();
  const installed = Boolean(appExecutable || languageServerExecutable || existsSync(dataRoot));
  const [processRunning, hubs] = await Promise.all([
    isProcessRunning(["Antigravity.exe", "language_server.exe"]),
    readHubRuntimes(dataRoot),
  ]);
  const hubCandidate = hubs[0];
  const hub = hubCandidate && await isPortReachable(hubCandidate.address)
    ? hubCandidate
    : undefined;
  const running = processRunning || Boolean(hub);
  const probeHealthy = Boolean(languageServerExecutable && hub);
  const healthy = probeHealthy && detection?.healthy !== false;

  let reason: string | undefined;
  if (!languageServerExecutable) {
    reason = "未找到 Antigravity language_server.exe，请重新安装 Antigravity 或检查 ANTIGRAVITY_LANGUAGE_SERVER_EXE。";
  } else if (!hubCandidate) {
    reason = "Antigravity LS/hub 尚未就绪，请打开 Antigravity 并等待加载完成，或设置 ANTIGRAVITY_LS_ADDRESS 与 ANTIGRAVITY_CSRF_TOKEN。";
  } else if (!hub) {
    reason = `Antigravity hub 无法连接（${hubCandidate.address}），请重启 Antigravity 后重试。`;
  }
  if (!healthy && !reason) {
    reason = detection?.limitations?.join("；")
      || "Antigravity 运行时尚未就绪，请打开 Antigravity 并等待 language server 加载完成。";
  }

  return {
    installed,
    running,
    healthy,
    appExecutable,
    languageServerExecutable,
    dataRoot,
    hubAddress: hub?.address,
    reason,
  };
}
