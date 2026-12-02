import { statSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { SessionQuery } from "@harnessbridge/protocol";
import {
  asJson,
  crossPlatformBasename,
  getEnv,
  getHome,
  isFile,
  openSqliteReadOnly,
  pathFromUnknown,
  pathRefToNative,
  readJsonFile,
  safeJsonParse,
  sqliteColumns,
  sqliteTables,
  throwIfAborted,
  toPathRef,
  type Json,
} from "./common.js";

export interface CursorLocation {
  userRoot: string;
  dbPath: string;
  workspaceRoot: string;
}

export interface CursorHeaderRow {
  composerId: string;
  workspaceId?: string;
  createdAt?: number;
  lastUpdatedAt?: number;
  isArchived?: number;
  isSubagent?: number;
  recency?: number;
  checkpointAt?: number;
  subagentTypeName?: string;
  value?: string;
}

export interface CursorSessionRecord {
  nativeId: string;
  header?: CursorHeaderRow;
  headerValue: Json;
  headerRaw: string;
  composer: Json;
  composerRaw: string;
  orphan: boolean;
}

export interface CursorOrderedRefs {
  refs: string[];
  source: "fullConversationHeadersOnly" | "composerConvHeaders" | "bubbleId-prefix-fallback";
  headerLog?: Json;
}

export interface CursorBubbleRecord {
  bubbleId: string;
  bubble: Json;
  raw: string;
  bytes: number;
  header?: Json;
}

function defaultUserRoot(ctx?: any): string {
  const env = getEnv(ctx);
  if (process.platform === "win32") {
    const appData = env.APPDATA ?? path.join(getHome(ctx), "AppData", "Roaming");
    return path.join(appData, "Cursor", "User");
  }
  if (process.platform === "darwin") return path.join(getHome(ctx), "Library", "Application Support", "Cursor", "User");
  return path.join(env.XDG_CONFIG_HOME ?? path.join(getHome(ctx), ".config"), "Cursor", "User");
}

function userRootFromCandidate(candidate: string): string {
  const resolved = path.resolve(candidate);
  if (path.basename(resolved).toLowerCase() === "state.vscdb") {
    const parent = path.dirname(resolved);
    if (path.basename(parent).toLowerCase() === "globalstorage") return path.dirname(parent);
    if (path.basename(path.dirname(parent)).toLowerCase() === "workspacestorage") return path.dirname(path.dirname(parent));
    return path.dirname(parent);
  }
  const base = path.basename(resolved).toLowerCase();
  if (base === "globalstorage" || base === "workspacestorage") return path.dirname(resolved);
  return resolved;
}

export function resolveCursorLocation(ctx?: any, override?: unknown): CursorLocation {
  const env = getEnv(ctx);
  const explicit = override ?? env.CURSOR_USER_DIR ?? env.CURSOR_STORE_ROOT;
  const candidate = explicit ? pathRefToNative(explicit as any, ctx) : defaultUserRoot(ctx);
  const userRoot = userRootFromCandidate(candidate);
  return {
    userRoot,
    dbPath: path.join(userRoot, "globalStorage", "state.vscdb"),
    workspaceRoot: path.join(userRoot, "workspaceStorage"),
  };
}

function installAppRoots(ctx?: any): string[] {
  const env = getEnv(ctx);
  const roots: string[] = [];
  const add = (value: string | undefined) => {
    if (!value?.trim()) return;
    const resolved = path.resolve(value.trim());
    roots.push(resolved);
    roots.push(path.join(resolved, "resources", "app"));
  };
  add(env.CURSOR_INSTALL_DIR);
  if (env.CURSOR_EXECUTABLE) {
    const executableDir = path.dirname(path.resolve(env.CURSOR_EXECUTABLE));
    roots.push(executableDir);
    roots.push(path.join(executableDir, "..", "resources", "app"));
    roots.push(path.join(executableDir, "..", "..", "Resources", "app"));
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const entry of pathValue.split(path.delimiter)) {
    const clean = entry.trim().replace(/^"|"$/g, "");
    if (!clean) continue;
    roots.push(path.join(clean, "Cursor.exe"));
    roots.push(path.join(clean, "cursor"));
  }
  if (process.platform === "win32") {
    if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, "Programs", "Cursor", "resources", "app"));
    if (env.ProgramFiles) roots.push(path.join(env.ProgramFiles, "Cursor", "resources", "app"));
    roots.push("C:\\Program Files\\Cursor\\resources\\app");
  } else if (process.platform === "darwin") {
    roots.push("/Applications/Cursor.app/Contents/Resources/app");
  } else {
    roots.push("/usr/share/cursor/resources/app");
    roots.push("/opt/Cursor/resources/app");
  }
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

