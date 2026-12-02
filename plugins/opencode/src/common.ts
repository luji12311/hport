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

export function normalizePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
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

export function openCodeId(prefix: "ses" | "msg" | "prt", value: string): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const digest = createHash("sha512").update(value).digest();
  let out = "";
  for (let i = 0; i < 26; i++) out += alphabet[digest[i] % alphabet.length];
  return `${prefix}_${out}`;
}

export function openCodeOrderedId(prefix: "msg" | "prt", namespace: string, sequence: number): string {
  const namespaceId = createHash("sha256").update(namespace).digest("hex").slice(0, 10);
  const ordered = sequence.toString(36).padStart(16, "0");
  return `${prefix}_${namespaceId}${ordered}`;
}

export function safeId(value: unknown, fallback = randomUUID()): string {
  const text = String(value ?? "").trim();
  if (!text) return fallback;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(text)) return fallback;
  return text;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PluginError(DomainCode.OPERATION_CANCELLED, "Operation cancelled", {
      retryable: true,
      details: { reason: signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted") },
    });
  }
}

export async function atomicStage(finalPath: string, data: string | Buffer, signal?: AbortSignal): Promise<{ tempPath: string; sha256: string; size: number }> {
  throwIfAborted(signal);
  await fs.mkdir(path.dirname(finalPath), { recursive: true });
  const tempPath = path.join(path.dirname(finalPath), `.${path.basename(finalPath)}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await fs.open(tempPath, "wx");
  try {
    throwIfAborted(signal);
    await handle.writeFile(data);
    await handle.sync().catch((error) => { if ((error as NodeJS.ErrnoException).code !== "ERR_ACCESS_DENIED" && !/fsync API is disabled/i.test(String(error))) throw error; });
    throwIfAborted(signal);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  return { tempPath, sha256: sha256Bytes(buffer), size: buffer.length };
}

export async function atomicWriteFile(finalPath: string, data: string | Buffer, overwrite = true, signal?: AbortSignal): Promise<{ sha256: string; size: number }> {
  const staged = await atomicStage(finalPath, data, signal);
  try {
    throwIfAborted(signal);
    if (!overwrite && await pathExists(finalPath)) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Target already exists: ${finalPath}`);
    }
    await fs.rename(staged.tempPath, finalPath);
    throwIfAborted(signal);
    return { sha256: staged.sha256, size: staged.size };
  } catch (error) {
    await fs.rm(staged.tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeJsonAtomic(filePath: string, value: unknown, overwrite = true, signal?: AbortSignal): Promise<{ sha256: string; size: number }> {
  return atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`, overwrite, signal);
}

export async function assertFileHash(filePath: string, expectedHash: string, expectedSize?: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new PluginError(DomainCode.VERIFICATION_FAILED, `Staged artifact is not a file: ${filePath}`);
  if (expectedSize !== undefined && stat.size !== expectedSize) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Staged artifact size changed: ${filePath}`, { details: { expected: expectedSize, actual: stat.size } });
  }
  const actualHash = await sha256File(filePath);
  if (actualHash !== expectedHash) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Staged artifact hash changed: ${filePath}`, { details: { expected: expectedHash, actual: actualHash } });
  }
}

export async function removeFileIfExists(filePath: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await fs.rm(filePath, { force: true });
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
      else if (block.type === "artifact") lines.push(`[Artifact: ${block.assetId}]`, "");
    }
  }
  return lines.join("\n").trim() + "\n";
}
