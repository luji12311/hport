import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { hashCanonical } from "@harnessbridge/protocol";
import type { SessionPage, SessionQuery, SessionSummary } from "@harnessbridge/protocol";
import { isoTimestamp, normalizeTitle, throwIfAborted, toPathRef, type Json } from "./common.js";
import type { OpenCodeRoot } from "./discovery.js";
import type { OpenCodeMessageRow, OpenCodePartRow, OpenCodeSessionRow, OpenCodeSnapshot } from "./parser.js";

function parseJson(value: unknown): Json {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Json : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

export function detectOpenCodeSchema(db: DatabaseSync): "v1" | "v2" {
  if (tableExists(db, "session_v2") && tableExists(db, "session_message")) return "v2";
  if (tableExists(db, "session") && tableExists(db, "message") && tableExists(db, "part")) return "v1";
  throw new Error("OpenCode database has neither v1 nor v2 session tables");
}

function sessionRow(row: Json): OpenCodeSessionRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    parentId: row.parent_id ?? null,
    slug: String(row.slug ?? ""),
    directory: String(row.directory ?? ""),
    title: String(row.title ?? ""),
    version: String(row.version ?? ""),
    timeCreated: Number(row.time_created),
    timeUpdated: Number(row.time_updated),
    timeArchived: row.time_archived ?? null,
    workspaceId: row.workspace_id ?? null,
    path: row.path ?? null,
    agent: row.agent ?? null,
    model: row.model ?? null,
    cost: Number(row.cost ?? 0),
    tokensInput: Number(row.tokens_input ?? 0),
    tokensOutput: Number(row.tokens_output ?? 0),
    tokensReasoning: Number(row.tokens_reasoning ?? 0),
    tokensCacheRead: Number(row.tokens_cache_read ?? 0),
    tokensCacheWrite: Number(row.tokens_cache_write ?? 0),
    metadata: row.metadata ?? null,
  };
}

function getProject(db: DatabaseSync, projectId: string): Json {
  const row = db.prepare("SELECT * FROM project WHERE id = ?").get(projectId) as unknown as Json | undefined;
  return row ? { ...row } : {};
}

function getProjectDirectories(db: DatabaseSync, projectId: string): Json[] {
  if (tableExists(db, "worktree")) {
    return (db.prepare("SELECT * FROM worktree WHERE project_id = ? ORDER BY time_created, directory").all(projectId) as unknown as Json[]).map((row) => ({ ...row }));
  }
  if (tableExists(db, "project_directory")) {
    return (db.prepare("SELECT * FROM project_directory WHERE project_id = ? ORDER BY time_created, directory").all(projectId) as unknown as Json[]).map((row) => ({ ...row }));
  }
  return [];
}

function modelLabel(model: Json | undefined): string | undefined {
  if (!model) return undefined;
  const id = typeof model.id === "string" ? model.id : typeof model.modelID === "string" ? model.modelID : undefined;
  const provider = typeof model.providerID === "string" ? model.providerID : undefined;
  return id && provider ? `${provider}/${id}` : id ?? provider;
}

function toolStateToV1(content: Json): Json {
  const state = content.state && typeof content.state === "object" ? content.state as Json : {};
  const status = String(state.status ?? "pending");
  const input = state.input ?? {};
  const output = Array.isArray(state.content)
    ? state.content.map((item) => item && typeof item === "object" ? String((item as Json).text ?? JSON.stringify(item)) : String(item)).join("\n")
    : state.output;
  return {
    status: status === "completed" ? "completed" : status === "error" ? "error" : "pending",
    input,
    ...(status === "completed" ? { output: output ?? "", metadata: state.metadata ?? {} } : {}),
    ...(status === "error" ? { error: state.error && typeof state.error === "object" ? String((state.error as Json).message ?? JSON.stringify(state.error)) : String(state.error ?? "error"), ...(output !== undefined ? { output } : {}) } : {}),
    title: String(content.name ?? "tool"),
    time: content.time && typeof content.time === "object" ? content.time : {},
  };
}

function contentPart(messageId: string, ordinal: number, content: Json): OpenCodePartRow {
  const type = String(content.type ?? "unknown");
  const id = typeof content.id === "string" ? content.id : `prt_${messageId}_${ordinal}`;
  const data: Json = type === "tool"
    ? { type: "tool", tool: content.name ?? "tool", callID: content.id ?? id, state: toolStateToV1(content) }
    : { ...content, type };
  return {
    id,
    messageId,
    sessionId: "",
    timeCreated: Number(content.time?.created ?? content.time?.start ?? 0),
    timeUpdated: Number(content.time?.completed ?? content.time?.end ?? content.time?.created ?? 0),
    data,
  };
}