export async function detectCursorVersion(ctx?: any): Promise<string | undefined> {
  const env = getEnv(ctx);
  if (env.CURSOR_VERSION?.trim()) return env.CURSOR_VERSION.trim();
  for (const root of installAppRoots(ctx)) {
    for (const name of ["product.json", "package.json"]) {
      const value = await readJsonFile<Json>(path.join(root, name));
      const version = typeof value?.version === "string" ? value.version.trim() : "";
      if (version) return version;
    }
  }
  return undefined;
}

export function detectCursorVersionFromDatabase(location: CursorLocation): string | undefined {
  if (!isFileSync(location.dbPath)) return undefined;
  let db: any;
  try {
    db = openSqliteReadOnly(location.dbPath);
    if (!sqliteTables(db).has("ItemTable")) return undefined;
    const rows = db.prepare("SELECT key, value FROM ItemTable WHERE key IN ('cursor.startupMetrics.lastVersion', 'releaseNotes/lastVersion')").all();
    for (const key of ["cursor.startupMetrics.lastVersion", "releaseNotes/lastVersion"]) {
      const row = rows.find((item: any) => item.key === key);
      if (!row) continue;
      const value = typeof row.value === "string" ? row.value : Buffer.from(row.value).toString("utf8");
      const match = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.exec(value.trim());
      if (match) return match[0];
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

export function workspaceIdFromRecord(record: CursorSessionRecord): string | undefined {
  const headerValue = record.headerValue;
  const composer = record.composer;
  const candidates = [
    record.header?.workspaceId,
    headerValue.workspaceIdentifier?.id,
    headerValue.agentLocation?.environment?.id,
    composer.workspaceIdentifier?.id,
  ];
  return candidates.find((value): value is string => typeof value === "string" && value.length > 0);
}

export function workspacePathFromRecord(record: CursorSessionRecord): { path?: string; evidence: string[] } {
  const evidence: string[] = [];
  const candidates: Array<[string, unknown]> = [
    ["composerHeaders.value.agentLocation.environment.uri", record.headerValue.agentLocation?.environment?.uri],
    ["composerHeaders.value.workspaceIdentifier.uri", record.headerValue.workspaceIdentifier?.uri],
    ["composerData.workspaceIdentifier.uri", record.composer.workspaceIdentifier?.uri],
    ["composerHeaders.value.agentLocation.environment.fsPath", record.headerValue.agentLocation?.environment?.fsPath],
  ];
  for (const [source, value] of candidates) {
    const nativePath = pathFromUnknown(value);
    if (nativePath) {
      evidence.push(source);
      return { path: nativePath, evidence };
    }
  }
  return { evidence };
}

export async function readWorkspaceMapping(location: CursorLocation, workspaceId?: string): Promise<{ path?: string; evidence?: string }> {
  if (!workspaceId || !/^[A-Za-z0-9._-]+$/.test(workspaceId)) return {};
  const workspaceJson = path.join(location.workspaceRoot, workspaceId, "workspace.json");
  if (!(await isFile(workspaceJson))) return {};
  const value = await readJsonFile<Json>(workspaceJson);
  const nativePath = pathFromUnknown(value?.folder);
  return nativePath ? { path: nativePath, evidence: `workspaceStorage/${workspaceId}/workspace.json` } : {};
}

export function openCursorDatabase(location: CursorLocation): any {
  if (!isFileSync(location.dbPath)) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Cursor global state.vscdb was not found", {
      details: { dbPath: location.dbPath },
    });
  }
  let db: any;
  try {
    db = openSqliteReadOnly(location.dbPath);
  } catch (error) {
    throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Cursor global state.vscdb could not be opened read-only", {
      retryable: true,
      cause: error,
      details: { dbPath: location.dbPath },
    });
  }
  const tables = sqliteTables(db);
  const missingTables = ["composerHeaders", "cursorDiskKV"].filter((table) => !tables.has(table));
  const headerColumns = tables.has("composerHeaders") ? sqliteColumns(db, "composerHeaders") : new Set<string>();
  const kvColumns = tables.has("cursorDiskKV") ? sqliteColumns(db, "cursorDiskKV") : new Set<string>();
  const missingColumns = [
    ...["composerId", "value"].filter((column) => !headerColumns.has(column)).map((column) => `composerHeaders.${column}`),
    ...["key", "value"].filter((column) => !kvColumns.has(column)).map((column) => `cursorDiskKV.${column}`),
  ];
  if (missingTables.length || missingColumns.length) {
    db.close();
    throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Cursor state.vscdb does not match the supported Composer schema", {
      details: { missingTables, missingColumns, dbPath: location.dbPath },
    });
  }
  return db;
}

