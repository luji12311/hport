import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import { getEnv, isFile, throwIfAborted } from "./common.js";
import { isNativeWritableRoot, xdgDataHomeForRoot } from "./discovery.js";

export interface CliRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface OpenCodeCliProfile {
  version: string;
  major: number;
  style: "v1" | "v2";
}

const profileCache = new Map<string, OpenCodeCliProfile>();

async function executableCandidates(ctx: any): Promise<string[]> {
  const env = getEnv(ctx);
  const out: string[] = [];
  if (env.OPENCODE_BINARY?.trim()) out.push(path.resolve(env.OPENCODE_BINARY.trim()));
  const pathValue = env.PATH ?? process.env.PATH ?? "";
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory.trim()) continue;
    out.push(path.join(directory.trim(), "opencode.exe"));
    out.push(path.join(directory.trim(), "opencode.cmd"));
    out.push(path.join(directory.trim(), "opencode"));
  }
  out.push(path.join(env.APPDATA ?? "", "npm", "opencode.cmd"));
  out.push(path.join(env.USERPROFILE ?? "", "AppData", "Roaming", "npm", "opencode.cmd"));
  return out.filter(Boolean);
}

export async function resolveOpenCodeExecutable(ctx: any): Promise<string | undefined> {
  const explicit = getEnv(ctx).OPENCODE_BINARY?.trim();
  if (explicit) return path.resolve(explicit);
  for (const candidate of await executableCandidates(ctx)) {
    if (!(await isFile(candidate))) continue;
    if (/\.(?:cmd|bat)$/i.test(candidate)) {
      const directCandidates = [
        path.resolve(path.dirname(candidate), "..", "opencode-ai", "bin", "opencode.exe"),
        path.resolve(path.dirname(candidate), "..", "@opencode", "cli", "bin", "opencode.exe"),
      ];
      for (const direct of directCandidates) if (await isFile(direct)) return direct;
    }
    return candidate;
  }
  return undefined;
}

function quoteCmdArgument(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export function openCodeEnvironment(ctx: any, root: string): NodeJS.ProcessEnv {
  if (!isNativeWritableRoot(root)) {
    throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "OpenCode native commands require a data root named 'opencode' so XDG_DATA_HOME can be mapped exactly", {
      details: { root },
    });
  }
  const env: NodeJS.ProcessEnv = { ...process.env, ...getEnv(ctx) };
  const harnessRoot = path.join(root, ".harnessbridge");
  env.XDG_DATA_HOME = xdgDataHomeForRoot(root);
  env.XDG_CONFIG_HOME = path.join(harnessRoot, "config");
  env.XDG_CACHE_HOME = path.join(harnessRoot, "cache");
  env.XDG_STATE_HOME = path.join(harnessRoot, "state");
  env.TMP = path.join(harnessRoot, "tmp");
  env.TEMP = path.join(harnessRoot, "tmp");
  env.OPENCODE_DISABLE_AUTOUPDATE = "1";
  return env;
}

async function runProcess(
  executable: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<CliRunResult> {
  throwIfAborted(options.signal);
  let command = executable;
  let commandArgs = args;
  if (/\.(?:cmd|bat)$/i.test(executable)) {
    command = options.env?.ComSpec || options.env?.COMSPEC || process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
    commandArgs = ["/d", "/s", "/c", `"${executable}" ${args.map(quoteCmdArgument).join(" ")}`];
  }
  const child = spawn(command, commandArgs, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const timeoutMs = options.timeoutMs ?? 120_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  const onAbort = () => child.kill();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? -1));
    });
    throwIfAborted(options.signal);
    if (timedOut) {
      throw new PluginError(DomainCode.TIMEOUT, `OpenCode CLI timed out after ${timeoutMs}ms`, {
        retryable: true,
        details: { executable, args, stdout: stdout.slice(-2_000), stderr: stderr.slice(-2_000) },
      });
    }
    if (exitCode !== 0) {
      throw new PluginError(DomainCode.INTERNAL_ERROR, `OpenCode CLI exited with ${exitCode}: ${args.join(" ")}`, {
        details: { executable, args, exitCode, stdout: stdout.slice(-4_000), stderr: stderr.slice(-4_000) },
      });
    }
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export async function getOpenCodeCliProfile(_ctx: any, _root: string, executable: string, signal?: AbortSignal): Promise<OpenCodeCliProfile> {
  const cached = profileCache.get(executable);
  if (cached) return cached;
  const result = await runProcess(executable, ["--version"], { signal, timeoutMs: 15_000 });
  const match = /(\d+)\.(\d+)\.(\d+(?:-[0-9A-Za-z.-]+)?)/.exec(result.stdout);
  if (!match) throw new PluginError(DomainCode.VERSION_INCOMPATIBLE, `Unable to parse OpenCode CLI version: ${result.stdout.trim()}`);
  const profile: OpenCodeCliProfile = { version: match[0], major: Number(match[1]), style: Number(match[1]) >= 2 ? "v2" : "v1" };
  profileCache.set(executable, profile);
  return profile;
}