function userFilePart(messageId: string, index: number, file: Json): OpenCodePartRow {
  const mime = String(file.mime ?? "application/octet-stream");
  const url = typeof file.data === "string"
    ? `data:${mime};base64,${file.data}`
    : typeof file.uri === "string"
      ? file.uri
      : `asset:${messageId}:${index}`;
  return {
    id: `prt_${messageId}_file_${index}`,
    messageId,
    sessionId: "",
    timeCreated: 0,
    timeUpdated: 0,
    data: { type: "file", mime, filename: String(file.name ?? `file-${index + 1}`), url },
  };
}

function messageToNormalized(row: Json, parts: Json[]): { message: OpenCodeMessageRow; parts: OpenCodePartRow[] } {
  const id = String(row.id);
  const type = String(row.type ?? "unknown");
  const data = parseJson(row.data);
  const time = data.time && typeof data.time === "object" ? data.time as Json : {};
  const created = Number(time.created ?? row.time_created ?? 0);
  const normalized: Json = { ...data, time, id, type };
  const outParts: OpenCodePartRow[] = [];

  if (type === "assistant") {
    normalized.role = "assistant";
    normalized.modelID = data.model && typeof data.model === "object" ? (data.model as Json).id : undefined;
    normalized.providerID = data.model && typeof data.model === "object" ? (data.model as Json).providerID : undefined;
    const split = parts.map((part) => contentPart(id, Number(part.ordinal), {
      ...parseJson(part.data),
      type: part.type,
      ...(part.type === "tool" && part.call_id ? { id: part.call_id } : {}),
    }));
    const inline = Array.isArray(data.content) ? data.content.map((content, index) => contentPart(id, split.length + index, content as Json)) : [];
    outParts.push(...split, ...inline);
  } else if (type === "user") {
    normalized.role = "user";
    outParts.push({ id: `prt_${id}_text`, messageId: id, sessionId: "", timeCreated: created, timeUpdated: created, data: { type: "text", text: String(data.text ?? "") } });
    if (Array.isArray(data.files)) data.files.forEach((file, index) => outParts.push(userFilePart(id, index, file as Json)));
  } else if (type === "system" || type === "synthetic" || type === "skill") {
    normalized.role = "system";
    outParts.push({ id: `prt_${id}_text`, messageId: id, sessionId: "", timeCreated: created, timeUpdated: created, data: { type: "text", text: String(data.text ?? data.description ?? "") } });
  } else if (type === "shell") {
    normalized.role = "assistant";
    const status = String(data.status ?? "running");
    outParts.push({
      id: `prt_${id}_shell`,
      messageId: id,
      sessionId: "",
      timeCreated: created,
      timeUpdated: Number(time.completed ?? created),
      data: {
        type: "tool",
        tool: "shell",
        callID: String(data.shellID ?? id),
        state: {
          status: status === "completed" ? "completed" : status === "failed" || status === "error" ? "error" : "pending",
          input: { command: data.command },
          ...(status === "completed" ? { output: String((data.output as Json | undefined)?.output ?? ""), metadata: {}, title: "shell" } : {}),
          ...(status === "failed" || status === "error" ? { error: String(data.error ?? "shell failed"), title: "shell" } : {}),
        },
      },
    });
  } else if (type === "compaction") {
    normalized.role = "user";
    outParts.push({ id: `prt_${id}_summary`, messageId: id, sessionId: "", timeCreated: created, timeUpdated: created, data: { type: "text", text: String(data.summary ?? "") } });
    outParts.push({ id: `prt_${id}_compaction`, messageId: id, sessionId: "", timeCreated: created, timeUpdated: created, data: { type: "compaction", auto: data.reason === "auto", overflow: false, status: data.status, reason: data.reason } });
  } else {
    normalized.role = "system";
    outParts.push({ id: `prt_${id}_unknown`, messageId: id, sessionId: "", timeCreated: created, timeUpdated: created, data: { type: "unknown", originalType: `opencode-v2:${type}`, data } });
  }

  return {
    message: {
      id,
      sessionId: String(row.session_id),
      timeCreated: Number(row.time_created ?? created),
      timeUpdated: Number(row.time_updated ?? created),
      data: normalized,
    },
    parts: outParts.map((part) => ({ ...part, sessionId: String(row.session_id) })),
  };
}

