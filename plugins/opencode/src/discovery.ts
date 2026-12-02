import { promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import { getEnv, getHome, isDirectory, isFile, pathExists, toPathRef } from "./common.js";
import type { PathRef } from "@harnessbridge/protocol";

export interface OpenCodeRoot {
  root: string;
  databasePath: string;
  source: "override" | "xdg" | "default" | "env";
  customOutsideDefault: boolean;
}

const DEFAULT_ROOT_PARTS = [".local", "share", "opencode"];

function defaultRoot(ctx?: any): string {
  return path.join(getHome(ctx), ...DEFAULT_ROOT_PARTS);
}

export async function resolveOpenCodeRoot(ctx: any, override?: string): Promise<OpenCodeRoot> {
  const env = getEnv(ctx);
  const explicit = override?.trim();
  if (explicit) {
    const expanded = explicit.startsWith("~") ? path.join(getHome(ctx), explicit.replace(/^~[\\/]?/, "")) : explicit;
    const resolved = path.resolve(expanded);
    if (resolved.toLowerCase().endsWith(".db")) {
      return {
        root: path.dirname(resolved),
        databasePath: resolved,
        source: "override",
        customOutsideDefault: path.resolve(path.dirname(resolved)) !== path.resolve(defaultRoot(ctx)),
      };
    }
    return {
      root: resolved,
      databasePath: path.join(resolved, "opencode.db"),
      source: "override",
      customOutsideDefault: path.resolve(resolved) !== path.resolve(defaultRoot(ctx)),
    };
  }

  const root = env.XDG_DATA_HOME?.trim()
    ? path.join(path.resolve(env.XDG_DATA_HOME.trim()), "opencode")
    : defaultRoot(ctx);
  if (env.OPENCODE_DB?.trim()) {
    const filename = env.OPENCODE_DB.trim();
    if (filename === ":memory:") return { root, databasePath: filename, source: "env", customOutsideDefault: true };
    const databasePath = path.isAbsolute(filename) ? filename : path.resolve(root, filename);
    return {
      root: path.dirname(databasePath),
      databasePath,
      source: "env",
      customOutsideDefault: path.resolve(path.dirname(databasePath)) !== path.resolve(defaultRoot(ctx)),
    };
  }
  const channel = env.OPENCODE_CHANNEL?.trim();
  const channelDbDisabled = env.OPENCODE_DISABLE_CHANNEL_DB === "1" || env.OPENCODE_DISABLE_CHANNEL_DB === "true";
  const filename = channel && !["latest", "dev", "beta", "next", "prod"].includes(channel) && !channelDbDisabled
    ? `opencode-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`
    : "opencode.db";
  return {
    root,
    databasePath: path.join(root, filename),
    source: env.XDG_DATA_HOME?.trim() ? "xdg" : "default",
    customOutsideDefault: path.resolve(root) !== path.resolve(defaultRoot(ctx)),
  };
}

export function rootPathRef(root: OpenCodeRoot): PathRef {
  return toPathRef(root.root);
}

export function openDatabase(root: OpenCodeRoot): DatabaseSync {
  try {
    const db = new DatabaseSync(root.databasePath, { readOnly: true, timeout: 2_000 });
    db.exec("PRAGMA query_only = ON");
    return db;
  } catch (error) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `OpenCode database is unavailable: ${root.databasePath}`, {
      details: { databasePath: root.databasePath, error: error instanceof Error ? error.message : String(error) },
    });
  }
}

export function assertOpenCodeSchema(db: DatabaseSync): void {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  const names = new Set(rows.map((row) => row.name));
  const v1 = ["project", "session", "message", "part"];
  const v2 = ["project", "session_v2", "session_message"];
  const v1Missing = v1.filter((name) => !names.has(name));
  const v2Missing = v2.filter((name) => !names.has(name));
  if (v1Missing.length > 0 && v2Missing.length > 0) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "OpenCode database schema is incomplete", {
      details: { v1Missing, v2Missing, tables: [...names].sort() },
    });
  }
}

export async function databaseExists(root: OpenCodeRoot): Promise<boolean> {
  return isFile(root.databasePath);
}

export async function databaseMtime(root: OpenCodeRoot): Promise<number> {
  try {
    return Number((await fs.stat(root.databasePath)).mtimeMs);
  } catch {
    return 0;
  }
}

export function isNativeWritableRoot(root: string): boolean {
  return path.basename(path.resolve(root)).toLowerCase() === "opencode";
}

export function xdgDataHomeForRoot(root: string): string {
  return path.dirname(path.resolve(root));
}

export async function ensureRootDirectory(root: string): Promise<void> {
  if (!(await isDirectory(root))) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `OpenCode data root is not a directory: ${root}`);
  }
}
