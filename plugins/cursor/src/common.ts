import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { Degradation, PathRef } from "@harnessbridge/protocol";

export type Json = Record<string, any>;

export function getEnv(ctx?: any): NodeJS.ProcessEnv {
  return { ...process.env, ...(ctx?.env ?? {}) };
}

export function getHome(ctx?: any): string {
  return String(
    ctx?.homeDir ??
      ctx?.paths?.home ??
      ctx?.env?.HOME ??
      ctx?.env?.USERPROFILE ??
      process.env.HOME ??
      process.env.USERPROFILE ??
      homedir(),
  );
}

export function expandHome(value: string, ctx?: any): string {
  const home = getHome(ctx);
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return value;
}

export function toPathRef(value: string | PathRef, ctx?: any): PathRef {
  if (typeof value !== "string") return { ...value };
  const original = value;
  const expanded = expandHome(value, ctx);
  if (/^\\\\[^\\]+\\[^\\]+/i.test(expanded)) {
    const normalized = path.win32.normalize(expanded);
    return { namespace: "unc", absolutePath: normalized, original, normalized, resolution: "native" };
  }
  if (/^[a-zA-Z]:[\\/]/.test(expanded) || expanded.startsWith("\\\\?\\") || expanded.startsWith("\\\\.\\")) {
    const normalized = path.win32.normalize(expanded);
    return { namespace: "windows", absolutePath: normalized, original, normalized, resolution: "native" };
  }
  if (expanded.startsWith("/")) {
    const normalized = path.posix.normalize(expanded);
    return { namespace: "posix", absolutePath: normalized, original, normalized, resolution: "native" };
  }
  const normalized = path.resolve(expanded);
  return {
    namespace: process.platform === "win32" ? "windows" : "posix",
    absolutePath: normalized,
    original,
    normalized,
    resolution: "normalized",
  };
}

export function pathRefToNative(value: string | PathRef, ctx?: any): string {
  return toPathRef(value, ctx).absolutePath;
}

export async function pathExists(value: string): Promise<boolean> {
  try {
    await fs.access(value);
    return true;
  } catch {
    return false;
  }
}

export async function isFile(value: string): Promise<boolean> {
  try {
    return (await fs.stat(value)).isFile();
  } catch {
    return false;
  }
}

export async function isDirectory(value: string): Promise<boolean> {
  try {
    return (await fs.stat(value)).isDirectory();
  } catch {
    return false;
  }
}

export async function readJsonFile<T = Json>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function safeJsonParse(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value instanceof Uint8Array) {
    try {
      return JSON.parse(Buffer.from(value).toString("utf8"));
    } catch {
      return null;
    }
  }
  return value;
}

export function asJson(value: unknown): Json {
  const parsed = safeJsonParse(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Json) : {};
}

export function timestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return timestampMs(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}

export function isoTimestamp(value: unknown, fallback?: number): string {
  const parsed = timestampMs(value) ?? fallback;
  return new Date(parsed ?? Date.now()).toISOString();
}

export function normalizeTitle(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text ? text.slice(0, 160) : fallback;
}