function isFileSync(value: string): boolean {
  try {
    return statSync(value).isFile();
  } catch {
    return false;
  }
}

export function withCursorReadTransaction<T>(db: any, callback: () => T): T {
  db.exec("BEGIN");
  try {
    const result = callback();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The original error remains authoritative.
    }
    throw error;
  }
}

function rowToRecord(row: any): CursorSessionRecord {
  const nativeId = String(row.composerId ?? "");
  const headerRaw = typeof row.headerValue === "string" ? row.headerValue : "";
  const composerRaw = typeof row.composerValue === "string" ? row.composerValue : "";
  return {
    nativeId,
    header: row.composerId
      ? {
          composerId: nativeId,
          workspaceId: row.workspaceId ?? undefined,
          createdAt: row.createdAt ?? undefined,
          lastUpdatedAt: row.lastUpdatedAt ?? undefined,
          isArchived: row.isArchived ?? undefined,
          isSubagent: row.isSubagent ?? undefined,
          recency: row.recency ?? undefined,
          checkpointAt: row.checkpointAt ?? undefined,
          subagentTypeName: row.subagentTypeName ?? undefined,
          value: headerRaw,
        }
      : undefined,
    headerValue: asJson(headerRaw),
    headerRaw,
    composer: asJson(composerRaw),
    composerRaw,
    orphan: !row.composerId,
  };
}

export function listCursorRecords(db: any, query?: SessionQuery): CursorSessionRecord[] {
  const rows = db.prepare(`
    SELECT h.composerId, h.workspaceId, h.createdAt, h.lastUpdatedAt, h.isArchived,
           h.isSubagent, h.recency, h.checkpointAt, h.subagentTypeName,
           h.value AS headerValue, d.value AS composerValue
    FROM composerHeaders AS h
    LEFT JOIN cursorDiskKV AS d ON d.key = 'composerData:' || h.composerId
    ORDER BY COALESCE(h.recency, h.lastUpdatedAt, h.createdAt) DESC
    LIMIT 10000
  `).all();
  const records: CursorSessionRecord[] = [];
  for (const row of rows as any[]) {
    const record = rowToRecord(row);
    if (record.nativeId) records.push(record);
  }
  if (records.length > 0) return records;
  if (query?.filters?.includeOrphans === false) return [];
  const orphanRows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%' ORDER BY rowid LIMIT 10000").all();
  return orphanRows.map((row: any) => rowToRecord({ composerId: String(row.key).slice("composerData:".length), composerValue: row.value }));
}

