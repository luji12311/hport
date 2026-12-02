import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { promisify } from "node:util";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import {
  getEnv,
  getHome,
  pathExists,
  pathRefToNative,
  throwIfAborted,
  type Json,
} from "./common.js";

const execFileAsync = promisify(execFile);
const DEFAULT_HUB_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PROCESS_PROBE_TIMEOUT_MS = 5_000;
const HUB_PROBE_TIMEOUT_MS = 1_500;
const MAX_AGENTAPI_DETAIL_CHARS = 8_192;

export interface RunningProcess {
  pid: number;
  name: string;
  executablePath?: string;
}

export interface AntigravityRuntimeProbe {
  processes?: RunningProcess[] | (() => Promise<RunningProcess[]>);
  probeHub?: (address: string, signal?: AbortSignal) => Promise<boolean>;
  now?: () => number;
}

export interface AntigravityHub {
  filePath?: string;
  source: "file" | "env";
  address: string;
  csrfToken: string;
  pid?: number;
  mtimeMs?: number;
  ageMs?: number;
  pidAlive?: boolean;
  fresh: boolean;
  reachable: boolean;
  freshnessReason: string;
}

export interface AntigravityRuntime {
  installed: boolean;
  storageRootExists: boolean;
  appExecutable?: string;
  languageServerExecutable?: string;
  executableCandidates: string[];
  languageServerExecutableCandidates: string[];
  processes: RunningProcess[];
  antigravityProcesses: RunningProcess[];
  languageServerProcesses: RunningProcess[];
  processProbeAvailable: boolean;
  processProbeError?: string;
  hub?: AntigravityHub;
  hubs: AntigravityHub[];
  running: boolean;
  healthy: boolean;
  limitations: string[];
}

export interface AgentApiRuntime {
  executable: string;
  baseArgs: string[];
  env: NodeJS.ProcessEnv;
  address: string;
  csrfToken: string;
}

export class AgentApiError extends PluginError {
  constructor(
    domainCode: (typeof DomainCode)[keyof typeof DomainCode],
    message: string,
    public readonly ambiguous: boolean,
    details: Record<string, unknown> = {},
  ) {
    super(domainCode, message, {
      retryable: domainCode === DomainCode.TIMEOUT || domainCode === DomainCode.PLUGIN_CRASHED,
      details: { ...details, ambiguous },
    });
    this.name = "AgentApiError";
  }
}

export const ANTIGRAVITY_L3_LIMITATION =
  "Native write uses an Antigravity conversation container with Markdown history in 12K-character chunks; assistant/tool-native message semantics are degraded at migration level L3.";

function runtimeProbe(ctx: any): AntigravityRuntimeProbe {
  return (ctx?.runtimeProbe ?? {}) as AntigravityRuntimeProbe;
}

function uniquePaths(values: Array<string | undefined>, ctx: any): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) continue;
    const native = pathRefToNative(value.trim(), ctx);
    const key = process.platform === "win32" ? native.toLowerCase() : native;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(native);
  }
  return out;
}