export function makeDegradation(
  pathName: string,
  message: string,
  count = 1,
  strategy: Degradation["strategy"] = "skip",
  severity: Degradation["severity"] = "warning",
  capability?: string,
  details?: Record<string, unknown>,
): Degradation {
  return {
    id: `deg-${randomUUID()}`,
    ...(capability ? { capability } : {}),
    strategy,
    count,
    severity,
    path: pathName,
    message,
    ...(details ? { details } : {}),
  };
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(",")}}`;
}

export function contentHash(value: unknown): string {
  return sha256(canonicalJson(value));
}

export function hashParts(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    const bytes = Buffer.from(part, "utf8");
    hash.update(String(bytes.length));
    hash.update(":");
    hash.update(bytes);
    hash.update("\n");
  }
  return hash.digest("hex");
}

export async function fileFingerprint(filePath: string): Promise<{ sha256: string; size: number; mtime: number }> {
  const stat = await fs.stat(filePath);
  const hash = createHash("sha256");
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return { sha256: hash.digest("hex"), size: stat.size, mtime: stat.mtimeMs };
}

export function openSqliteReadOnly(filePath: string): any {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
  const db = new DatabaseSync(filePath, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA query_only = ON");
  return db;
}

export function sqliteTables(db: any): Set<string> {
  return new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row: any) => String(row.name)));
}

export function sqliteColumns(db: any, table: string): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map((row: any) => String(row.name)));
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PluginError(DomainCode.OPERATION_CANCELLED, "Operation cancelled", {
      retryable: true,
      details: { reason: signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted") },
    });
  }
}

export function operationSignal(ctx?: any, signal?: AbortSignal): AbortSignal | undefined {
  const contextSignal = ctx?.signal as AbortSignal | undefined;
  if (signal && contextSignal && signal !== contextSignal) return AbortSignal.any([signal, contextSignal]);
  return signal ?? contextSignal;
}

export function fileUriToNative(value: string): string | undefined {
  if (!value.startsWith("file:")) return undefined;
  try {
    return fileURLToPath(value);
  } catch {
    return undefined;
  }
}

export function pathFromUnknown(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return fileUriToNative(trimmed) ?? trimmed;
  }
  if (!value || typeof value !== "object") return undefined;
  const record = value as Json;
  for (const key of ["fsPath", "absolutePath", "filePath", "path", "external", "uri", "url", "relativePath", "relPath", "name"]) {
    const candidate = pathFromUnknown(record[key]);
    if (candidate) return candidate;
  }
  return undefined;
}

export function crossPlatformBasename(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.slice(normalized.lastIndexOf("/") + 1) || normalized;
}

export function inferMediaType(nameOrPath: string, fallback = "application/octet-stream"): string {
  const ext = path.extname(nameOrPath).toLowerCase();
  const table: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
  };
  return table[ext] ?? fallback;
}

export function dataUrlBytes(value: unknown): { bytes: Buffer; mediaType: string } | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^data:([^;]+)?;base64,([\s\S]+)$/i.exec(value.trim());
  if (!match) return undefined;
  try {
    return { bytes: Buffer.from(match[2], "base64"), mediaType: match[1] || "application/octet-stream" };
  } catch {
    return undefined;
  }
}

export function handoffMarkdown(ir: any): string {
  const lines = [`# ${ir.session.title || ir.session.id}`, ""];
  if (ir.session.source?.nativeId) lines.push(`- Cursor session: \`${ir.session.source.nativeId}\``, "");
  if (ir.session.cwd?.absolutePath) lines.push(`- Workspace: \`${ir.session.cwd.absolutePath}\``, "");
  for (const entry of ir.entries ?? []) {
    lines.push(`## ${entry.role}`, "");
    for (const block of entry.blocks ?? []) {
      if (block.type === "text" && block.text) lines.push(block.text, "");
      else if (block.type === "reasoning") {
        const text = block.text || `[opaque reasoning${block.signature ? `: ${block.signature}` : ""}]`;
        lines.push(`> ${text.replace(/\n/g, "\n> ")}`, "");
      } else if (block.type === "tool_call") {
        lines.push(`[Tool: ${block.name}]`, "", "```json", JSON.stringify(block.arguments ?? {}, null, 2), "```", "");
      } else if (block.type === "tool_result") {
        const text = (block.content ?? [])
          .map((item: any) => item.type === "text" ? item.text : `[${item.type}]`)
          .join("\n");
        lines.push(`[Tool result: ${block.toolCallId}${block.isError ? " (error)" : ""}]`, "", text, "");
      } else if (block.type === "image") lines.push(`[Image: ${block.assetId}]`, "");
      else if (block.type === "artifact") lines.push(`[Attachment: ${block.assetId}]`, "");
      else if (block.type === "unknown") lines.push(`[Unknown: ${block.originalType}]`, "");
    }
  }
  return lines.join("\n").trim() + "\n";
}
