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
  const wslUnc = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)\\(.*)$/i.exec(expanded);
  if (wslUnc) {
    const distro = wslUnc[1];
    const absolutePath = "/" + wslUnc[2].replace(/\\/g, "/").replace(/^\/+/, "");
    return {
      namespace: "wsl",
      distro,
      absolutePath,
      original,
      normalized: absolutePath,
      resolution: "mapped",
      mappingId: `wsl:${distro}`,
    };
  }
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
  const ref = toPathRef(value, ctx);
  if (ref.namespace === "wsl" && ref.distro) {
    return `\\\\wsl.localhost\\${ref.distro}${ref.absolutePath.replace(/\//g, "\\")}`;
  }
  return ref.absolutePath;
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

export function sha256Bytes(value: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function readSourceFile(
  filePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; text: string; stat: Awaited<ReturnType<typeof fs.stat>> }> {
  throwIfAborted(signal);
  const before = await fs.stat(filePath);
  if (!before.isFile()) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Session source is not a file: ${filePath}`);
  if (before.size > maxBytes) throw new PluginError(DomainCode.QUOTA_EXCEEDED, `Session exceeds maxSessionBytes: ${filePath}`, { details: { size: before.size, maxBytes } });
  const bytes = await fs.readFile(filePath);
  throwIfAborted(signal);
  const after = await fs.stat(filePath);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, `Session changed while reading: ${filePath}`, {
      details: { before: { size: before.size, mtime: before.mtimeMs }, after: { size: after.size, mtime: after.mtimeMs } },
    });
  }
  return { bytes, text: bytes.toString("utf8"), stat: after };
}

export async function walkFiles(
  root: string,
  accept: (name: string, fullPath: string) => boolean,
  signal?: AbortSignal,
): Promise<string[]> {
  const out: string[] = [];
  async function visit(dir: string, depth: number): Promise<void> {
    throwIfAborted(signal);
    if (depth > 32) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      throwIfAborted(signal);
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full, depth + 1);
      else if (entry.isFile() && accept(entry.name, full)) out.push(full);
    }
  }
  await visit(root, 0);
  return out;
}

export async function assertWithinRoot(root: string, candidate: string): Promise<string> {
  const rootNative = path.resolve(root);
  const candidateNative = path.resolve(candidate);
  const rootReal = await fs.realpath(rootNative).catch(() => rootNative);
  let candidateReal = candidateNative;
  try {
    candidateReal = await fs.realpath(candidateNative);
  } catch {
    const parentReal = await fs.realpath(path.dirname(candidateNative)).catch(() => path.dirname(candidateNative));
    candidateReal = path.join(parentReal, path.basename(candidateNative));
  }
  for (const [base, value] of [[rootNative, candidateNative], [rootReal, candidateReal]] as const) {
    const relative = path.relative(base, value);
    if (relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) continue;
    throw new PluginError(DomainCode.PERMISSION_DENIED, `Path escapes allowed root: ${candidateNative}`, {
      details: { root: base, candidate: value },
    });
  }
  return candidateNative;
}

export function operationSignal(ctx: any, signal?: AbortSignal): AbortSignal | undefined {
  const contextSignal = ctx?.signal as AbortSignal | undefined;
  if (signal && contextSignal && signal !== contextSignal) return AbortSignal.any([signal, contextSignal]);
  return signal ?? contextSignal;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PluginError(DomainCode.OPERATION_CANCELLED, "Operation cancelled", {
      retryable: true,
      details: { reason: signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted") },
    });
  }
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

export function isoFromUnknown(value: unknown, fallback: string | number = new Date().toISOString()): string {
  const fallbackIso = typeof fallback === "number" && Number.isFinite(fallback)
    ? new Date(fallback).toISOString()
    : typeof fallback === "string"
      ? fallback
      : new Date().toISOString();
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
    return new Date(milliseconds).toISOString();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallbackIso;
}

export function normalizeTitle(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text ? text.slice(0, 200) : fallback;
}

export function safeNativeId(value: unknown, fallback: string): string {
  const text = String(value ?? "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text) && !text.includes("..") ? text : fallback;
}

export function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!content || typeof content !== "object") return "";
  const record = content as Json;
  if (typeof record.content === "string") return record.content;
  const blocks = Array.isArray(record.parts) ? record.parts : Array.isArray(record.content) ? record.content : [];
  return blocks
    .map((block) => {
      if (typeof block === "string") return block;
      if (!block || typeof block !== "object") return "";
      const item = block as Json;
      if (typeof item.text === "string" && !item.thought) return item.text;
      if (typeof item.thinking === "string") return "";
      return "";
    })
    .filter(Boolean)
    .join("\n");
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
      else if (block.type === "image" || block.type === "artifact") lines.push(`[${block.type}:${block.assetId}]`, "");
    }
  }
  return lines.join("\n").trim() + "\n";
}