export function loadSnapshotV2(db: DatabaseSync, nativeId: string): OpenCodeSnapshot | undefined {
  const row = db.prepare("SELECT * FROM session_v2 WHERE id = ?").get(nativeId) as unknown as Json | undefined;
  if (!row) return undefined;
  const session = sessionRow(row);
  const messageRows = db.prepare("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC, id ASC").all(nativeId) as unknown as Json[];
  const partRows = db.prepare("SELECT * FROM session_part WHERE session_id = ? ORDER BY message_id ASC, ordinal ASC").all(nativeId) as unknown as Json[];
  const partsByMessage = new Map<string, Json[]>();
  for (const part of partRows) {
    const key = String(part.message_id);
    const list = partsByMessage.get(key) ?? [];
    list.push(part);
    partsByMessage.set(key, list);
  }
  const messages: OpenCodeMessageRow[] = [];
  const parts: OpenCodePartRow[] = [];
  for (const messageRow of messageRows) {
    const normalized = messageToNormalized(messageRow, partsByMessage.get(String(messageRow.id)) ?? []);
    messages.push(normalized.message);
    parts.push(...normalized.parts);
  }
  return {
    session,
    project: getProject(db, session.projectId),
    projectDirectories: getProjectDirectories(db, session.projectId),
    messages,
    parts,
    schemaVersion: "v2",
  };
}

export function sessionExistsV2(db: DatabaseSync, nativeId: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS ok FROM session_v2 WHERE id = ?").get(nativeId));
}

function summary(snapshot: OpenCodeSnapshot, root: OpenCodeRoot): SessionSummary {
  const { session } = snapshot;
  const directory = session.directory || (typeof snapshot.project.worktree === "string" ? snapshot.project.worktree : "");
  const name = typeof snapshot.project.name === "string" && snapshot.project.name.trim() ? snapshot.project.name : directory ? path.basename(directory) : session.projectId;
  const model = parseJson(session.model);
  return {
    id: `opencode:${session.id}`,
    nativeId: session.id,
    title: normalizeTitle(session.title),
    projectRef: { stableProjectKey: `opencode:${session.projectId}`, name },
    createdAt: isoTimestamp(session.timeCreated),
    updatedAt: isoTimestamp(session.timeUpdated, session.timeCreated),
    messageCount: snapshot.messages.length,
    model: modelLabel(model),
    lifecycle: session.timeArchived ? "archived" : "active",
    sourcePresence: "present",
    sessionKind: session.parentId ? "fork" : "main",
    path: toPathRef(root.databasePath),
    metadata: {
      root: toPathRef(root.root),
      databasePath: root.databasePath,
      projectId: session.projectId,
      directory: session.directory,
      slug: session.slug,
      nativeVersion: session.version,
      parentId: session.parentId,
      partCount: snapshot.parts.length,
      schemaVersion: "v2",
    },
  };
}

export function listSnapshotsV2(db: DatabaseSync, root: OpenCodeRoot, query?: SessionQuery, signal?: AbortSignal): SessionPage {
  const rows = db.prepare("SELECT * FROM session_v2 ORDER BY time_updated DESC, time_created DESC, id ASC").all() as unknown as Json[];
  const summaries: SessionSummary[] = [];
  for (const row of rows) {
    throwIfAborted(signal);
    const session = sessionRow(row);
    if (!query?.includeArchived && session.timeArchived) continue;
    if (query?.projectId && session.projectId !== query.projectId && `opencode:${session.projectId}` !== query.projectId) continue;
    if (query?.since && session.timeUpdated < Date.parse(query.since)) continue;
    if (query?.until && session.timeUpdated > Date.parse(query.until)) continue;
    const snapshot = loadSnapshotV2(db, session.id);
    if (!snapshot) continue;
    if (query?.search) {
      const needle = query.search.toLowerCase();
      const text = snapshot.messages.flatMap((message) => [
        String(message.data.text ?? ""),
        ...snapshot.parts.filter((part) => part.messageId === message.id).map((part) => String(part.data.text ?? part.data.output ?? "")),
      ]).join("\n").toLowerCase();
      if (!`${session.title} ${session.id}`.toLowerCase().includes(needle) && !text.includes(needle)) continue;
    }
    summaries.push(summary(snapshot, root));
  }
  const total = summaries.length;
  const offset = Math.max(0, Number.parseInt(query?.cursor?.replace(/^offset:/, "") ?? "0", 10) || 0);
  const limit = Math.min(1000, Math.max(1, query?.limit ?? 100));
  const page = summaries.slice(offset, offset + limit);
  return { sessions: page, nextCursor: offset + limit < total ? `offset:${offset + limit}` : null, snapshotId: hashCanonical({ total, ids: page.map((item) => item.id) }), total };
}
