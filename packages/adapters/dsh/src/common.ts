import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Degradation, PathRef } from "@harnessbridge/protocol";

export type { Degradation, PathRef } from "@harnessbridge/protocol";
export type Json = Record<string, any>;

export class AdapterError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AdapterError";
  }
}

export function operationSignal(ctx: any, signal?: AbortSignal): AbortSignal | undefined {
  const contextSignal = ctx?.signal as AbortSignal | undefined;
  if (signal && contextSignal && signal !== contextSignal) return AbortSignal.any([signal, contextSignal]);
  return signal ?? contextSignal;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new AdapterError("OPERATION_CANCELLED", "Operation cancelled", {
      reason: signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted"),
    });
  }
}

export async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (!signal) return new Promise<void>((resolve) => setTimeout(resolve, ms));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new AdapterError("OPERATION_CANCELLED", "Operation cancelled", {
        reason: signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted"),
      }));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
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

export async function assertWithinRoot(root: string | PathRef, candidate: string | PathRef, ctx?: any): Promise<string> {
  const rootNative = path.resolve(pathRefToNative(root, ctx));
  const candidateNative = path.resolve(pathRefToNative(candidate, ctx));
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
    throw new AdapterError("PERMISSION_DENIED", `Path escapes allowed root: ${candidateNative}`, {
      root: base,
      candidate: value,
    });
  }
  return candidateNative;
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const workerCount = Math.min(items.length, Math.max(1, Math.floor(concurrency) || 1));
  let nextIndex = 0;
  let stopped = false;
  const worker = async (): Promise<void> => {
    while (!stopped) {
      throwIfAborted(signal);
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        results[index] = await mapper(items[index], index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export async function walkFiles(root: string, accept: (name: string, fullPath: string) => boolean, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  const pending: Array<{ directory: string; depth: number }> = [{ directory: root, depth: 0 }];
  while (pending.length > 0) {
    throwIfAborted(signal);
    const batch = pending.splice(0, 8);
    await mapConcurrent(batch, batch.length, async ({ directory, depth }) => {
      if (depth > 32) return;
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        throwIfAborted(signal);
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) pending.push({ directory: full, depth: depth + 1 });
        else if (entry.isFile() && accept(entry.name, full)) out.push(full);
      }
    }, signal);
  }
  out.sort();
  return out;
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

export function parseJsonLines(text: string, sourcePath: string): { records: Json[]; degradations: Degradation[] } {
  const records: Json[] = [];
  const degradations: Degradation[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) records.push(value);
      else degradations.push(makeDegradation(`${sourcePath}:${index + 1}`, "JSONL record is not an object"));
    } catch (error) {
      degradations.push(
        makeDegradation(`${sourcePath}:${index + 1}`, "Malformed JSONL record", 1, "skip", "warning", undefined, {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  return { records, degradations };
}

export async function readSourceFile(filePath: string, signal?: AbortSignal): Promise<{ bytes: Buffer; text: string; stat: Awaited<ReturnType<typeof fs.stat>> }> {
  throwIfAborted(signal);
  const before = await fs.stat(filePath);
  const bytes = await fs.readFile(filePath);
  throwIfAborted(signal);
  const after = await fs.stat(filePath);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new AdapterError("SOURCE_CHANGED", `Source changed while reading: ${filePath}`, {
      before: { size: before.size, mtime: before.mtimeMs },
      after: { size: after.size, mtime: after.mtimeMs },
    });
  }
  return { bytes, text: bytes.toString("utf8"), stat: after };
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
  return { tempPath, sha256: sha256(buffer), size: buffer.length };
}

export async function atomicPublish(tempPath: string, finalPath: string, overwrite: boolean): Promise<void> {
  if (!overwrite && (await pathExists(finalPath))) {
    throw new AdapterError("TARGET_WRITE_CONFLICT", `Target already exists: ${finalPath}`, { target: finalPath });
  }
  await fs.rename(tempPath, finalPath);
}

export async function atomicWriteFile(finalPath: string, data: string | Buffer, overwrite = true, signal?: AbortSignal): Promise<{ sha256: string; size: number }> {
  const staged = await atomicStage(finalPath, data, signal);
  try {
    throwIfAborted(signal);
    await atomicPublish(staged.tempPath, finalPath, overwrite);
    throwIfAborted(signal);
    return { sha256: staged.sha256, size: staged.size };
  } catch (error) {
    await fs.rm(staged.tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface FileBackup {
  path: string;
  sha256: string;
  size: number;
}

export async function backupFile(sourcePath: string, backupPath: string, signal?: AbortSignal): Promise<FileBackup | undefined> {
  throwIfAborted(signal);
  if (!(await pathExists(sourcePath))) return undefined;
  const stat = await fs.stat(sourcePath);
  if (!stat.isFile()) throw new AdapterError("INVALID_TARGET", `Backup source is not a file: ${sourcePath}`);
  const bytes = await fs.readFile(sourcePath);
  throwIfAborted(signal);
  const digest = sha256(bytes);
  await fs.mkdir(path.dirname(backupPath), { recursive: true });
  await fs.copyFile(sourcePath, backupPath);
  throwIfAborted(signal);
  const copied = await fs.readFile(backupPath);
  if (sha256(copied) !== digest) {
    throw new AdapterError("BACKUP_FAILED", `Backup verification failed: ${sourcePath}`, { backupPath });
  }
  return { path: backupPath, sha256: digest, size: bytes.length };
}

export async function restoreFileBackup(targetPath: string, backup: FileBackup | undefined, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (!backup) {
    await fs.rm(targetPath, { force: true });
    return;
  }
  const bytes = await fs.readFile(backup.path);
  if (sha256(bytes) !== backup.sha256) {
    throw new AdapterError("ROLLBACK_FAILED", `Backup hash mismatch: ${backup.path}`, { backupPath: backup.path });
  }
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.copyFile(backup.path, targetPath);
  throwIfAborted(signal);
  const restored = await fs.readFile(targetPath);
  if (sha256(restored) !== backup.sha256) {
    throw new AdapterError("ROLLBACK_FAILED", `Restored file hash mismatch: ${targetPath}`);
  }
}

export async function removeFileIfExists(filePath: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await fs.rm(filePath, { force: true });
}

export async function rollbackFileJournal(journalPath: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const journal = await readJsonFile<Json>(journalPath, signal);
  if (journal.state === "ROLLED_BACK") return;
  if (journal.state === "COMMITTED" && journal.backupDeleted === true && journal.targetExisted === true) {
    throw new AdapterError("ROLLBACK_NOT_SAFE", "Verified overwrite backup was already cleaned", {
      journalPath,
      targetPath: journal.targetPath,
    });
  }
  const restoredBackups: string[] = [];
  if (journal.targetBackup) {
    await restoreFileBackup(String(journal.targetPath), journal.targetBackup as FileBackup, signal);
    restoredBackups.push(journal.targetBackup.path);
  } else if (journal.targetExisted === false || journal.state === "COMMITTED") {
    await removeFileIfExists(String(journal.targetPath), signal);
  } else if (journal.targetExisted === true) {
    throw new AdapterError("ROLLBACK_NOT_SAFE", "Target existed but no verified backup is available", { journalPath });
  }
  if (journal.manifestBackup) {
    await restoreFileBackup(String(journal.manifestPath), journal.manifestBackup as FileBackup, signal);
    restoredBackups.push(journal.manifestBackup.path);
  } else if (journal.manifestExisted === false || journal.state === "COMMITTED") {
    await removeFileIfExists(String(journal.manifestPath), signal);
  } else if (journal.manifestExisted === true) {
    throw new AdapterError("ROLLBACK_NOT_SAFE", "Manifest existed but no verified backup is available", { journalPath });
  }
  for (const staged of [journal.stagedPath, journal.stagedManifestPath, journal.finalManifestPath]) {
    if (typeof staged === "string" && staged) await removeFileIfExists(staged, signal);
  }
  for (const backupPath of restoredBackups) await removeFileIfExists(backupPath, signal);
  journal.state = "ROLLED_BACK";
  journal.rolledBackAt = new Date().toISOString();
  journal.updatedAt = journal.rolledBackAt;
  await writeJsonAtomic(journalPath, journal, true, signal);
}

export function safeId(value: unknown, fallback: string = randomUUID()): string {
  const text = String(value ?? "").trim();
  if (!text) return fallback;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(text)) return fallback;
  return text;
}

export function isoFromUnknown(value: unknown, fallback = new Date().toISOString()): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
    return new Date(milliseconds).toISOString();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallback;
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (!block || typeof block !== "object") return "";
      const item = block as Json;
      if (typeof item.text === "string") return item.text;
      if (typeof item.content === "string") return item.content;
      if (Array.isArray(item.content)) return extractText(item.content);
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export function parseArguments(value: unknown): unknown {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function normalizeTitle(value: string, fallback: string): string {
  const text = value
    .replace(/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi, "")
    .replace(/<(?:environment_context|permission|command-name|command-message|command-args)\b[^>]*>[\s\S]*?<\/(?:environment_context|permission|command-name|command-message|command-args)>/gi, "")
    .replace(/^The (?:approval policy|sandbox mode|permission preset) changed\b.*$/gim, "")
    .replace(/^Your parent agent id is\b.*$/gim, "")
    .replace(/^Before you finish, send your result to that agent\b.*$/gim, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return fallback;
  const chars = Array.from(text);
  if (chars.length <= 120) return text;
  return `${chars.slice(0, 119).join("").trimEnd()}…`;
}

export function defaultRoot(ctx: any, subdir: string): string {
  const env = getEnv(ctx);
  return path.join(getHome(ctx), subdir);
}

export function queryRoot(query: any, ctx: any, subdir: string): string {
  const candidate = query?.filters?.root ?? query?.root ?? query?.filters?.storageRoot;
  return candidate ? pathRefToNative(candidate, ctx) : defaultRoot(ctx, subdir);
}

export function sourceRefFromPath(pluginId: string, nativeId: string, filePath: string, root: string) {
  return {
    pluginId,
    nativeId,
    path: toPathRef(filePath),
    metadata: { root: toPathRef(root), filePath },
  };
}

export function planHashFor(plan: unknown): string {
  return contentHash(plan);
}

export function journalPathFor(targetRoot: string, operationId: string): string {
  return path.join(targetRoot, ".harnessbridge", "operations", `${safeId(operationId)}.json`);
}

export function manifestPathFor(targetPath: string): string {
  return `${targetPath}.harnessbridge.manifest.json`;
}

export async function assertSourceUnchanged(plan: any, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const candidate = plan?.source?.path ?? plan?.extensions?.sourceFilePath;
  if (!candidate) return;
  const nativePath = pathRefToNative(candidate);
  if (!(await pathExists(nativePath))) return;
  const stat = await fs.stat(nativePath);
  if (!stat.isFile()) return;
  const expected = plan?.extensions?.sourceRevisionHash;
  if (!expected) return;
  const actual = sha256(await fs.readFile(nativePath));
  throwIfAborted(signal);
  if (actual !== expected) {
    throw new AdapterError("SOURCE_CHANGED", `Source fingerprint changed: ${nativePath}`, { expected, actual });
  }
}

export async function readJsonFile<T = Json>(filePath: string, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  const text = await fs.readFile(filePath, "utf8");
  throwIfAborted(signal);
  return JSON.parse(text) as T;
}

export async function writeJsonAtomic(filePath: string, value: unknown, overwrite = true, signal?: AbortSignal): Promise<{ sha256: string; size: number }> {
  return atomicWriteFile(filePath, JSON.stringify(value, null, 2) + "\n", overwrite, signal);
}
