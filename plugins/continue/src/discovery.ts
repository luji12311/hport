import { promises as fs } from "node:fs";
import path from "node:path";
import type { PathRef } from "@harnessbridge/protocol";
import {
  expandHome,
  getEnv,
  getHome,
  isDirectory,
  isPathInside,
  pathExists,
  readJsonFile,
  samePath,
  toPathRef,
} from "./common.js";

export interface ContinueRoot {
  globalDir: string;
  sessionRoot: string;
  defaultGlobalDir: string;
  source: "default" | "env" | "override";
  exists: boolean;
  version?: string;
  executable?: string;
  customOutsideDefault: boolean;
}

function normalizePath(value: string, ctx?: any): string {
  return path.resolve(expandHome(value, ctx));
}

export function defaultContinueGlobalDir(ctx?: any): string {
  const env = getEnv(ctx);
  return normalizePath(env.CONTINUE_GLOBAL_DIR?.trim() || path.join(getHome(ctx), ".continue"), ctx);
}

function splitOverride(value: string, ctx?: any): { globalDir: string; sessionRoot: string } {
  const resolved = normalizePath(value, ctx);
  if (path.basename(resolved).toLowerCase() === "sessions") {
    return { globalDir: path.dirname(resolved), sessionRoot: resolved };
  }
  return { globalDir: resolved, sessionRoot: path.join(resolved, "sessions") };
}

async function detectPackageVersion(ctx?: any, globalDir?: string): Promise<string | undefined> {
  const env = getEnv(ctx);
  const roots = [
    ...(globalDir ? [path.join(globalDir, "npm", "node_modules"), path.join(globalDir, "node_modules")] : []),
    path.join(path.dirname(process.execPath), "node_modules"),
    path.join(env.APPDATA ?? "", "npm", "node_modules"),
    path.join(getHome(ctx), ".npm-global", "lib", "node_modules"),
    path.join("/usr", "local", "lib", "node_modules"),
    path.join("/usr", "lib", "node_modules"),
  ].filter(Boolean);
  for (const root of roots) {
    const value = await readJsonFile<{ version?: unknown }>(path.join(root, "@continuedev", "cli", "package.json"));
    if (typeof value?.version === "string" && value.version.trim()) return value.version.trim();
  }
  return undefined;
}

async function detectExecutable(ctx?: any): Promise<string | undefined> {
  const env = getEnv(ctx);
  const names = process.platform === "win32" ? ["cn.cmd", "cn.exe", "cn"] : ["cn"];
  for (const directory of (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(directory.replace(/^"|"$/g, ""), name);
      if (await pathExists(candidate)) return candidate;
    }
  }
  return undefined;
}

export async function discoverContinueRoot(ctx?: any, override?: string): Promise<ContinueRoot> {
  const env = getEnv(ctx);
  const defaultGlobalDir = defaultContinueGlobalDir(ctx);
  const requested = override?.trim() || env.CONTINUE_GLOBAL_DIR?.trim();
  const resolved = requested ? splitOverride(requested, ctx) : { globalDir: defaultGlobalDir, sessionRoot: path.join(defaultGlobalDir, "sessions") };
  const source: ContinueRoot["source"] = override?.trim() ? "override" : env.CONTINUE_GLOBAL_DIR?.trim() ? "env" : "default";
  const version = await detectPackageVersion(ctx, resolved.globalDir);
  const executable = await detectExecutable(ctx);
  return {
    globalDir: resolved.globalDir,
    sessionRoot: resolved.sessionRoot,
    defaultGlobalDir,
    source,
    exists: await isDirectory(resolved.sessionRoot),
    version,
    executable,
    customOutsideDefault: !samePath(resolved.globalDir, path.join(getHome(ctx), ".continue")),
  };
}

export function rootPathRef(root: ContinueRoot): PathRef {
  return toPathRef(root.sessionRoot);
}

export function assertContinueGlobalRoot(root: ContinueRoot, candidate: string): void {
  if (!isPathInside(root.globalDir, candidate)) {
    throw new Error(`Continue path escapes global root: ${candidate}`);
  }
}
