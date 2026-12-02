import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { SessionQuery, SessionRef } from "@harnessbridge/protocol";
import {
  assertWithinRoot,
  expandHome,
  getEnv,
  getHome,
  isDirectory,
  isFile,
  pathRefToNative,
  readSourceFile,
  safeNativeId,
  toPathRef,
  walkFiles,
  type Json,
} from "./common.js";

export interface QwenRoot {
  root: string;
  source: "override" | "QWEN_RUNTIME_DIR" | "QWEN_HOME" | "QWEN_CONFIG_DIR" | "QWEN_CLI_HOME" | "QWEN_CONFIG_DIR_NAME" | "default";
  exists: boolean;
  customOutsideDefault: boolean;
}

function overrideFromQuery(query?: SessionQuery): string | undefined {
  const filters = query?.filters as Record<string, unknown> | undefined;
  const value = filters?.root ?? filters?.storageRoot ?? (query as SessionQuery & { root?: string } | undefined)?.root;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function overrideFromRef(ref: SessionRef): string | undefined {
  const value = ref.metadata?.root;
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object" && typeof (value as { absolutePath?: unknown }).absolutePath === "string") {
    return (value as { absolutePath: string }).absolutePath;
  }
  return undefined;
}

export async function resolveQwenRoot(ctx: any, override?: string): Promise<QwenRoot> {
  const env = getEnv(ctx);
  const defaultRoot = path.join(getHome(ctx), ".qwen");
  const hasPreviewEnv = Boolean(env.QWEN_CONFIG_DIR?.trim() || env.QWEN_CLI_HOME?.trim() || env.QWEN_CONFIG_DIR_NAME?.trim());
  const previewRoot = env.QWEN_CONFIG_DIR?.trim()
    ? expandHome(env.QWEN_CONFIG_DIR.trim(), ctx)
    : hasPreviewEnv
      ? path.join(expandHome(env.QWEN_CLI_HOME?.trim() || getHome(ctx), ctx), env.QWEN_CONFIG_DIR_NAME?.trim() || ".qwen")
      : undefined;
  const requested = override?.trim()
    || env.QWEN_RUNTIME_DIR?.trim()
    || env.QWEN_HOME?.trim()
    || previewRoot
    || defaultRoot;
  const root = path.resolve(expandHome(requested, ctx));
  const source: QwenRoot["source"] = override?.trim()
    ? "override"
    : env.QWEN_RUNTIME_DIR?.trim()
      ? "QWEN_RUNTIME_DIR"
      : env.QWEN_HOME?.trim()
        ? "QWEN_HOME"
        : env.QWEN_CONFIG_DIR?.trim()
          ? "QWEN_CONFIG_DIR"
          : env.QWEN_CONFIG_DIR_NAME?.trim()
            ? "QWEN_CONFIG_DIR_NAME"
            : hasPreviewEnv
              ? "QWEN_CLI_HOME"
              : "default";
  const normalizedDefault = path.resolve(defaultRoot);
  const customOutsideDefault = process.platform === "win32"
    ? root.toLowerCase() !== normalizedDefault.toLowerCase()
    : root !== normalizedDefault;
  return { root, source, exists: await isDirectory(root), customOutsideDefault };
}

export async function discoverSessionFiles(ctx: any, query?: SessionQuery): Promise<{ root: QwenRoot; files: string[] }> {
  const resolved = await resolveQwenRoot(ctx, overrideFromQuery(query));
  const projectsDir = path.join(resolved.root, "projects");
  const files = resolved.exists
    ? await walkFiles(projectsDir, (name) => {
      if (!/\.jsonl$/i.test(name) || name.startsWith(".")) return false;
      const stem = name.slice(0, -path.extname(name).length);
      return /^[0-9a-fA-F-]{32,36}$/.test(stem);
    }, ctx?.signal)
    : [];
  files.sort((a, b) => a.localeCompare(b));
  return { root: resolved, files };
}

export function isArchivedSessionPath(filePath: string): boolean {
  return /(?:^|[\\/])chats[\\/]archive(?:[\\/]|$)/i.test(filePath);
}

export async function resolveSessionFile(
  ctx: any,
  ref: SessionRef,
  query?: SessionQuery,
): Promise<{ root: QwenRoot; filePath: string }> {
  const resolved = await resolveQwenRoot(ctx, overrideFromRef(ref) ?? overrideFromQuery(query));
  const explicitPath = ref.path ? pathRefToNative(ref.path, ctx) : undefined;
  if (explicitPath) {
    const filePath = await assertWithinRoot(resolved.root, explicitPath);
    if (!(await isFile(filePath))) {
      throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `Qwen Code session file is unavailable: ${filePath}`);
    }
    return { root: resolved, filePath };
  }
  const nativeId = ref.nativeId ?? (typeof ref.metadata?.sessionId === "string" ? ref.metadata.sessionId : undefined);
  if (!nativeId) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Qwen Code session reference has no nativeId or path");
  const safeId = safeNativeId(nativeId, "");
  if (!safeId) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Qwen Code session id is unsafe: ${nativeId}`);
  const { files } = await discoverSessionFiles(ctx, { ...(query ?? {}), filters: { ...(query?.filters ?? {}), root: resolved.root } });
  const direct = files.find((filePath) => path.basename(filePath, path.extname(filePath)).toLowerCase() === safeId.toLowerCase());
  if (direct) return { root: resolved, filePath: direct };
  for (const filePath of files) {
    try {
      const { text } = await readSourceFile(filePath, 8 * 1024 * 1024, ctx?.signal);
      const firstLine = text.split(/\r?\n/).find((line) => line.trim());
      if (!firstLine) continue;
      const record = JSON.parse(firstLine) as Json;
      if (String(record.sessionId ?? "").toLowerCase() === safeId.toLowerCase()) return { root: resolved, filePath };
    } catch {
      // Continue scanning; readSession performs the authoritative parse.
    }
  }
  throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `Qwen Code session was not found: ${nativeId}`, { details: { root: resolved.root } });
}

export function rootPathRef(root: QwenRoot) {
  return toPathRef(root.root);
}
