import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { Block, Degradation, IREntry, SessionQuery } from "@harnessbridge/protocol";
import {
  isoTimestamp,
  makeDegradation,
  normalizeTitle,
  openSqliteReadOnly,
  safeJsonParse,
  sqliteColumns,
  sqliteTables,
  timestampMs,
} from "./common.js";
import type { NativeDatabaseSource } from "./discovery.js";

export interface NativeSessionSummary {
  nativeId: string;
  title: string;
  createdAt: string;
  updatedAt?: string;
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  messageCount: number;
  lifecycle: "active" | "archived" | "deleted";
  sessionType?: string;
  workMode?: string;
}

export interface NativeSessionRead {
  session: NativeSessionSummary;
  entries: IREntry[];
  degradations: Degradation[];
}

function requireTables(db: any): void {
  const tables = sqliteTables(db);
  if (!tables.has("chat_session") || !tables.has("chat_message")) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Decrypted TRAE database is missing chat_session/chat_message tables", {
      details: { tables: [...tables].sort() },
    });
  }
}

function projectMaps(db: any, sessionColumns: Set<string>): { byId: Map<string, { name?: string; path?: string }>; bySession: Map<string, string> } {
  const byId = new Map<string, { name?: string; path?: string }>();
  const bySession = new Map<string, string>();
  const tables = sqliteTables(db);
  if (tables.has("project")) {
    const columns = sqliteColumns(db, "project");
    if (columns.has("project_id")) {
      const rows = db.prepare("SELECT * FROM project").all() as any[];
      for (const row of rows) {
        byId.set(String(row.project_id), {
          ...(typeof row.name === "string" ? { name: row.name } : {}),
          ...(typeof row.absolute_path === "string" ? { path: row.absolute_path } : {}),
        });
      }
    }
  }
  if (tables.has("session_project")) {
    const columns = sqliteColumns(db, "session_project");
    if (columns.has("session_id") && columns.has("project_id")) {
      const rows = db.prepare("SELECT session_id, project_id FROM session_project").all() as any[];
      for (const row of rows) bySession.set(String(row.session_id), String(row.project_id));
    }
  }
  void sessionColumns;
  return { byId, bySession };
}

function isDeleted(row: any, columns: Set<string>): boolean {
  if (!columns.has("deleted_at")) return false;
  return row.deleted_at !== null && row.deleted_at !== undefined && Number(row.deleted_at) !== 0;
}

export async function listNativeSessions(
  source: NativeDatabaseSource,
  query?: SessionQuery,
  ctx?: any,
): Promise<{ sessions: NativeSessionSummary[]; degradations: Degradation[] }> {
  ctx?.signal?.throwIfAborted();
  const degradations: Degradation[] = [];
  let db: any;
  try {
    db = openSqliteReadOnly(source.path);
    requireTables(db);
    const sessionColumns = sqliteColumns(db, "chat_session");
    const messageColumns = sqliteColumns(db, "chat_message");
    const { byId, bySession } = projectMaps(db, sessionColumns);
    const counts = new Map<string, number>();
    if (messageColumns.has("session_id")) {
      const where = messageColumns.has("deleted_at") ? " WHERE deleted_at = 0" : "";
      for (const row of db.prepare(`SELECT session_id, COUNT(*) AS count FROM chat_message${where} GROUP BY session_id`).all() as any[]) {
        counts.set(String(row.session_id), Number(row.count) || 0);
      }
    }
    const sessions: NativeSessionSummary[] = [];
    for (const row of db.prepare("SELECT * FROM chat_session").all() as any[]) {
      if (isDeleted(row, sessionColumns)) continue;
      const nativeId = String(row.session_id ?? "");
      if (!nativeId) continue;
      const projectId = sessionColumns.has("project_id") && row.project_id != null ? String(row.project_id) : bySession.get(nativeId);
      const project = projectId ? byId.get(projectId) : undefined;
      const title = normalizeTitle(row.session_title ?? row.title);
      const created = timestampMs(row.created_at) ?? timestampMs(row.createdAt) ?? Date.now();
      const updated = timestampMs(row.updated_at) ?? timestampMs(row.updatedAt) ?? created;
      const messageCount = counts.get(nativeId) ?? 0;
      const session: NativeSessionSummary = {
        nativeId,
        title,
        createdAt: isoTimestamp(created),
        updatedAt: isoTimestamp(updated),
        ...(projectId ? { projectId } : {}),
        ...(project?.name ? { projectName: project.name } : {}),
        ...(project?.path ? { projectPath: project.path } : {}),
        messageCount,
        lifecycle: "active",
        ...(typeof row.session_type === "string" ? { sessionType: row.session_type } : {}),
        ...(typeof row.work_mode === "string" ? { workMode: row.work_mode } : {}),
      };
      if (query?.search && !`${title}\n${project?.name ?? ""}\n${project?.path ?? ""}`.toLowerCase().includes(query.search.toLowerCase())) continue;
      if (query?.projectId && query.projectId !== projectId) continue;
      if (query?.since && Date.parse(session.createdAt) < Date.parse(query.since)) continue;
      if (query?.until && Date.parse(session.createdAt) > Date.parse(query.until)) continue;
      sessions.push(session);
    }
    return { sessions, degradations };
  } catch (error) {
    if (error instanceof PluginError) throw error;
    degradations.push(makeDegradation(source.path, `Unable to read decrypted TRAE database: ${error instanceof Error ? error.message : String(error)}`, 1, "skip", "warning", "read"));
    return { sessions: [], degradations };
  } finally {
    db?.close();
  }
}

