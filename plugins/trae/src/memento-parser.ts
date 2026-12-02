import { promises as fs } from "node:fs";
import path from "node:path";
import type { Degradation, IREntry, SessionQuery } from "@harnessbridge/protocol";
import {
  isDirectory,
  isFile,
  isoTimestamp,
  makeDegradation,
  normalizeTitle,
  openSqliteReadOnly,
  readJsonFile,
  safeJsonParse,
  timestampMs,
} from "./common.js";
import type { TraeRoot } from "./discovery.js";

const STORAGE_KEY_PATTERN = /^memento\/icube-ai-(?:agent|ng-chat)-storage(?:-|$)/;
const INPUT_HISTORY_KEY = "icube-ai-agent-storage-input-history";

export interface MementoMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text?: string;
  reasoning?: string;
  createdAt?: string;
  model?: string;
  nativeType?: string;
}

export interface MementoSession {
  nativeId: string;
  title: string;
  createdAt: string;
  updatedAt?: string;
  messages: MementoMessage[];
  hasMore: boolean;
  dbPath: string;
  storageKey: string;
  workspaceStorageId: string;
  workspaceFolder?: string;
  inputHistoryCount: number;
  product: "trae-cn" | "trae";
  root: string;
}

export interface MementoScanResult {
  sessions: MementoSession[];
  degradations: Degradation[];
}

function queryText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") parts.push(item);
    else if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      for (const key of ["text", "text_content", "content", "inputText"]) {
        if (typeof record[key] === "string") {
          parts.push(record[key] as string);
          break;
        }
      }
    }
  }
  return parts.join("").trim();
}

function messageRole(value: unknown): MementoMessage["role"] | undefined {
  return value === "user" || value === "assistant" || value === "system" ? value : undefined;
}

function parseMessages(value: unknown): MementoMessage[] {
  if (!Array.isArray(value)) return [];
  const messages: MementoMessage[] = [];
  value.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const record = item as Record<string, unknown>;
    const role = messageRole(record.role);
    if (!role || record.status === "deleted") return;
    const text = queryText(record.content) || queryText(record.parsedQuery);
    const reasoningValue = record.reasoningContent ?? record.reasoning ?? record.thought;
    const reasoning = typeof reasoningValue === "string" ? reasoningValue.trim() : "";
    if (!text && !reasoning) return;
    const modelInfo = record.modelInfo && typeof record.modelInfo === "object" ? record.modelInfo as Record<string, unknown> : undefined;
    messages.push({
      id: typeof record.id === "string" ? record.id : typeof record.messageId === "string" ? record.messageId : `${role}-${index}`,
      role,
      ...(text ? { text } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(record.createdAt !== undefined || record.timestamp !== undefined
        ? { createdAt: isoTimestamp(record.createdAt ?? record.timestamp) }
        : {}),
      ...(typeof modelInfo?.display_model_name === "string" ? { model: modelInfo.display_model_name } : {}),
      ...(typeof record.type === "string" ? { nativeType: record.type } : {}),
    });
  });
  return messages;
}

async function workspaceFolder(dbPath: string): Promise<string | undefined> {
  const value = await readJsonFile<any>(path.join(path.dirname(dbPath), "workspace.json"));
  const folder = value?.folder ?? value?.workspace;
  if (typeof folder !== "string") return undefined;
  if (!folder.startsWith("file:")) return folder;
  try {
    const { fileURLToPath } = await import("node:url");
    return fileURLToPath(folder);
  } catch {
    return folder;
  }
}

function inputHistoryCount(db: any): number {
  try {
    const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(INPUT_HISTORY_KEY) as { value?: unknown } | undefined;
    const value = safeJsonParse(row?.value);
    return Array.isArray(value) ? value.length : 0;
  } catch {
    return 0;
  }
}

function parseStorage(options: {
  root: TraeRoot;
  dbPath: string;
  storageKey: string;
  value: unknown;
  fallbackTime: number;
  query?: SessionQuery;
}): MementoSession[] {
  const { root, dbPath, storageKey, value, fallbackTime, query } = options;
  if (!value || typeof value !== "object" || !Array.isArray((value as Record<string, unknown>).list)) return [];
  const workspaceStorageId = path.basename(path.dirname(dbPath));
  const sessions: MementoSession[] = [];
  for (const item of (value as Record<string, unknown>).list as unknown[]) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.sessionId !== "string" || !record.sessionId) continue;
    const messages = parseMessages(record.messages);
    const created = timestampMs(record.createdAt) ?? fallbackTime;
    const updated = timestampMs(record.updatedAt) ?? Math.max(created, ...messages.map((message) => timestampMs(message.createdAt) ?? 0));
    const title = normalizeTitle(record.title ?? record.name);
    const hasMore = record.hasMore === true;
    const session: MementoSession = {
      nativeId: record.sessionId,
      title,
      createdAt: isoTimestamp(created),
      updatedAt: isoTimestamp(updated),
      messages,
      hasMore,
      dbPath,
      storageKey,
      workspaceStorageId,
      inputHistoryCount: 0,
      product: root.product,
      root: root.productDataPath,
    };
    if (query?.search && !`${title}\n${messages.map((message) => message.text ?? "").join("\n")}`.toLowerCase().includes(query.search.toLowerCase())) continue;
    if (query?.projectId && query.projectId !== workspaceStorageId) continue;
    if (query?.since && Date.parse(session.createdAt) < Date.parse(query.since)) continue;
    if (query?.until && Date.parse(session.createdAt) > Date.parse(query.until)) continue;
    sessions.push(session);
  }
  return sessions;
}