export function antigravityExecutableCandidates(ctx: any): string[] {
  const env = getEnv(ctx);
  const home = getHome(ctx);
  const localAppData = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const programFiles = env.PROGRAMFILES ?? path.join(env.SYSTEMDRIVE ?? "C:", "Program Files");
  const programFilesX86 = env["PROGRAMFILES(X86)"] ?? path.join(env.SYSTEMDRIVE ?? "C:", "Program Files (x86)");
  const installDirs = [
    env.ANTIGRAVITY_INSTALL_DIR,
    path.join(localAppData, "Programs", "Antigravity"),
    path.join(localAppData, "Antigravity"),
    path.join(programFiles, "Antigravity"),
    path.join(programFilesX86, "Antigravity"),
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  const windowsNames = installDirs.map((dir) => path.join(dir, "Antigravity.exe"));
  return uniquePaths([
    env.ANTIGRAVITY_EXE,
    env.ANTIGRAVITY_APP_EXE,
    env.ANTIGRAVITY_EXE_PATH,
    ...windowsNames,
    "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
    "/usr/bin/antigravity",
    "/usr/local/bin/antigravity",
    "/opt/Antigravity/antigravity",
    "/opt/antigravity/antigravity",
  ], ctx);
}

export function languageServerExecutableCandidates(ctx: any, appCandidates = antigravityExecutableCandidates(ctx)): string[] {
  const env = getEnv(ctx);
  const home = getHome(ctx);
  const localAppData = env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  const programFiles = env.PROGRAMFILES ?? path.join(env.SYSTEMDRIVE ?? "C:", "Program Files");
  const programFilesX86 = env["PROGRAMFILES(X86)"] ?? path.join(env.SYSTEMDRIVE ?? "C:", "Program Files (x86)");
  const installDirs = [
    env.ANTIGRAVITY_INSTALL_DIR,
    path.join(localAppData, "Programs", "Antigravity"),
    path.join(localAppData, "Antigravity"),
    path.join(programFiles, "Antigravity"),
    path.join(programFilesX86, "Antigravity"),
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  const derived = appCandidates
    .filter((candidate) => /\.exe$/i.test(candidate))
    .map((candidate) => path.join(path.dirname(candidate), "resources", "bin", "language_server.exe"));
  return uniquePaths([
    env.ANTIGRAVITY_AGENTAPI_EXE,
    env.ANTIGRAVITY_LANGUAGE_SERVER_EXE,
    ...installDirs.map((dir) => path.join(dir, "resources", "bin", "language_server.exe")),
    ...derived,
    "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
    "/usr/lib/antigravity/resources/bin/language_server",
    "/usr/local/lib/antigravity/resources/bin/language_server",
    "/opt/antigravity/resources/bin/language_server",
    "/opt/Antigravity/resources/bin/language_server",
  ], ctx);
}

async function findExecutable(candidates: string[], signal?: AbortSignal): Promise<string | undefined> {
  for (const candidate of candidates) {
    throwIfAborted(signal);
    const stat = await fs.stat(candidate).catch(() => undefined);
    if (stat?.isFile()) return candidate;
  }
  return undefined;
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === "," && !quoted) {
      fields.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields.map((field) => field.trim());
}

export function parseWindowsProcessList(output: string): RunningProcess[] {
  const processes: RunningProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = parseCsvLine(line);
    const name = fields[0];
    const pid = Number(fields[1]);
    if (!name || !Number.isInteger(pid) || pid <= 0) continue;
    processes.push({ pid, name });
  }
  return processes;
}

export function parsePosixProcessList(output: string): RunningProcess[] {
  const processes: RunningProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const executable = match[2];
    if (!Number.isInteger(pid) || pid <= 0 || !executable) continue;
    processes.push({ pid, name: path.posix.basename(executable), executablePath: executable });
  }
  return processes;
}

function isAntigravityProcess(process: RunningProcess): boolean {
  const name = path.win32.basename(process.name).toLowerCase();
  return name === "antigravity" || name === "antigravity.exe";
}

function isLanguageServerProcess(process: RunningProcess): boolean {
  const name = path.win32.basename(process.name).toLowerCase();
  return name === "language_server" || name === "language_server.exe" || /^language_server[_-]/.test(name);
}

async function defaultListProcesses(signal?: AbortSignal): Promise<RunningProcess[]> {
  throwIfAborted(signal);
  const windows = process.platform === "win32";
  const command = windows ? "tasklist" : "ps";
  const args = windows ? ["/FO", "CSV", "/NH"] : ["-axo", "pid=,comm="];
  const { stdout } = await execFileAsync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    timeout: PROCESS_PROBE_TIMEOUT_MS,
    signal,
  });
  throwIfAborted(signal);
  return windows ? parseWindowsProcessList(String(stdout)) : parsePosixProcessList(String(stdout));
}