function generalText(value: unknown): string {
  const parsed = safeJsonParse(value);
  if (typeof parsed === "string") return parsed.trim();
  if (!Array.isArray(parsed)) return "";
  const parts: string[] = [];
  for (const item of parsed) {
    if (typeof item === "string") parts.push(item);
    else if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      for (const key of ["text_content", "text", "content"]) {
        if (typeof record[key] === "string") {
          parts.push(record[key] as string);
          break;
        }
      }
    }
  }
  return parts.join("").trim();
}

function taskBlocks(value: unknown, fallbackSummary: unknown, messageId: string): { blocks: Block[]; toolCalls: number; toolResults: number; missingToolResults: number; hadContent: boolean } {
  const parsed = safeJsonParse(value);
  const blocks: Block[] = [];
  let toolCalls = 0;
  let toolResults = 0;
  let missingToolResults = 0;
  let hadContent = false;
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).messages)) {
    for (const [messageIndex, item] of ((parsed as Record<string, unknown>).messages as unknown[]).entries()) {
      if (!item || typeof item !== "object") continue;
      hadContent = true;
      const record = item as Record<string, unknown>;
      const planItem = record.plan_item && typeof record.plan_item === "object" ? record.plan_item as Record<string, unknown> : record;
      const reasoningValues = [planItem.reasoning_content, planItem.thought].filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
      for (const reasoning of [...new Set(reasoningValues.map((entry) => entry.trim()))]) {
        blocks.push({ type: "reasoning", text: reasoning, visibility: "plaintext" });
      }
      const toolCall = planItem.tool_call_info && typeof planItem.tool_call_info === "object" ? planItem.tool_call_info as Record<string, unknown> : undefined;
      if (toolCall && typeof toolCall.name === "string") {
        const params = toolCall.params ?? {};
        if (toolCall.name === "finish") {
          const summary = params && typeof params === "object" ? (params as Record<string, unknown>).summary : undefined;
          if (typeof summary === "string" && summary.trim()) blocks.push({ type: "text", text: summary.trim() });
        } else {
          toolCalls++;
          const rawId = toolCall.id ?? toolCall.call_id ?? toolCall.tool_call_id;
          const callId = typeof rawId === "string" && rawId ? rawId : `${messageId}:tool:${messageIndex}`;
          blocks.push({
            type: "tool_call",
            id: callId,
            name: toolCall.name,
            arguments: params,
          });
          if (toolCall.result !== undefined && toolCall.result !== null) {
            toolResults++;
            const result = toolCall.result;
            const resultRecord = typeof result === "object" ? result as Record<string, unknown> : undefined;
            const status = typeof resultRecord?.status === "string" ? resultRecord.status : "";
            const isError = status === "error" || status === "failed" || status === "failure" || Boolean(resultRecord?.error_message);
            const resultText = typeof result === "string" ? result : JSON.stringify(result);
            blocks.push({
              type: "tool_result",
              toolCallId: callId,
              content: [{ type: "text", text: resultText }],
              isError,
            });
          } else {
            missingToolResults++;
          }
        }
      } else if (typeof record.text === "string" && record.text.trim()) {
        blocks.push({ type: "text", text: record.text.trim() });
      }
    }
  }
  if (blocks.length === 0 && typeof fallbackSummary === "string" && fallbackSummary.trim()) {
    blocks.push({ type: "text", text: fallbackSummary.trim() });
    hadContent = true;
  }
  return { blocks, toolCalls, toolResults, missingToolResults, hadContent };
}