export function getCursorRecord(db: any, nativeId: string): CursorSessionRecord {
  const header = db.prepare("SELECT * FROM composerHeaders WHERE composerId = ?").get(nativeId);
  const composer = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${nativeId}`);
  if (!composer) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Cursor composerData was not found", {
      details: { nativeId },
    });
  }
  return rowToRecord({
    composerId: nativeId,
    workspaceId: header?.workspaceId,
    createdAt: header?.createdAt,
    lastUpdatedAt: header?.lastUpdatedAt,
    isArchived: header?.isArchived,
    isSubagent: header?.isSubagent,
    recency: header?.recency,
    checkpointAt: header?.checkpointAt,
    subagentTypeName: header?.subagentTypeName,
    headerValue: header?.value,
    composerValue: composer.value,
  });
}

function bubbleIdFromUnknown(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Json;
  for (const key of ["bubbleId", "id", "serverBubbleId"]) {
    if (typeof record[key] === "string" && record[key].trim()) return record[key].trim();
  }
  return undefined;
}

export function readOrderedBubbleRefs(db: any, nativeId: string, composer: Json, maxEntries = 100_000): CursorOrderedRefs {
  const full = Array.isArray(composer.fullConversationHeadersOnly) ? composer.fullConversationHeadersOnly : [];
  const fullRefs = full.map(bubbleIdFromUnknown).filter((value): value is string => Boolean(value));
  if (fullRefs.length > 0) return { refs: [...new Set(fullRefs)], source: "fullConversationHeadersOnly", headerLog: asJson(composer.headerLog) };

  const chunkRows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE ? ORDER BY key").all(`composerConvHeaders:${nativeId}:%`);
  const chunkRefs: string[] = [];
  for (const row of chunkRows) {
    const parsed = safeJsonParse(row.value);
    if (!Array.isArray(parsed)) continue;
    for (const item of parsed) {
      const bubbleId = bubbleIdFromUnknown(item);
      if (!bubbleId) continue;
      chunkRefs.push(bubbleId);
    }
  }
  if (chunkRefs.length > 0) {
    if (chunkRefs.length > maxEntries) throw new PluginError(DomainCode.QUOTA_EXCEEDED, "Cursor conversation exceeds maxEntriesPerRead", { details: { nativeId, count: chunkRefs.length, maxEntries } });
    return { refs: [...new Set(chunkRefs)], source: "composerConvHeaders", headerLog: asJson(composer.headerLog) };
  }

  const prefix = `bubbleId:${nativeId}:`;
  const rows = db.prepare("SELECT key FROM cursorDiskKV WHERE key LIKE ? ORDER BY rowid LIMIT ?").all(prefix, maxEntries + 1);
  if (rows.length > maxEntries) throw new PluginError(DomainCode.QUOTA_EXCEEDED, "Cursor conversation exceeds maxEntriesPerRead", { details: { nativeId, count: rows.length, maxEntries } });
  const refs: string[] = [];
  for (const row of rows as any[]) {
    const value = String(row.key).slice(prefix.length);
    if (value) refs.push(value);
  }
  return {
    refs: [...new Set(refs)],
    source: "bubbleId-prefix-fallback",
    headerLog: asJson(composer.headerLog),
  };
}

export function readCursorBubble(db: any, nativeId: string, bubbleId: string, header?: Json): CursorBubbleRecord | undefined {
  const row = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`bubbleId:${nativeId}:${bubbleId}`);
  if (!row) return undefined;
  const raw = typeof row.value === "string" ? row.value : Buffer.from(row.value).toString("utf8");
  const parsed = safeJsonParse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return { bubbleId, bubble: parsed as Json, raw, bytes: Buffer.byteLength(raw, "utf8"), header };
}

export function readSchemaProfile(db: any): { composerSchemaVersion?: number; bubbleSchemaVersion?: number; composerCount: number; bubbleCount: number } {
  const composer = db.prepare("SELECT value FROM cursorDiskKV WHERE key LIKE 'composerData:%' LIMIT 1").get();
  const bubble = db.prepare("SELECT value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%' LIMIT 1").get();
  const composerValue = composer ? asJson(composer.value) : {};
  const bubbleValue = bubble ? asJson(bubble.value) : {};
  return {
    composerSchemaVersion: typeof composerValue._v === "number" ? composerValue._v : undefined,
    bubbleSchemaVersion: typeof bubbleValue._v === "number" ? bubbleValue._v : undefined,
    composerCount: Number(db.prepare("SELECT count(*) AS count FROM cursorDiskKV WHERE key LIKE 'composerData:%'").get().count),
    bubbleCount: Number(db.prepare("SELECT count(*) AS count FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'").get().count),
  };
}

export function summarizeRecordTimestamps(record: CursorSessionRecord): { createdAt: string; updatedAt: string } {
  const fallback = Date.now();
  const created = record.composer.createdAt ?? record.header?.createdAt ?? fallback;
  const updated = record.composer.lastUpdatedAt ?? record.headerValue.lastUpdatedAt ?? record.header?.lastUpdatedAt ?? created;
  return {
    createdAt: new Date(created < 10_000_000_000 ? created * 1000 : created).toISOString(),
    updatedAt: new Date(updated < 10_000_000_000 ? updated * 1000 : updated).toISOString(),
  };
}

export function recordDisplayName(record: CursorSessionRecord): string {
  return String(record.composer.name ?? record.headerValue.name ?? record.headerValue.subtitle ?? record.nativeId);
}

export function recordModel(record: CursorSessionRecord): string | undefined {
  const modelConfig = record.composer.modelConfig;
  if (typeof modelConfig?.modelName === "string") return modelConfig.modelName;
  if (Array.isArray(modelConfig?.selectedModels) && typeof modelConfig.selectedModels[0]?.modelId === "string") return modelConfig.selectedModels[0].modelId;
  return undefined;
}

export function recordMessageCount(record: CursorSessionRecord): number | undefined {
  const headerLog = asJson(record.composer.headerLog);
  if (typeof headerLog.count === "number") return headerLog.count;
  if (Array.isArray(record.composer.fullConversationHeadersOnly)) return record.composer.fullConversationHeadersOnly.length;
  return undefined;
}

export function recordLifecycle(record: CursorSessionRecord): "active" | "archived" | "deleted" {
  if (record.header?.isArchived || record.headerValue.isArchived || record.composer.isArchived) return "archived";
  if (record.headerValue.isDeleted || record.composer.isDeleted) return "deleted";
  return "active";
}

export function recordSessionKind(record: CursorSessionRecord): "main" | "fork" | "subagent" {
  if (record.header?.isSubagent || record.headerValue.isSubagent || record.composer.isSubagent || record.header?.subagentTypeName) return "subagent";
  if (record.headerValue.isBestOfNSubcomposer || record.composer.isBestOfNSubcomposer || record.composer.isBestOfNParent) return "fork";
  return "main";
}

export function recordTitle(record: CursorSessionRecord): string {
  const fallback = crossPlatformBasename(record.nativeId) || record.nativeId;
  const value = record.composer.name ?? record.headerValue.name ?? record.headerValue.subtitle ?? fallback;
  return String(value).replace(/\s+/g, " ").trim().slice(0, 160) || fallback;
}

export function pathRefForLocation(location: CursorLocation) {
  return toPathRef(location.dbPath);
}

export async function assertCursorAbort(signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await Promise.resolve();
}

export async function statCursorDatabase(location: CursorLocation): Promise<{ size: number; mtime: number }> {
  const stat = await fs.stat(location.dbPath);
  return { size: stat.size, mtime: stat.mtimeMs };
}