export async function runOpenCode(
  ctx: any,
  root: string,
  executable: string,
  args: string[],
  options: { cwd?: string; signal?: AbortSignal; timeoutMs?: number; isolated?: boolean; profile?: OpenCodeCliProfile } = {},
): Promise<CliRunResult> {
  throwIfAborted(options.signal);
  const env = options.isolated === false ? { ...getEnv(ctx) } : openCodeEnvironment(ctx, root);
  if (options.isolated !== false) {
    await fs.mkdir(env.XDG_CONFIG_HOME!, { recursive: true });
    await fs.mkdir(env.XDG_CACHE_HOME!, { recursive: true });
    await fs.mkdir(env.XDG_STATE_HOME!, { recursive: true });
    await fs.mkdir(env.TMP!, { recursive: true });
  }
  const profile = options.profile ?? await getOpenCodeCliProfile(ctx, root, executable, options.signal);
  const prefix = profile.style === "v2" ? ["--standalone"] : ["--pure"];
  return runProcess(executable, [...prefix, ...args], { cwd: options.cwd ?? root, env, signal: options.signal, timeoutMs: options.timeoutMs });
}

export async function getOpenCodeVersion(ctx: any, root: string, executable: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    return (await getOpenCodeCliProfile(ctx, root, executable, signal)).version;
  } catch {
    return undefined;
  }
}

export async function importOpenCodeSession(
  ctx: any,
  root: string,
  executable: string,
  payloadPath: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<CliRunResult> {
  const profile = await getOpenCodeCliProfile(ctx, root, executable, signal);
  const args = profile.style === "v2"
    ? ["session", "import", payloadPath, "--directory", cwd]
    : ["import", payloadPath];
  return runOpenCode(ctx, root, executable, args, { cwd, signal, profile });
}

export async function exportOpenCodeSession(
  ctx: any,
  root: string,
  executable: string,
  nativeId: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<any> {
  const profile = await getOpenCodeCliProfile(ctx, root, executable, signal);
  const args = profile.style === "v2" ? ["session", "export", nativeId] : ["export", nativeId];
  const result = await runOpenCode(ctx, root, executable, args, { cwd, signal, profile });
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `OpenCode export returned invalid JSON for ${nativeId}`, {
      details: { nativeId, stdout: result.stdout.slice(-4_000), error: error instanceof Error ? error.message : String(error) },
    });
  }
}

export async function deleteOpenCodeSession(
  ctx: any,
  root: string,
  executable: string,
  nativeId: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<CliRunResult> {
  const profile = await getOpenCodeCliProfile(ctx, root, executable, signal);
  const args = profile.style === "v2" ? ["session", "delete", nativeId] : ["session", "delete", nativeId];
  return runOpenCode(ctx, root, executable, args, { cwd, signal, profile });
}

export async function listOpenCodeSessions(
  ctx: any,
  root: string,
  executable: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<any[]> {
  const profile = await getOpenCodeCliProfile(ctx, root, executable, signal);
  const args = profile.style === "v2"
    ? ["session", "list", "--format", "json", "--max-count", "1000"]
    : ["session", "list", "--format", "json"];
  const result = await runOpenCode(ctx, root, executable, args, { cwd, signal, profile });
  try {
    const value = JSON.parse(result.stdout);
    return Array.isArray(value) ? value : [];
  } catch (error) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, "OpenCode session list returned invalid JSON", {
      details: { stdout: result.stdout.slice(-4_000), error: error instanceof Error ? error.message : String(error) },
    });
  }
}