async function detectProcesses(ctx: any, signal?: AbortSignal): Promise<{ processes: RunningProcess[]; available: boolean; error?: string }> {
  const probe = runtimeProbe(ctx).processes;
  try {
    if (Array.isArray(probe)) return { processes: probe, available: true };
    if (typeof probe === "function") return { processes: await probe(), available: true };
    return { processes: await defaultListProcesses(signal), available: true };
  } catch (error) {
    if (signal?.aborted) throwIfAborted(signal);
    return { processes: [], available: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value === "string" && !value.trim()) return undefined;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

function hubMaxAgeMs(ctx: any): number {
  const configured = positiveInteger(getEnv(ctx).ANTIGRAVITY_HUB_MAX_AGE_MS);
  return configured ?? DEFAULT_HUB_MAX_AGE_MS;
}

function normalizeAddress(value: string): string {
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function assessHubFreshness(hub: AntigravityHub, processes: RunningProcess[], processProbeAvailable: boolean, maxAgeMs: number, now: number): void {
  if (hub.pid) {
    hub.pidAlive = processes.some((item) => item.pid === hub.pid && isLanguageServerProcess(item));
    if (!hub.pidAlive && !processProbeAvailable) hub.pidAlive = processIsAlive(hub.pid);
    if (hub.pidAlive) {
      hub.fresh = true;
      hub.freshnessReason = "hub pid matches a running language_server process";
      return;
    }
    hub.fresh = false;
    hub.freshnessReason = "hub pid does not match a running language_server process";
    return;
  }
  const reference = hub.mtimeMs ?? now;
  hub.ageMs = Math.max(0, now - reference);
  hub.fresh = hub.ageMs <= maxAgeMs;
  hub.freshnessReason = hub.fresh
    ? `hub metadata age ${hub.ageMs}ms is within ${maxAgeMs}ms`
    : `hub metadata age ${hub.ageMs}ms exceeds ${maxAgeMs}ms`;
}

async function readFileHubs(base: string, processes: RunningProcess[], processProbeAvailable: boolean, ctx: any, signal?: AbortSignal): Promise<AntigravityHub[]> {
  const daemonDir = path.join(base, "daemon");
  const names = await fs.readdir(daemonDir).catch(() => []);
  const now = (runtimeProbe(ctx).now ?? Date.now)();
  const maxAgeMs = hubMaxAgeMs(ctx);
  const hubs: AntigravityHub[] = [];
  for (const name of names.filter((item) => /^hub_.*\.json$/i.test(item)).sort()) {
    throwIfAborted(signal);
    const filePath = path.join(daemonDir, name);
    const [stat, info] = await Promise.all([
      fs.stat(filePath).catch(() => undefined),
      fs.readFile(filePath, "utf8").then((text) => JSON.parse(text) as Json).catch(() => undefined),
    ]);
    const port = positiveInteger(info?.httpPort);
    const csrfToken = typeof info?.csrfToken === "string" ? info.csrfToken.trim() : "";
    if (!stat || !info || !port || port > 65_535 || !csrfToken) continue;
    const rawPid = info.pid ?? info.languageServerPid ?? info.lsPid;
    const pid = positiveInteger(rawPid);
    const hub: AntigravityHub = {
      filePath,
      source: "file",
      address: `http://127.0.0.1:${port}`,
      csrfToken,
      pid,
      mtimeMs: stat.mtimeMs,
      fresh: false,
      reachable: false,
      freshnessReason: "not evaluated",
    };
    assessHubFreshness(hub, processes, processProbeAvailable, maxAgeMs, now);
    hubs.push(hub);
  }
  return hubs;
}

async function probeTcpAddress(address: string, signal?: AbortSignal): Promise<boolean> {
  throwIfAborted(signal);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return false;
  const transport = url.protocol === "https:" ? https : http;
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    let request: http.ClientRequest | undefined;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      request?.destroy();
      resolve(value);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      reject(new PluginError(DomainCode.OPERATION_CANCELLED, "Operation cancelled", {
        retryable: true,
        details: { reason: signal?.reason instanceof Error ? signal.reason.message : String(signal?.reason ?? "aborted") },
      }));
    };
    const timer = setTimeout(() => finish(false), HUB_PROBE_TIMEOUT_MS);
    try {
      request = transport.request(url, { method: "HEAD", agent: false }, () => finish(true));
      request.on("socket", (socket) => {
        if (settled) return;
        if (socket.connecting) socket.once("connect", () => finish(true));
        else finish(true);
      });
      request.on("error", () => finish(false));
      request.setTimeout(HUB_PROBE_TIMEOUT_MS, () => finish(false));
      request.end();
    } catch {
      finish(false);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

async function probeHub(address: string, ctx: any, signal?: AbortSignal): Promise<boolean> {
  const override = runtimeProbe(ctx).probeHub;
  if (override) return override(address, signal);
  return probeTcpAddress(address, signal);
}

async function selectHub(hubs: AntigravityHub[], ctx: any, signal?: AbortSignal): Promise<AntigravityHub | undefined> {
  const sorted = [...hubs].sort((a, b) => {
    if (a.fresh !== b.fresh) return a.fresh ? -1 : 1;
    return (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0);
  });
  for (const hub of sorted.slice(0, 8)) {
    throwIfAborted(signal);
    hub.reachable = await probeHub(hub.address, ctx, signal);
    if (hub.fresh && hub.reachable) return hub;
  }
  return sorted.find((hub) => hub.fresh) ?? sorted[0];
}

export async function detectAntigravityRuntime(ctx: any, base: string, signal?: AbortSignal): Promise<AntigravityRuntime> {
  throwIfAborted(signal);
  const executableCandidates = antigravityExecutableCandidates(ctx);
  const languageServerCandidates = languageServerExecutableCandidates(ctx, executableCandidates);
  const [appExecutable, languageServerExecutable, storageRootExists] = await Promise.all([
    findExecutable(executableCandidates, signal),
    findExecutable(languageServerCandidates, signal),
    pathExists(base),
  ]);
  const processResult = await detectProcesses(ctx, signal);
  const antigravityProcesses = processResult.processes.filter(isAntigravityProcess);
  const languageServerProcesses = processResult.processes.filter(isLanguageServerProcess);
  const fileHubs = await readFileHubs(base, processResult.processes, processResult.available, ctx, signal);
  const env = getEnv(ctx);
  const envAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const envToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  let hubs = fileHubs;
  let hub: AntigravityHub | undefined;
  if (envAddress && envToken) {
    hub = {
      source: "env",
      address: normalizeAddress(envAddress),
      csrfToken: envToken,
      fresh: true,
      reachable: false,
      freshnessReason: "explicit ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN configuration",
    };
    hub.reachable = await probeHub(hub.address, ctx, signal);
    hubs = [hub];
  } else {
    hub = await selectHub(fileHubs, ctx, signal);
    if (hub && (envAddress || envToken)) {
      const selected = hub;
      hub = {
        ...selected,
        address: envAddress ? normalizeAddress(envAddress) : selected.address,
        csrfToken: envToken || selected.csrfToken,
        reachable: false,
      };
      hub.reachable = await probeHub(hub.address, ctx, signal);
      hubs = [hub, ...fileHubs.filter((item) => item.filePath !== selected.filePath)];
    }
  }

  const installed = Boolean(appExecutable || languageServerExecutable || storageRootExists);
  const running = languageServerProcesses.length > 0 || Boolean(hub?.pidAlive);
  const healthy = Boolean(languageServerExecutable && running && hub?.fresh && hub?.reachable);
  const limitations: string[] = [ANTIGRAVITY_L3_LIMITATION];
  if (!installed) limitations.push("Antigravity installation and data directory were not found");
  if (installed && !appExecutable) limitations.push("Antigravity.exe was not found in common installation paths");
  if (!languageServerExecutable) limitations.push("Antigravity language_server executable was not found");
  if (!running) limitations.push("Antigravity language_server process is not running");
  if (!hub) limitations.push("Antigravity hub metadata is unavailable");
  else if (!hub.fresh) limitations.push(`Antigravity hub metadata is stale: ${hub.freshnessReason}`);
  else if (!hub.reachable) limitations.push(`Antigravity hub address is unreachable: ${hub.address}`);
  if (!processResult.available) limitations.push(`Process inspection is unavailable: ${processResult.error ?? "unknown error"}`);

  return {
    installed,
    storageRootExists,
    appExecutable,
    languageServerExecutable,
    executableCandidates,
    languageServerExecutableCandidates: languageServerCandidates,
    processes: processResult.processes,
    antigravityProcesses,
    languageServerProcesses,
    processProbeAvailable: processResult.available,
    processProbeError: processResult.error,
    hub,
    hubs,
    running,
    healthy,
    limitations,
  };
}

export async function requireAntigravityRuntime(ctx: any, base: string, signal?: AbortSignal): Promise<AntigravityRuntime> {
  const runtime = await detectAntigravityRuntime(ctx, base, signal);
  if (runtime.healthy) return runtime;
  const reason = !runtime.installed
    ? "ANTIGRAVITY_NOT_INSTALLED"
    : !runtime.languageServerExecutable
      ? "LANGUAGE_SERVER_NOT_INSTALLED"
      : !runtime.running
        ? "LANGUAGE_SERVER_NOT_RUNNING"
        : !runtime.hub?.fresh
          ? "HUB_STALE"
          : "HUB_UNAVAILABLE";
  throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Antigravity language server is not running or its hub address is unavailable", {
    retryable: true,
    details: {
      reason,
      base,
      running: runtime.running,
      healthy: runtime.healthy,
      limitations: runtime.limitations,
      executable: runtime.appExecutable,
      languageServerExecutable: runtime.languageServerExecutable,
      executableCandidates: runtime.executableCandidates,
      languageServerExecutableCandidates: runtime.languageServerExecutableCandidates,
      processes: runtime.processes,
      hub: runtime.hub ? { ...runtime.hub, csrfToken: undefined, hasCsrfToken: Boolean(runtime.hub.csrfToken) } : undefined,
      hint: "Start Antigravity once, then retry. Explicit ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN must point to the running language server.",
    },
  });
}

export async function resolveAgentApiRuntime(ctx: any, base: string, signal?: AbortSignal): Promise<AgentApiRuntime> {
  throwIfAborted(signal);
  const detected = await requireAntigravityRuntime(ctx, base, signal);
  const env = getEnv(ctx);
  const executable = env.ANTIGRAVITY_AGENTAPI_EXE?.trim() || detected.languageServerExecutable!;
  let baseArgs: string[] = [];
  if (env.ANTIGRAVITY_AGENTAPI_BASE_ARGS) {
    try {
      const parsed = JSON.parse(env.ANTIGRAVITY_AGENTAPI_BASE_ARGS);
      if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "string")) throw new Error("expected a JSON string array");
      baseArgs = parsed;
    } catch (error) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "ANTIGRAVITY_AGENTAPI_BASE_ARGS must be a JSON string array", {
        details: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  const hub = detected.hub!;
  return {
    executable,
    baseArgs,
    env: { ...env, ANTIGRAVITY_LS_ADDRESS: hub.address, ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken },
    address: hub.address,
    csrfToken: hub.csrfToken,
  };
}

export function normalizeAgentApiStderr(value: unknown): string {
  let text = Buffer.isBuffer(value) ? value.toString("utf8") : String(value ?? "");
  text = text
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\t ]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length <= MAX_AGENTAPI_DETAIL_CHARS) return text;
  return `…[truncated ${text.length - MAX_AGENTAPI_DETAIL_CHARS} chars]…\n${text.slice(-MAX_AGENTAPI_DETAIL_CHARS)}`;
}

