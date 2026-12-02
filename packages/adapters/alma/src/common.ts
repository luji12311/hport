import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Degradation, PathRef } from "@harnessbridge/protocol";

export type { Degradation, PathRef } from "@harnessbridge/protocol";
export type Json = Record<string, any>;

export class AdapterError extends Error {
  constructor(public readonly code: string, message: string, public readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "AdapterError";
  }
}

export function getHome(ctx?: any): string {
  return String(ctx?.homeDir ?? ctx?.paths?.home ?? ctx?.env?.HOME ?? ctx?.env?.USERPROFILE ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir());
}

export function getEnv(ctx?: any): NodeJS.ProcessEnv {
  return { ...process.env, ...(ctx?.env ?? {}) };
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
  return { namespace: process.platform === "win32" ? "windows" : "posix", absolutePath: normalized, original, normalized, resolution: "normalized" };
}

export function pathRefToNative(value: string | PathRef, ctx?: any): string {
  return toPathRef(value, ctx).absolutePath;
}

export async function pathExists(value: string): Promise<boolean> {
  try { await fs.access(value); return true; } catch { return false; }
}

export async function assertWithinRoot(root: string | PathRef, candidate: string | PathRef, ctx?: any): Promise<string> {
  const rootNative = path.resolve(pathRefToNative(root, ctx));
  const candidateNative = path.resolve(pathRefToNative(candidate, ctx));
  const rootReal = await fs.realpath(rootNative).catch(() => rootNative);
  let candidateReal = candidateNative;
  try { candidateReal = await fs.realpath(candidateNative); }
  catch {
    const parentReal = await fs.realpath(path.dirname(candidateNative)).catch(() => path.dirname(candidateNative));
    candidateReal = path.join(parentReal, path.basename(candidateNative));
  }
  for (const [base, value] of [[rootNative, candidateNative], [rootReal, candidateReal]] as const) {
    const relative = path.relative(base, value);
    if (relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) continue;
    throw new AdapterError("PERMISSION_DENIED", `Path escapes allowed root: ${candidateNative}`, { root: base, candidate: value });
  }
  return candidateNative;
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().filter((key) => object[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

export function contentHash(value: unknown): string { return sha256(canonicalJson(value)); }

export function makeDegradation(pathName: string, message: string, count = 1, strategy: Degradation["strategy"] = "skip", severity: Degradation["severity"] = "warning", capability?: string, details?: Record<string, unknown>): Degradation {
  return { id: `deg-${randomUUID()}`, ...(capability ? { capability } : {}), strategy, count, severity, path: pathName, message, ...(details ? { details } : {}) };
}

export function isoFromUnknown(value: unknown, fallback = new Date().toISOString()): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallback;
}

export function safeId(value: unknown, fallback: string = randomUUID()): string {
  const text = String(value ?? "").trim();
  if (!text) return fallback;
  return /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(text) ? text : fallback;
}

export function normalizeTitle(value: string, fallback: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 120) : fallback;
}

export function parseJson(value: unknown, fallback: any): any {
  if (typeof value !== "string") return value ?? fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(extractText).filter(Boolean).join("\n");
  if (content && typeof content === "object") {
    const item = content as Json;
    if (typeof item.text === "string") return item.text;
    if (typeof item.content === "string") return item.content;
    if (item.content !== undefined) return extractText(item.content);
    if (item.output !== undefined) return extractText(item.output);
  }
  return "";
}

export function defaultRoot(ctx?: any): string {
  const env = getEnv(ctx);
  if (process.platform === "win32") return path.join(env.APPDATA ?? path.join(getHome(ctx), "AppData", "Roaming"), "alma");
  if (process.platform === "darwin") return path.join(getHome(ctx), "Library", "Application Support", "alma");
  return path.join(env.XDG_CONFIG_HOME ?? path.join(getHome(ctx), ".config"), "alma");
}

export function queryRoot(query: any, ctx?: any): string {
  const candidate = query?.filters?.root ?? query?.root ?? query?.filters?.storageRoot;
  return candidate ? pathRefToNative(candidate, ctx) : defaultRoot(ctx);
}

export function journalPathFor(root: string, operationId: string): string {
  return path.join(root, ".harnessbridge", "operations", `${safeId(operationId)}.json`);
}

export function manifestPathFor(root: string, operationId: string): string {
  return path.join(root, ".harnessbridge", "manifests", `${safeId(operationId)}.json`);
}

export function stagingPathFor(root: string, operationId: string): string {
  return path.join(root, ".harnessbridge", "staging", `${safeId(operationId)}.json`);
}

export async function readSourceFile(filePath: string): Promise<{ bytes: Buffer; stat: Awaited<ReturnType<typeof fs.stat>> }> {
  const before = await fs.stat(filePath);
  const bytes = await fs.readFile(filePath);
  const after = await fs.stat(filePath);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new AdapterError("SOURCE_CHANGED", `Source changed while reading: ${filePath}`);
  return { bytes, stat: after };
}

export async function atomicStage(finalPath: string, data: string | Buffer): Promise<{ tempPath: string; sha256: string; size: number }> {
  await fs.mkdir(path.dirname(finalPath), { recursive: true });
  const tempPath = path.join(path.dirname(finalPath), `.${path.basename(finalPath)}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await fs.open(tempPath, "wx");
  try { await handle.writeFile(data); await handle.sync().catch((error) => { if ((error as NodeJS.ErrnoException).code !== "ERR_ACCESS_DENIED" && !/fsync API is disabled/i.test(String(error))) throw error; }); } finally { await handle.close(); }
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  return { tempPath, sha256: sha256(buffer), size: buffer.length };
}

export async function atomicWriteFile(finalPath: string, data: string | Buffer, overwrite = true): Promise<{ sha256: string; size: number }> {
  const staged = await atomicStage(finalPath, data);
  try {
    if (!overwrite && await pathExists(finalPath)) throw new AdapterError("TARGET_WRITE_CONFLICT", `Target already exists: ${finalPath}`);
    await fs.rename(staged.tempPath, finalPath);
    return { sha256: staged.sha256, size: staged.size };
  } catch (error) {
    await fs.rm(staged.tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readJsonFile<T = Json>(filePath: string): Promise<T> {
  return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
}

export async function writeJsonAtomic(filePath: string, value: unknown, overwrite = true): Promise<{ sha256: string; size: number }> {
  return atomicWriteFile(filePath, JSON.stringify(value, null, 2) + "\n", overwrite);
}
