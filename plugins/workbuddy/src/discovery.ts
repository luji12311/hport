import { promises as fs } from "node:fs";
import path from "node:path";
import type { PathRef } from "@harnessbridge/protocol";
import {
  getEnv,
  getHome,
  isDirectory,
  isFile,
  openSqliteReadOnly,
  pathRefToNative,
  readFilePrefix,
  sqliteTables,
  timestampMs,
  toPathRef,
  workbuddySlug,
} from "./common.js";

export interface WorkBuddyRoot {
  root: string;
  dbPath: string;
  projectsPath: string;
  product: "workbuddy" | "workbuddy-ai" | "codebuddy";
}

export interface TranscriptInspection {
  sessionId: string;
  title?: string;
  cwd?: string;
  createdAt?: number;
  updatedAt?: number;
  messageCount: number;
  hasContent: boolean;
  importedFrom?: string;
  importSourceKey?: string;
}

function productFor(root: string): WorkBuddyRoot["product"] {
  const name = path.basename(root).toLowerCase();
  if (name.includes("workbuddy-ai")) return "workbuddy-ai";
  if (name.includes("codebuddy")) return "codebuddy";
  return "workbuddy";
}

function normalizeRoot(input: string, ctx?: any): string {
  const expanded = input.startsWith("~/") || input.startsWith("~\\") ? path.join(getHome(ctx), input.slice(2)) : input;
  const resolved = path.resolve(expanded);
  if (path.basename(resolved).toLowerCase() === "workbuddy.db") return path.dirname(resolved);
  if (path.basename(resolved).toLowerCase() === "projects") return path.dirname(resolved);
  return resolved;
}

function defaultCandidates(ctx?: any): string[] {
  const home = getHome(ctx);
  return [
    path.join(home, ".workbuddy"),
    path.join(home, ".workbuddy-ai"),
    path.join(home, ".codebuddy"),
  ];
}

export async function discoverWorkBuddyRoots(ctx?: any, override?: string): Promise<WorkBuddyRoot[]> {
  const env = getEnv(ctx);
  const requested = override?.trim() || env.WORKBUDDY_CONFIG_DIR?.trim() || env.CODEBUDDY_CONFIG_DIR?.trim() || env.WORKBUDDY_ROOT?.trim();
  const candidates = requested ? [requested] : defaultCandidates(ctx);
  const roots: WorkBuddyRoot[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const root = normalizeRoot(candidate, ctx);
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    if (seen.has(key)) continue;
    seen.add(key);
    const dbPath = path.join(root, "workbuddy.db");
    const projectsPath = path.join(root, "projects");
    const rootExists = await isDirectory(root);
    if (!rootExists && !(await isFile(dbPath)) && !(await isDirectory(projectsPath))) continue;
    roots.push({ root, dbPath, projectsPath, product: productFor(root) });
  }
  return roots;
}

export async function findWorkBuddyExecutables(ctx?: any): Promise<string[]> {
  const env = getEnv(ctx);
  const home = getHome(ctx);
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const programs = env.ProgramFiles || "C:\\Program Files";
  const candidates = [
    env.WORKBUDDY_INSTALL_DIR?.trim(),
    env.WORKBUDDY_EXECUTABLE?.trim(),
    path.join(local, "Programs", "WorkBuddy", "WorkBuddy.exe"),
    path.join(local, "Programs", "WorkBuddy AI", "WorkBuddy.exe"),
    path.join(programs, "WorkBuddy", "WorkBuddy.exe"),
  ].filter((value): value is string => Boolean(value));
  const found: string[] = [];
  for (const candidate of candidates) {
    const executable = path.basename(candidate).toLowerCase().endsWith(".exe") ? candidate : path.join(candidate, "WorkBuddy.exe");
    if (await isFile(executable)) found.push(path.resolve(executable));
  }
  return [...new Set(found)];
}

export function openRootDatabase(root: WorkBuddyRoot): any | null {
  try {
    const db = openSqliteReadOnly(root.dbPath);
    if (!sqliteTables(db).has("sessions")) {
      db.close();
      return null;
    }
    return db;
  } catch {
    return null;
  }
}

export async function readSessionRows(root: WorkBuddyRoot): Promise<Record<string, any>[]> {
  const db = openRootDatabase(root);
  if (!db) return [];
  try {
    return db.prepare("SELECT * FROM sessions").all().map((row: any) => ({ ...row }));
  } finally {
    db.close();
  }
}

