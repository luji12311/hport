import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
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

export function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  const normalized = process.platform === "win32" ? relative.toLowerCase() : relative;
  return normalized !== ".." && !normalized.startsWith(`..${path.sep}`);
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

export function normalizeTitle(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.replace(/\s+/g, " ").trim().slice(0, 160) : "未命名会话";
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

export function sha256Bytes(value: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function sha256File(filePath: string): Promise<string> {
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
  return hash.digest("hex");
}

export async function readSourceFile(filePath: string, maxBytes: number, signal?: AbortSignal): Promise<{ bytes: Buffer; size: number; mtime: number }> {
  throwIfAborted(signal);
  const stat = await fs.stat(filePath);
  if (stat.size > maxBytes) {
    throw new PluginError(DomainCode.QUOTA_EXCEEDED, `Pi session exceeds maxSessionBytes: ${filePath}`, {
      details: { size: stat.size, maxBytes },
    });
  }
  const bytes = await fs.readFile(filePath);
  throwIfAborted(signal);
  return { bytes, size: bytes.length, mtime: stat.mtimeMs };
}

export async function walkFiles(root: string, signal?: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  async function visit(directory: string): Promise<void> {
    throwIfAborted(signal);
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      throwIfAborted(signal);
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(fullPath);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) files.push(fullPath);
    }
  }
  if (await isDirectory(root)) await visit(root);
  return files;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PluginError(DomainCode.OPERATION_CANCELLED, "Operation cancelled", {
      retryable: true,
      details: { reason: signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted") },
    });
  }
}

export function handoffMarkdown(ir: any): string {
  const lines = [`# ${ir.session.title || ir.session.id}`, ""];
  for (const entry of ir.entries ?? []) {
    lines.push(`## ${entry.role}`, "");
    for (const block of entry.blocks ?? []) {
      if (block.type === "text" && block.text) lines.push(block.text, "");
      else if (block.type === "reasoning" && block.text) lines.push(`> ${block.text.replace(/\n/g, "\n> ")}`, "");
      else if (block.type === "tool_call") lines.push(`[Tool: ${block.name}]`, "", "```json", JSON.stringify(block.arguments ?? {}, null, 2), "```", "");
      else if (block.type === "tool_result") lines.push(`[Tool result: ${block.toolCallId}]`, "", JSON.stringify(block.content ?? [], null, 2), "");
      else if (block.type === "image") lines.push(`[Image: ${block.assetId}]`, "");
    }
  }
  return lines.join("\n").trim() + "\n";
}
