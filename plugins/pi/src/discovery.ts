import path from "node:path";
import type { PathRef } from "@harnessbridge/protocol";
import {
  expandHome,
  getEnv,
  getHome,
  isDirectory,
  isPathInside,
  readJsonFile,
  toPathRef,
} from "./common.js";

export interface PiRoot {
  root: string;
  agentDir: string;
  defaultRoot: string;
  source: "default" | "env" | "override";
  exists: boolean;
  version?: string;
  packageName?: string;
  customOutsideDefault: boolean;
}

function normalizePath(value: string, ctx?: any): string {
  return path.resolve(expandHome(value, ctx));
}

export function defaultPiAgentDir(ctx?: any): string {
  const env = getEnv(ctx);
  return normalizePath(env.PI_CODING_AGENT_DIR?.trim() || path.join(getHome(ctx), ".pi", "agent"), ctx);
}

export function defaultPiSessionRoot(ctx?: any): string {
  const env = getEnv(ctx);
  return normalizePath(env.PI_CODING_AGENT_SESSION_DIR?.trim() || path.join(defaultPiAgentDir(ctx), "sessions"), ctx);
}

async function detectPackageVersion(agentDir: string): Promise<{ version?: string; packageName?: string }> {
  const candidates = [
    { packageName: "@earendil-works/pi-coding-agent", file: path.join(agentDir, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "package.json") },
    { packageName: "@mariozechner/pi-coding-agent", file: path.join(agentDir, "npm", "node_modules", "@mariozechner", "pi-coding-agent", "package.json") },
    { packageName: "@earendil-works/pi-coding-agent", file: path.join(agentDir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json") },
    { packageName: "@mariozechner/pi-coding-agent", file: path.join(agentDir, "node_modules", "@mariozechner", "pi-coding-agent", "package.json") },
  ];
  for (const candidate of candidates) {
    const value = await readJsonFile<{ version?: unknown; name?: unknown }>(candidate.file);
    if (typeof value?.version === "string" && /^\d+\.\d+\.\d+/.test(value.version)) {
      return { version: value.version, packageName: candidate.packageName };
    }
  }
  return {};
}

export async function discoverPiRoot(ctx?: any, override?: string): Promise<PiRoot> {
  const env = getEnv(ctx);
  const agentDir = defaultPiAgentDir(ctx);
  const defaultRoot = defaultPiSessionRoot(ctx);
  const requested = override?.trim() || env.PI_CODING_AGENT_SESSION_DIR?.trim();
  const root = requested ? normalizePath(requested, ctx) : defaultRoot;
  const source: PiRoot["source"] = override?.trim() ? "override" : requested ? "env" : "default";
  const packageInfo = await detectPackageVersion(agentDir);
  return {
    root,
    agentDir,
    defaultRoot,
    source,
    exists: await isDirectory(root),
    ...packageInfo,
    customOutsideDefault: !isPathInside(path.join(getHome(ctx), ".pi", "agent"), root),
  };
}

export function rootPathRef(root: PiRoot): PathRef {
  return toPathRef(root.root);
}