export async function readNativeSession(
  source: NativeDatabaseSource,
  nativeId: string,
  ctx?: any,
): Promise<NativeSessionRead | null> {
  ctx?.signal?.throwIfAborted();
  let db: any;
  try {
    db = openSqliteReadOnly(source.path);
    requireTables(db);
    const tables = sqliteTables(db);
    const sessionColumns = sqliteColumns(db, "chat_session");
    const messageColumns = sqliteColumns(db, "chat_message");
    const sessionRow = db.prepare("SELECT * FROM chat_session WHERE session_id = ?").get(nativeId) as any;
    if (!sessionRow || isDeleted(sessionRow, sessionColumns)) return null;
    const { byId, bySession } = projectMaps(db, sessionColumns);
    const projectId = sessionColumns.has("project_id") && sessionRow.project_id != null ? String(sessionRow.project_id) : bySession.get(nativeId);
    const project = projectId ? byId.get(projectId) : undefined;
    const created = timestampMs(sessionRow.created_at) ?? timestampMs(sessionRow.createdAt) ?? Date.now();
    const session: NativeSessionSummary = {
      nativeId,
      title: normalizeTitle(sessionRow.session_title ?? sessionRow.title),
      createdAt: isoTimestamp(created),
      updatedAt: isoTimestamp(timestampMs(sessionRow.updated_at) ?? timestampMs(sessionRow.updatedAt) ?? created),
      ...(projectId ? { projectId } : {}),
      ...(project?.name ? { projectName: project.name } : {}),
      ...(project?.path ? { projectPath: project.path } : {}),
      messageCount: 0,
      lifecycle: "active",
      ...(typeof sessionRow.session_type === "string" ? { sessionType: sessionRow.session_type } : {}),
      ...(typeof sessionRow.work_mode === "string" ? { workMode: sessionRow.work_mode } : {}),
    };

    const generalColumns = tables.has("chat_message_general") ? sqliteColumns(db, "chat_message_general") : new Set<string>();
    const taskColumns = tables.has("chat_message_task") ? sqliteColumns(db, "chat_message_task") : new Set<string>();
    const selectParts = ["cm.message_id", "cm.message_role", "cm.message_index", "cm.created_at"];
    if (messageColumns.has("message_type")) selectParts.push("cm.message_type");
    if (generalColumns.has("content")) selectParts.push("cmg.content AS general_content");
    if (taskColumns.has("content")) selectParts.push("cmt.content AS task_content");
    if (taskColumns.has("summary")) selectParts.push("cmt.summary AS task_summary");
    let sql = `SELECT ${selectParts.join(", ")} FROM chat_message cm`;
    if (generalColumns.has("message_id") && generalColumns.has("content")) sql += " LEFT JOIN chat_message_general cmg ON cm.message_id = cmg.message_id";
    if (taskColumns.has("message_id") && taskColumns.has("content")) sql += " LEFT JOIN chat_message_task cmt ON cm.message_id = cmt.message_id";
    sql += " WHERE cm.session_id = ?";
    if (messageColumns.has("deleted_at")) sql += " AND cm.deleted_at = 0";
    sql += " ORDER BY cm.message_index";
    const rows = db.prepare(sql).all(nativeId) as any[];
    const entries: IREntry[] = [];
    const degradations: Degradation[] = [];
    let totalToolCalls = 0;
    let totalToolResults = 0;
    let missingToolResults = 0;
    let unsupported = 0;
    rows.forEach((row, index) => {
      const role = row.message_role === "user" || row.message_role === "assistant" || row.message_role === "system" ? row.message_role : "system";
      const messageId = String(row.message_id ?? `${nativeId}:message:${index}`);
      let blocks: Block[] = [];
      if (role === "user") {
        const text = generalText(row.general_content);
        if (text) blocks.push({ type: "text", text });
      } else if (role === "assistant") {
        const parsedTask = taskBlocks(row.task_content, row.task_summary, messageId);
        blocks = parsedTask.blocks;
        totalToolCalls += parsedTask.toolCalls;
        totalToolResults += parsedTask.toolResults;
        missingToolResults += parsedTask.missingToolResults;
        if (!parsedTask.hadContent) unsupported++;
      } else {
        const text = generalText(row.general_content) || generalText(row.task_content);
        if (text) blocks.push({ type: "text", text });
      }
      if (blocks.length === 0 && (row.general_content || row.task_content || row.task_summary)) unsupported++;
      entries.push({
        id: messageId,
        seq: index,
        role,
        blocks,
        createdAt: isoTimestamp(row.created_at ?? created),
        source: { nativeType: typeof row.message_type === "string" ? row.message_type : "native" },
      });
    });
    session.messageCount = entries.length;
    if (missingToolResults > 0) {
      degradations.push(makeDegradation("chat_message_task.tool_call_info", `TRAE native tool calls were preserved, but ${missingToolResults} tool results were not present in the verified schema.`, missingToolResults, "skip", "warning", "tool.results"));
    }
    void totalToolCalls;
    void totalToolResults;
    if (unsupported > 0) {
      degradations.push(makeDegradation("chat_message", "Some TRAE native message content had no verified text/reasoning/tool projection.", unsupported, "skip", "warning", "read"));
    }
    return { session, entries, degradations };
  } finally {
    db?.close();
  }
}

export function nativeProjectPath(session: NativeSessionSummary): string | undefined {
  return session.projectPath ? path.normalize(session.projectPath) : undefined;
}
