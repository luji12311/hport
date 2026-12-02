import { promises as fs } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { hashCanonical } from "@harnessbridge/protocol";
import type {
  Asset,
  Block,
  ContentBlock,
  Degradation,
  IREntry,
  IR,
  PathRef,
  SessionPage,
  SessionQuery,
  SessionRef,
  SessionSummary,
} from "@harnessbridge/protocol";
import {
  isoTimestamp,
  makeDegradation,
  normalizeTitle,
  openCodeId,
  pathRefToNative,
  sha256Bytes,
  throwIfAborted,
  toPathRef,
  type Json,
} from "./common.js";
import { assertOpenCodeSchema, type OpenCodeRoot } from "./discovery.js";
import { detectOpenCodeSchema, listSnapshotsV2, loadSnapshotV2, sessionExistsV2 } from "./parser-v2.js";

export { detectOpenCodeSchema } from "./parser-v2.js";

export interface OpenCodeSessionRow {
  id: string;
  projectId: string;
  parentId: string | null;
  slug: string;
  directory: string;
  title: string;
  version: string;
  timeCreated: number;
  timeUpdated: number;
  timeArchived: number | null;
  workspaceId: string | null;
  path: string | null;
  agent: string | null;
  model: string | null;
  cost: number;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  metadata: string | null;
}

export interface OpenCodeMessageRow {
  id: string;
  sessionId: string;
  timeCreated: number;
  timeUpdated: number;
  data: Json;
}

export interface OpenCodePartRow {
  id: string;
  messageId: string;
  sessionId: string;
  timeCreated: number;
  timeUpdated: number;
  data: Json;
}

export interface OpenCodeSnapshot {
  schemaVersion?: "v1" | "v2";
  session: OpenCodeSessionRow;
  project: Json;
  projectDirectories: Json[];
  messages: OpenCodeMessageRow[];
  parts: OpenCodePartRow[];
}

const SESSION_SELECT = `
  SELECT id, project_id AS projectId, parent_id AS parentId, slug, directory, title, version,
         time_created AS timeCreated, time_updated AS timeUpdated, time_archived AS timeArchived,
         workspace_id AS workspaceId, path, agent, model, cost,
         tokens_input AS tokensInput, tokens_output AS tokensOutput, tokens_reasoning AS tokensReasoning,
         tokens_cache_read AS tokensCacheRead, tokens_cache_write AS tokensCacheWrite, metadata
  FROM session
`;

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

function modelLabel(value: unknown): string | undefined {
  const model = parseJson(value);
  const id = typeof model.id === "string" ? model.id : typeof model.modelID === "string" ? model.modelID : undefined;
  const provider = typeof model.providerID === "string" ? model.providerID : undefined;
  if (id && provider) return `${provider}/${id}`;
  return id ?? provider;
}

export function getSessionRow(db: DatabaseSync, nativeId: string): OpenCodeSessionRow | undefined {
  const row = db.prepare(`${SESSION_SELECT} WHERE id = ?`).get(nativeId) as unknown as OpenCodeSessionRow | undefined;
  return row ?? undefined;
}

export function sessionExists(db: DatabaseSync, nativeId: string): boolean {
  return detectOpenCodeSchema(db) === "v2" ? sessionExistsV2(db, nativeId) : Boolean(db.prepare("SELECT 1 AS ok FROM session WHERE id = ?").get(nativeId));
}

function getProjectRow(db: DatabaseSync, projectId: string): Json {
  const row = db.prepare("SELECT * FROM project WHERE id = ?").get(projectId) as unknown as Json | undefined;
  return row ? { ...row } : {};
}

function getProjectDirectories(db: DatabaseSync, projectId: string): Json[] {
  try {
    return (db.prepare("SELECT * FROM project_directory WHERE project_id = ? ORDER BY time_created, directory").all(projectId) as unknown as Json[]).map((row) => ({ ...row }));
  } catch {
    return [];
  }
}