export async function databaseHealth(root: WorkBuddyRoot): Promise<{ ok: boolean; error?: string }> {
  const db = openRootDatabase(root);
  if (!db) return { ok: false, error: "workbuddy.db is missing, unreadable, or has no sessions table" };
  try {
    const rows = db.prepare("PRAGMA quick_check(1)").all();
    const ok = Array.isArray(rows) && rows.length === 1 && String(rows[0]?.quick_check ?? "").toLowerCase() === "ok";
    return ok ? { ok } : { ok: false, error: "SQLite quick_check failed" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    db.close();
  }
}

export function transcriptPathForRow(root: WorkBuddyRoot, row: Record<string, any>): string | undefined {
  const cwd = typeof row.cwd === "string" ? row.cwd.trim() : "";
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!cwd || !id) return undefined;
  return path.join(root.projectsPath, workbuddySlug(cwd), `${id}.jsonl`);
}

async function walkJsonlFiles(root: string, maxDepth = 5, maxFiles = 10000): Promise<string[]> {
  const files: string[] = [];
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > maxDepth || files.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) files.push(full);
    }
  };
  await walk(root, 0);
  return files;
}

export async function findTranscriptById(root: WorkBuddyRoot, sessionId: string): Promise<string | undefined> {
  for (const file of await walkJsonlFiles(root.projectsPath)) {
    if (path.basename(file) === `${sessionId}.jsonl`) return file;
  }
  return undefined;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, any>;
  if (typeof record.text === "string") return record.text;
  if (typeof record.content === "string" || Array.isArray(record.content)) return textOf(record.content);
  return "";
}

export async function inspectTranscript(filePath: string): Promise<TranscriptInspection> {
  const prefix = await readFilePrefix(filePath);
  const lines = prefix.toString("utf8").split(/\r?\n/).filter(Boolean);
  const fallbackId = path.basename(filePath, path.extname(filePath));
  let sessionId = fallbackId;
  let title: string | undefined;
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let updatedAt: number | undefined;
  let messageCount = 0;
  let hasContent = false;
  let importedFrom: string | undefined;
  let importSourceKey: string | undefined;
  for (const line of lines) {
    let record: any;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object") continue;
    const id = record.sessionId ?? record.session_id;
    if (typeof id === "string" && id) sessionId = id;
    const ts = timestampMs(record.timestamp);
    if (ts) {
      createdAt ??= ts;
      updatedAt = ts;
    }
    if (record.type === "session-meta") {
      if (typeof record.meta?.cwd === "string") cwd = record.meta.cwd;
      if (typeof record.meta?.importedFrom === "string") importedFrom = record.meta.importedFrom;
      if (typeof record.meta?.importSourceKey === "string") importSourceKey = record.meta.importSourceKey;
    }
    if (record.type === "custom-title" && typeof record.customTitle === "string" && record.customTitle.trim()) title = record.customTitle.trim();
    else if (!title && record.type === "ai-title" && typeof record.aiTitle === "string" && record.aiTitle.trim()) title = record.aiTitle.trim();
    else if (!title && typeof record.title === "string" && record.title.trim()) title = record.title.trim();
    if (record.type === "message" && (record.role === "user" || record.role === "assistant")) {
      messageCount += 1;
      const text = textOf(record.content).trim();
      if (text) hasContent = true;
      if (!title && record.role === "user" && text) title = text.replace(/\s+/g, " ").slice(0, 160);
    } else if (["reasoning", "function_call", "function_call_result"].includes(String(record.type))) {
      messageCount += 1;
      hasContent = true;
    }
  }
  let mtime: number | undefined;
  try {
    mtime = (await fs.stat(filePath)).mtimeMs;
  } catch {
    // Keep metadata-only inspection usable.
  }
  return { sessionId, title, cwd, createdAt, updatedAt: updatedAt ?? mtime, messageCount, hasContent, importedFrom, importSourceKey };
}

export async function scanTranscripts(root: WorkBuddyRoot): Promise<Array<{ path: string; inspection: TranscriptInspection }>> {
  const results: Array<{ path: string; inspection: TranscriptInspection }> = [];
  for (const file of await walkJsonlFiles(root.projectsPath)) {
    try {
      results.push({ path: file, inspection: await inspectTranscript(file) });
    } catch {
      // Unreadable transcripts are surfaced through detect/list degradations by callers.
    }
  }
  return results;
}

export function rootPathRef(root: WorkBuddyRoot, ctx?: any): PathRef {
  return toPathRef(root.root, ctx);
}

export function isPathInside(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  if (process.platform === "win32") {
    const normalizedRoot = resolvedRoot.replace(/[\\/]+$/, "").toLowerCase();
    const normalizedCandidate = resolvedCandidate.replace(/[\\/]+$/, "").toLowerCase();
    return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(normalizedRoot + path.sep);
  }
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  if (!relative) return true;
  return !(relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative));
}

export function resolveRefPath(refPath: string | PathRef, ctx?: any): string {
  return pathRefToNative(refPath, ctx);
}