function languageServerUnavailable(stderr: string): boolean {
  return /language\s*server.*(?:not running|unavailable|stopped)|hub address (?:is )?unavailable|address already in use|ECONNREFUSED|connect.*refused|could not connect.*(?:language|hub|server)/i.test(stderr);
}

export async function runAgentApi(runtime: AgentApiRuntime, args: string[], signal?: AbortSignal, timeoutMs = 120_000): Promise<Json> {
  throwIfAborted(signal);
  const safeArgs = args.map((value) => value.length > 200 ? `<${value.length} chars>` : value);
  try {
    const { stdout } = await execFileAsync(runtime.executable, [...runtime.baseArgs, "agentapi", ...args], {
      env: runtime.env,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      timeout: timeoutMs,
      signal,
    });
    throwIfAborted(signal);
    const text = String(stdout).trim();
    if (!text) return {};
    try {
      return JSON.parse(text) as Json;
    } catch (error) {
      throw new AgentApiError(DomainCode.PLUGIN_CRASHED, "Antigravity agentapi returned malformed JSON", true, {
        args: safeArgs,
        stdout: normalizeAgentApiStderr(text),
        parseError: error instanceof Error ? error.message : String(error),
      });
    }
  } catch (error) {
    if (error instanceof AgentApiError) throw error;
    if (signal?.aborted) {
      throw new AgentApiError(DomainCode.OPERATION_CANCELLED, "Antigravity agentapi call was cancelled", true, {
        args: safeArgs,
        reason: signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted"),
      });
    }
    const details = error as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string; code?: string | number; killed?: boolean; signal?: string };
    const stderr = normalizeAgentApiStderr(details.stderr);
    const stdout = normalizeAgentApiStderr(details.stdout);
    const errorDetails = {
      args: safeArgs,
      stderr: stderr || undefined,
      stdout: stdout || undefined,
      exitCode: details.code,
      signal: details.signal,
    };
    if (details.killed || details.code === "ETIMEDOUT" || details.signal === "SIGTERM" || details.signal === "SIGKILL") {
      throw new AgentApiError(DomainCode.TIMEOUT, `Antigravity agentapi call timed out after ${timeoutMs}ms`, true, errorDetails);
    }
    if (details.code === "ENOENT" || details.code === "EACCES" || languageServerUnavailable(stderr)) {
      throw new AgentApiError(DomainCode.CAPABILITY_UNAVAILABLE, "Antigravity language server is not running or its hub address is unavailable", false, {
        ...errorDetails,
        reason: details.code ?? "LANGUAGE_SERVER_UNAVAILABLE",
      });
    }
    const summary = stderr.split("\n").filter(Boolean).at(-1) ?? details.message ?? String(error);
    throw new AgentApiError(DomainCode.PLUGIN_CRASHED, `Antigravity agentapi failed: ${summary}`, true, errorDetails);
  }
}