export function loadSnapshot(db: DatabaseSync, nativeId: string): OpenCodeSnapshot | undefined {
  return detectOpenCodeSchema(db) === "v2" ? loadSnapshotV2(db, nativeId) : loadSnapshotV1(db, nativeId);
}

function loadSnapshotV1(db: DatabaseSync, nativeId: string): OpenCodeSnapshot | undefined {
  const session = getSessionRow(db, nativeId);
  if (!session) return undefined;
  const messages = (db.prepare(`
    SELECT id, session_id AS sessionId, time_created AS timeCreated, time_updated AS timeUpdated, data
    FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC
  `).all(nativeId) as unknown as Array<Omit<OpenCodeMessageRow, "data"> & { data: string }>).map((row) => ({
    ...row,
    data: parseJson(row.data),
  }));
  const parts = (db.prepare(`
    SELECT id, message_id AS messageId, session_id AS sessionId,
           time_created AS timeCreated, time_updated AS timeUpdated, data
    FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC
  `).all(nativeId) as unknown as Array<Omit<OpenCodePartRow, "data"> & { data: string }>).map((row) => ({
    ...row,
    data: parseJson(row.data),
  }));
  return {
    schemaVersion: "v1",
    session,
    project: getProjectRow(db, session.projectId),
    projectDirectories: getProjectDirectories(db, session.projectId),
    messages,
    parts,
  };
}