async function scanDatabase(options: {
  root: TraeRoot;
  dbPath: string;
  query?: SessionQuery;
  signal?: AbortSignal;
}): Promise<MementoScanResult> {
  const { root, dbPath, query, signal } = options;
  const sessions: MementoSession[] = [];
  const degradations: Degradation[] = [];
  signal?.throwIfAborted();
  if (!await isFile(dbPath)) return { sessions, degradations };
  let db: any;
  try {
    db = openSqliteReadOnly(dbPath);
    const rows = db.prepare(
      "SELECT key, value FROM ItemTable WHERE key LIKE 'memento/icube-ai-agent-storage%' OR key LIKE 'memento/icube-ai-ng-chat-storage%' ORDER BY key",
    ).all() as Array<{ key: string; value: unknown }>;
    const stat = await fs.stat(dbPath);
    const historyCount = inputHistoryCount(db);
    const folder = await workspaceFolder(dbPath);
    for (const row of rows) {
      if (!STORAGE_KEY_PATTERN.test(row.key)) continue;
      const parsed = parseStorage({ root, dbPath, storageKey: row.key, value: safeJsonParse(row.value), fallbackTime: stat.mtimeMs, query });
      for (const session of parsed) {
        session.inputHistoryCount = historyCount;
        if (folder) session.workspaceFolder = folder;
        sessions.push(session);
      }
    }
  } catch (error) {
    degradations.push(makeDegradation(
      dbPath,
      `Unable to read TRAE memento database: ${error instanceof Error ? error.message : String(error)}`,
      1,
      "skip",
      "warning",
      "read",
    ));
  } finally {
    db?.close();
  }
  return { sessions, degradations };
}

export async function scanMementoSessions(
  roots: TraeRoot[],
  query?: SessionQuery,
  ctx?: any,
): Promise<MementoScanResult> {
  const sessions: MementoSession[] = [];
  const degradations: Degradation[] = [];
  for (const root of roots) {
    const files: string[] = [];
    const globalDb = path.join(root.globalStoragePath, "state.vscdb");
    if (await isFile(globalDb)) files.push(globalDb);
    if (await isDirectory(root.workspaceStoragePath)) {
      const entries = await fs.readdir(root.workspaceStoragePath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dbPath = path.join(root.workspaceStoragePath, entry.name, "state.vscdb");
        if (await isFile(dbPath)) files.push(dbPath);
      }
    }
    for (const dbPath of files) {
      const result = await scanDatabase({ root, dbPath, query, signal: ctx?.signal });
      sessions.push(...result.sessions);
      degradations.push(...result.degradations);
    }
  }
  return { sessions, degradations };
}

export async function readMementoSession(
  dbPath: string,
  storageKey: string,
  nativeId: string,
  root: TraeRoot,
  ctx?: any,
): Promise<MementoSession | null> {
  ctx?.signal?.throwIfAborted();
  let db: any;
  try {
    db = openSqliteReadOnly(dbPath);
    const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(storageKey) as { value?: unknown } | undefined;
    const stat = await fs.stat(dbPath);
    const parsed = parseStorage({ root, dbPath, storageKey, value: safeJsonParse(row?.value), fallbackTime: stat.mtimeMs });
    const session = parsed.find((item) => item.nativeId === nativeId) ?? null;
    if (session) {
      session.inputHistoryCount = inputHistoryCount(db);
      session.workspaceFolder = await workspaceFolder(dbPath);
    }
    return session;
  } finally {
    db?.close();
  }
}

export function mementoEntries(session: MementoSession): IREntry[] {
  return session.messages.map((message, index) => ({
    id: message.id || `${session.nativeId}:${index}`,
    seq: index,
    role: message.role,
    blocks: [
      ...(message.reasoning ? [{ type: "reasoning" as const, text: message.reasoning, visibility: "plaintext" as const }] : []),
      ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
    ],
    ...(message.createdAt ? { createdAt: message.createdAt } : {}),
    ...(message.model ? { model: message.model } : {}),
    source: { nativeType: message.nativeType ?? "memento" },
  }));
}