function uniquePaths(values: Array<string | PathRef | undefined>): PathRef[] {
  const seen = new Set<string>();
  const out: PathRef[] = [];
  for (const value of values) {
    if (!value) continue;
    const ref = typeof value === "string" ? toPathRef(value) : value;
    const key = `${ref.namespace}:${ref.absolutePath}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

function projectRefFor(snapshot: OpenCodeSnapshot): IR["session"]["projectRef"] {
  const { session, project, projectDirectories } = snapshot;
  const directory = session.directory || (typeof project.worktree === "string" ? project.worktree : "");
  const worktree = typeof project.worktree === "string" && project.worktree !== "/" ? project.worktree : undefined;
  const observedPaths = uniquePaths([
    directory,
    worktree,
    ...projectDirectories.map((row) => typeof row.directory === "string" ? row.directory : undefined),
  ]);
  const name = typeof project.name === "string" && project.name.trim()
    ? project.name
    : directory
      ? path.basename(directory)
      : session.projectId;
  return {
    stableProjectKey: `opencode:${session.projectId}`,
    sourceInstanceId: "local",
    projectId: session.projectId,
    name,
    ...(directory ? { rootPath: toPathRef(directory) } : {}),
    observedPaths,
    status: session.timeArchived ? "archived" : "active",
    confidence: directory ? 0.95 : 0.6,
    matchEvidence: ["session.directory", "project.worktree", "project_directory.directory"],
  };
}

function usageFromTokens(tokens: Json | undefined): IR["entries"][number]["usage"] {
  if (!tokens || typeof tokens !== "object") return undefined;
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache as Json : {};
  return {
    inputTokens: Number(tokens.input) || 0,
    outputTokens: Number(tokens.output) || 0,
    cachedInputTokens: Number(cache.read) || 0,
    reasoningTokens: Number(tokens.reasoning) || 0,
    totalTokens: Number(tokens.total) || (Number(tokens.input) || 0) + (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0) + (Number(cache.read) || 0) + (Number(cache.write) || 0),
    extensions: { cacheWriteTokens: Number(cache.write) || 0 },
  };
}

function outputContent(value: unknown): ContentBlock[] {
  if (typeof value === "string") return value ? [{ type: "text", text: value }] : [];
  if (Array.isArray(value)) {
    const out: ContentBlock[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        if (item) out.push({ type: "text", text: item });
      } else if (item && typeof item === "object") {
        const record = item as Json;
        if (typeof record.text === "string") out.push({ type: "text", text: record.text });
        else if (typeof record.content === "string") out.push({ type: "text", text: record.content });
        else out.push({ type: "unknown", originalType: "opencode:tool-output", data: item });
      } else {
        out.push({ type: "unknown", originalType: "opencode:tool-output", data: item });
      }
    }
    return out;
  }
  if (value === undefined || value === null) return [];
  return [{ type: "text", text: JSON.stringify(value) }];
}

function dataUrlBytes(url: string): { bytes: Buffer; mediaType: string } | undefined {
  const match = /^data:([^;]+);base64,([\s\S]+)$/i.exec(url);
  if (!match) return undefined;
  try {
    return { bytes: Buffer.from(match[2], "base64"), mediaType: match[1] || "application/octet-stream" };
  } catch {
    return undefined;
  }
}

export function buildOpenCodeIR(
  snapshot: OpenCodeSnapshot,
  root: OpenCodeRoot,
  options: { mtime?: number; signal?: AbortSignal } = {},
): IR {
  throwIfAborted(options.signal);
  const { session, messages, parts } = snapshot;
  const assets: Asset[] = [];
  const assetIds = new Set<string>();
  const degradations: Degradation[] = [];
  const entries: IREntry[] = [];
  const compactionParts: Json[] = [];
  const partsByMessage = new Map<string, OpenCodePartRow[]>();
  for (const part of parts) {
    const list = partsByMessage.get(part.messageId) ?? [];
    list.push(part);
    partsByMessage.set(part.messageId, list);
  }

  const addEntry = (role: IREntry["role"], blocks: Block[], sourceEventId: string | undefined, nativeType: string, createdAt: string, extra: Partial<IREntry> = {}) => {
    entries.push({
      id: openCodeId("msg", `${session.id}:${sourceEventId ?? entries.length}:${entries.length}`),
      seq: entries.length,
      role,
      blocks,
      createdAt,
      source: { eventId: sourceEventId, sequence: entries.length, nativeType },
      visibility: role === "system" ? "internal" : role === "user" ? "user" : "model",
      ...extra,
    });
  };

  const addReferencedAsset = (part: OpenCodePartRow, kind: "image" | "artifact" | "attachment", mediaType: string, name: string, url: string): Asset => {
    const assetId = `opencode:${part.id}`;
    if (assetIds.has(assetId)) return assets.find((asset) => asset.id === assetId)!;
    const inline = kind === "image" ? dataUrlBytes(url) : undefined;
    const asset: Asset = inline
      ? {
          id: assetId,
          kind,
          name,
          mediaType: inline.mediaType,
          size: inline.bytes.length,
          sha256: sha256Bytes(inline.bytes),
          storage: { mode: "inline", inlineBase64: inline.bytes.toString("base64") },
        }
      : {
          id: assetId,
          kind,
          name,
          mediaType,
          size: 0,
          sha256: sha256Bytes(url),
          storage: { mode: "reference", reference: { assetId } },
        };
    assets.push(asset);
    assetIds.add(assetId);
    if (!inline) {
      degradations.push(makeDegradation(
        `${root.databasePath}:part:${part.id}`,
        `OpenCode ${kind} is preserved as an external reference; the plugin runtime does not grant arbitrary workspace reads.`,
        1,
        "placeholder",
        "info",
        "images.reference",
        { url, mediaType },
      ));
    }
    return asset;
  };

  let firstAssistantModel: string | undefined;
  for (const message of messages) {
    throwIfAborted(options.signal);
    const data = message.data;
    const role = data.role === "assistant" ? "assistant" : data.role === "system" ? "system" : "user";
    const createdAt = isoTimestamp(data.time && typeof data.time === "object" ? (data.time as Json).created : undefined, message.timeCreated);
    const model = modelLabel({ id: data.modelID, providerID: data.providerID }) ?? modelLabel(session.model);
    if (role === "assistant" && !firstAssistantModel && model) firstAssistantModel = model;
    let usage = usageFromTokens(data.tokens as Json | undefined);
    let stopReason = typeof data.finish === "string" ? data.finish : undefined;
    if (data.error && typeof data.error === "object") {
      const error = data.error as Json;
      degradations.push(makeDegradation(
        `${root.databasePath}:message:${message.id}`,
        `OpenCode message completed with ${String(error.name ?? "error")}: ${String((error.data as Json | undefined)?.message ?? "")}`.trim(),
        1,
        "placeholder",
        "warning",
        "read",
        { error },
      ));
    }

    let blocks: Block[] = [];
    let emittedTool = false;
    const flush = () => {
      if (blocks.length === 0) return;
      addEntry(role, blocks, message.id, `message:${role}`, createdAt, {
        ...(model ? { model } : {}),
        ...(usage ? { usage } : {}),
        ...(stopReason ? { stopReason } : {}),
      });
      blocks = [];
    };

    for (const part of partsByMessage.get(message.id) ?? []) {
      throwIfAborted(options.signal);
      const type = String(part.data.type ?? "unknown");
      if (type === "step-start") continue;
      if (type === "step-finish") {
        usage = usageFromTokens(part.data.tokens as Json | undefined) ?? usage;
        stopReason = typeof part.data.reason === "string" ? part.data.reason : stopReason;
        continue;
      }
      if (type === "text") {
        if (typeof part.data.text === "string") blocks.push({ type: "text", text: part.data.text });
        continue;
      }
      if (type === "reasoning") {
        blocks.push({
          type: "reasoning",
          text: typeof part.data.text === "string" ? part.data.text : undefined,
          visibility: typeof part.data.text === "string" ? "plaintext" : "opaque",
        });
        continue;
      }
      if (type === "tool") {
        flush();
        emittedTool = true;
        const callId = String(part.data.callID ?? part.id);
        const state = part.data.state && typeof part.data.state === "object" ? part.data.state as Json : {};
        const status = String(state.status ?? "pending");
        addEntry("assistant", [{
          type: "tool_call",
          id: callId,
          name: String(part.data.tool ?? "tool"),
          arguments: state.input ?? {},
        }], part.id, "part:tool:call", createdAt, { model });
        if (status === "completed" || status === "error" || state.output !== undefined || state.error !== undefined) {
          const output = status === "error" ? state.error : state.output;
          addEntry("user", [{
            type: "tool_result",
            toolCallId: callId,
            content: outputContent(output),
            isError: status === "error",
          }], part.id, "part:tool:result", isoTimestamp(state.time && typeof state.time === "object" ? (state.time as Json).end : undefined, part.timeUpdated));
        }
        continue;
      }
      if (type === "file") {
        const mime = String(part.data.mime ?? "application/octet-stream");
        const filename = String(part.data.filename ?? part.id);
        const url = String(part.data.url ?? "");
        const kind = mime.startsWith("image/") ? "image" : mime === "application/octet-stream" ? "attachment" : "artifact";
        const asset = addReferencedAsset(part, kind, mime, filename, url);
        blocks.push(kind === "image" ? { type: "image", assetId: asset.id, name: filename } : { type: "artifact", assetId: asset.id, name: filename, role: "attachment" });
        continue;
      }
      if (type === "patch") {
        const files = Array.isArray(part.data.files) ? part.data.files.map(String) : [];
        const assetId = `opencode:${part.id}`;
        const reference = JSON.stringify({ hash: part.data.hash, files });
        assets.push({
          id: assetId,
          kind: "artifact",
          name: `patch-${String(part.data.hash ?? part.id).slice(0, 12)}`,
          mediaType: "application/x-opencode-patch",
          size: 0,
          sha256: sha256Bytes(reference),
          storage: { mode: "reference", reference: { assetId } },
        });
        assetIds.add(assetId);
        blocks.push({ type: "artifact", assetId, name: "OpenCode patch", role: "output" });
        degradations.push(makeDegradation(
          `${root.databasePath}:part:${part.id}`,
          "OpenCode patch metadata is preserved as an artifact reference; patch bytes are not stored in the part row.",
          1,
          "placeholder",
          "info",
          "artifacts",
          { hash: part.data.hash, files },
        ));
        continue;
      }
      if (type === "compaction") {
        compactionParts.push({ partId: part.id, messageId: message.id, ...part.data });
        degradations.push(makeDegradation(
          `${root.databasePath}:part:${part.id}`,
          "OpenCode compaction marker is preserved in extensions; the marker does not contain summary text.",
          1,
          "placeholder",
          "info",
          "compaction",
          { part: part.data },
        ));
        continue;
      }
      blocks.push({ type: "unknown", originalType: `opencode:${type}`, data: part.data });
      degradations.push(makeDegradation(
        `${root.databasePath}:part:${part.id}`,
        `Unsupported OpenCode part type: ${type}`,
        1,
        "placeholder",
        "warning",
        "read",
        { part: part.data },
      ));
    }
    flush();
    if (blocks.length === 0 && !emittedTool && (partsByMessage.get(message.id) ?? []).length === 0) {
      addEntry(role, [], message.id, `message:${role}:empty`, createdAt, {
        ...(model ? { model } : {}),
        ...(usage ? { usage } : {}),
        ...(stopReason ? { stopReason } : {}),
      });
    }
  }

  const fingerprint = hashCanonical(snapshot);
  const createdAt = isoTimestamp(session.timeCreated);
  const updatedAt = isoTimestamp(session.timeUpdated, session.timeCreated);
  const cwd = session.directory ? toPathRef(session.directory) : undefined;
  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: session.id,
      source: {
        sourceInstanceId: "local",
        pluginId: "com.harnessbridge.plugin.opencode",
        pluginVersion: "0.1.0",
        harnessId: "opencode",
        nativeId: session.id,
        nativeVersion: session.version,
        locator: {
          filePath: root.databasePath,
          databasePath: root.databasePath,
          sessionId: session.id,
          projectId: session.projectId,
          messageCount: messages.length,
          partCount: parts.length,
        },
        sourceRoot: toPathRef(root.root),
        pathNamespace: toPathRef(root.root).namespace,
        sourceRevision: {
          algorithm: "sha256",
          value: fingerprint,
          strategy: "sqlite-content-snapshot",
          size: Buffer.byteLength(JSON.stringify(snapshot)),
          mtime: options.mtime ?? 0,
          eventCount: messages.length + parts.length,
          computedAt: new Date().toISOString(),
        },
        fingerprint: { algorithm: "sha256", value: fingerprint, strategy: "sqlite-content-snapshot" },
      },
      title: normalizeTitle(session.title),
      createdAt,
      updatedAt,
      sessionKind: session.parentId ? "fork" : "main",
      lifecycle: session.timeArchived ? "archived" : "active",
      sourcePresence: "present",
      ...(cwd ? { cwd, cwdHistory: [cwd] } : {}),
      projectRef: projectRefFor(snapshot),
      model: modelLabel(session.model) ?? firstAssistantModel,
      ...(session.parentId ? { lineage: { parentSessionId: session.parentId, relation: "fork" as const } } : {}),
      metadata: {
        slug: session.slug,
        projectId: session.projectId,
        parentId: session.parentId,
        nativeVersion: session.version,
        databasePath: root.databasePath,
        messageCount: messages.length,
        partCount: parts.length,
      },
    },
    entries,
    assets,
    degradations,
    extensions: {
      nativeFormat: `opencode-sqlite-${snapshot.schemaVersion ?? "v1"}`,
      schemaVersion: snapshot.schemaVersion ?? "v1",
      databasePath: root.databasePath,
      root: toPathRef(root.root),
      project: snapshot.project,
      projectDirectories: snapshot.projectDirectories,
      session: snapshot.session,
      messageCount: messages.length,
      partCount: parts.length,
      rawMessageCount: messages.length,
      rawPartCount: parts.length,
      compactionParts,
    },
  };
  return ir;
}

function summaryFromSnapshot(snapshot: OpenCodeSnapshot, root: OpenCodeRoot): SessionSummary {
  const { session } = snapshot;
  const projectRef = projectRefFor(snapshot)!;
  return {
    id: `opencode:${session.id}`,
    nativeId: session.id,
    title: normalizeTitle(session.title),
    projectRef: { stableProjectKey: projectRef.stableProjectKey, name: projectRef.name },
    createdAt: isoTimestamp(session.timeCreated),
    updatedAt: isoTimestamp(session.timeUpdated, session.timeCreated),
    messageCount: snapshot.messages.length,
    model: modelLabel(session.model),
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
      schemaVersion: snapshot.schemaVersion ?? "v1",
    },
  };
}

export function listSnapshots(db: DatabaseSync, root: OpenCodeRoot, query?: SessionQuery, signal?: AbortSignal): SessionPage {
  if (detectOpenCodeSchema(db) === "v2") return listSnapshotsV2(db, root, query, signal);
  assertOpenCodeSchema(db);
  const conditions: string[] = [];
  const params: any[] = [];
  if (!query?.includeArchived) conditions.push("s.time_archived IS NULL");
  if (query?.projectId) {
    conditions.push("(s.project_id = ? OR ('opencode:' || s.project_id) = ?)");
    params.push(query.projectId, query.projectId);
  }
  if (query?.since) {
    conditions.push("s.time_updated >= ?");
    params.push(Date.parse(query.since));
  }
  if (query?.until) {
    conditions.push("s.time_updated <= ?");
    params.push(Date.parse(query.until));
  }
  if (query?.search) {
    conditions.push("(s.title LIKE ? OR s.id LIKE ? OR EXISTS (SELECT 1 FROM part pt WHERE pt.session_id = s.id AND json_extract(pt.data, '$.text') LIKE ?))");
    const needle = `%${query.search}%`;
    params.push(needle, needle, needle);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db.prepare(`
    SELECT s.id, s.time_archived AS timeArchived
    FROM session s
    ${where}
    ORDER BY s.time_updated DESC, s.time_created DESC, s.id ASC
  `).all(...params) as unknown as Array<{ id: string; timeArchived: number | null }>;
  const summaries: SessionSummary[] = [];
  for (const row of rows) {
    throwIfAborted(signal);
    const snapshot = loadSnapshot(db, row.id);
    if (snapshot) summaries.push(summaryFromSnapshot(snapshot, root));
  }
  const total = summaries.length;
  const offset = Math.max(0, Number.parseInt(query?.cursor?.replace(/^offset:/, "") ?? "0", 10) || 0);
  const limit = Math.min(1000, Math.max(1, query?.limit ?? 100));
  const page = summaries.slice(offset, offset + limit);
  return {
    sessions: page,
    nextCursor: offset + limit < total ? `offset:${offset + limit}` : null,
    snapshotId: hashCanonical({ total, ids: page.map((summary) => summary.id) }),
    total,
  };
}

export function locateSnapshot(db: DatabaseSync, ref: SessionRef): OpenCodeSnapshot | undefined {
  if (ref.nativeId) return loadSnapshot(db, ref.nativeId);
  const databasePath = typeof ref.metadata?.databasePath === "string" ? ref.metadata.databasePath : undefined;
  if (databasePath && ref.metadata?.sessionId) return loadSnapshot(db, String(ref.metadata.sessionId));
  return undefined;
}

export function databasePathFromRef(ref: SessionRef, fallback: string): string {
  if (typeof ref.metadata?.databasePath === "string") return pathRefToNative(ref.metadata.databasePath);
  if (ref.path && ref.path.absolutePath.toLowerCase().endsWith(".db")) return pathRefToNative(ref.path);
  return fallback;
}

export async function fingerprintRoot(root: OpenCodeRoot, signal?: AbortSignal): Promise<{ fingerprint: string; size: number; mtime: number }> {
  throwIfAborted(signal);
  const stat = await fs.stat(root.databasePath);
  const db = new (await import("node:sqlite")).DatabaseSync(root.databasePath, { readOnly: true });
  try {
    assertOpenCodeSchema(db);
    const sessions = db.prepare("SELECT * FROM session ORDER BY id").all();
    const value = hashCanonical(sessions);
    return { fingerprint: value, size: stat.size, mtime: Number(stat.mtimeMs) };
  } finally {
    db.close();
  }
}
