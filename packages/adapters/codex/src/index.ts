import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { defineAdapter } from "@harnessbridge/plugin-sdk";
import type { BeginWriteOptions, CommitWriteOptions, PluginContext } from "@harnessbridge/plugin-sdk";
import { IRSchema } from "@harnessbridge/protocol";
import type {
  AdapterManifest,
  Asset,
  Block,
  ContentBlock,
  Degradation,
  HarnessDetection,
  IREntry,
  IR,
  PathRef,
  PlanWriteInput,
  ReadSessionResult,
  ResumePlan,
  SessionPage,
  SessionQuery,
  SessionRef,
  VerificationReport,
  WriteOperation,
  WritePlan,
  WriteResult,
} from "@harnessbridge/protocol";
import {
  AdapterError,
  assertFileHash,
  assertSourceUnchanged,
  assertWithinRoot,
  atomicStage,
  backupFile,
  contentHash,
  defaultRoot,
  extractText,
  getEnv,
  isoFromUnknown,
  journalPathFor,
  makeDegradation,
  manifestPathFor,
  normalizeTitle,
  operationSignal,
  parseArguments,
  parseJsonLines,
  pathExists,
  pathRefToNative,
  queryRoot,
  readJsonFile,
  readSourceFile,
  removeFileIfExists,
  restoreFileBackup,
  rollbackFileJournal,
  safeId,
  sha256,
  throwIfAborted,
  toPathRef,
  walkFiles,
  writeJsonAtomic,
  type FileBackup,
  type Json,
} from "./common.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.adapter.codex",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Codex", en: "Codex" },
  description: {
    "zh-CN": "读取和写入 Codex 原生 rollout JSONL 会话",
    en: "Read and write Codex native rollout JSONL sessions",
  },
  publisher: { id: "harnessbridge", name: "HarnessBridge" },
  entrypoints: {
    windows: ["node", "dist/index.js"],
    linux: ["node", "dist/index.js"],
    macos: ["node", "dist/index.js"],
  },
  transport: "stdio-jsonrpc",
  capabilities: [
    "discover",
    "read",
    "write",
    "verify",
    "resume.native",
    "tool.calls",
    "tool.results",
    "reasoning.plaintext",
    "reasoning.opaque",
    "images.reference",
    "artifacts",
    "lineage",
    "atomic_write",
    "source_fingerprint",
  ],
  permissions: ["session.discover", "session.read", "session.write", "asset.read", "asset.write", "fs.read", "fs.write"],
  limits: {
    maxRpcFrameBytes: 16_777_216,
    maxSessionBytes: 536_870_912,
    maxAssetBytes: 104_857_600,
    maxAssetsPerSession: 10_000,
    maxEntriesPerRead: 100_000,
    operationTimeoutMs: 300_000,
    maxConcurrentOperations: 2,
  },
  compatibility: {
    core: ">=0.1.0",
    harnessVersions: [">=0.100.0"],
    testedHarnessVersions: ["0.130.0", "0.164.0-alpha.11.1"],
  },
  handoff: { markdown: true, prompt: true, referenceFile: true, maxInlineBytes: 32_768 },
  extensions: { storageRoots: ["~/.codex/sessions"], format: "rollout-jsonl" },
};

const ROOT_SUBDIR = path.join(".codex", "sessions");
const PLUGIN_ID = manifest.id;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function codexRoot(ctx: PluginContext, query?: SessionQuery): string {
  const explicit = query?.filters?.root ?? (query as { root?: unknown } | undefined)?.root ?? query?.filters?.storageRoot;
  if (explicit) return queryRoot(query, ctx, ROOT_SUBDIR);
  const env = getEnv(ctx);
  if (env.CODEX_HOME?.trim()) return path.join(env.CODEX_HOME.trim(), "sessions");
  return defaultRoot(ctx, ROOT_SUBDIR);
}

function sessionIndexPathFor(root: string): string {
  return path.join(path.dirname(root), "session_index.jsonl");
}

function mergeSessionIndex(existing: string, nativeId: string, title: string, updatedAt: string): string {
  const lines = existing.split(/\r?\n/).filter((line) => line.trim());
  const kept = lines.filter((line) => {
    try {
      const record = JSON.parse(line) as Json;
      return record.id !== nativeId;
    } catch {
      return true;
    }
  });
  kept.push(JSON.stringify({ id: nativeId, thread_name: title, updated_at: updatedAt }));
  return kept.join("\n") + "\n";
}

async function readCodexTitleIndex(ctx: PluginContext, root: string, signal?: AbortSignal): Promise<Map<string, { title: string; updatedAt?: string }>> {
  const indexPath = path.join(path.dirname(root), "session_index.jsonl");
  const result = new Map<string, { title: string; updatedAt?: string }>();
  if (!(await pathExists(indexPath))) return result;
  try {
    const { bytes } = await readSourceFile(indexPath, signal);
    const { records } = parseJsonLines(bytes.toString("utf8"), indexPath);
    for (const record of records) {
      const id = typeof record.id === "string" ? record.id : undefined;
      const title = typeof record.thread_name === "string" ? normalizeTitle(record.thread_name, "") : "";
      if (!id || !title) continue;
      result.set(id, { title, ...(typeof record.updated_at === "string" ? { updatedAt: isoFromUnknown(record.updated_at) } : {}) });
    }
  } catch (error) {
    if (error instanceof AdapterError && error.code === "OPERATION_CANCELLED") throw error;
    ctx.log?.warn("Failed to read Codex session index", { indexPath, error: String(error) });
  }
  return result;
}

function payloadOf(record: Json): Json {
  return record.payload && typeof record.payload === "object" ? (record.payload as Json) : {};
}

function isCodexContextText(text: string): boolean {
  return /^\s*(# AGENTS\.md instructions|<environment_context>|# Files pasted by the user:)/i.test(text);
}

function codexContent(content: unknown, sessionId: string, sourcePath: string, assets: Asset[], degradations: Degradation[]): ContentBlock[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: ContentBlock[] = [];
  content.forEach((raw, index) => {
    if (typeof raw === "string") {
      out.push({ type: "text", text: raw });
      return;
    }
    if (!raw || typeof raw !== "object") {
      out.push({ type: "unknown", originalType: "codex:invalid-content", data: raw });
      return;
    }
    const block = raw as Json;
    if (["input_text", "output_text", "summary_text", "text"].includes(String(block.type)) && typeof block.text === "string") {
      out.push({ type: "text", text: block.text });
    } else if (block.type === "input_image" || block.type === "image") {
      const assetId = `codex-image:${sessionId}:${sha256(JSON.stringify(block)).slice(0, 24)}`;
      const imageUrl = typeof block.image_url === "string" ? block.image_url : undefined;
      const dataUrl = imageUrl ? /^data:([^;]+);base64,([\s\S]+)$/i.exec(imageUrl) : undefined;
      const base64 = dataUrl?.[2] ?? (typeof block.data === "string" ? block.data : typeof block.b64_json === "string" ? block.b64_json : undefined);
      const mediaType = dataUrl?.[1] ?? (typeof block.mimeType === "string" ? block.mimeType : "application/octet-stream");
      if (base64) {
        const bytes = Buffer.from(base64, "base64");
        assets.push({
          id: assetId,
          kind: "image",
          name: typeof block.name === "string" ? block.name : `image-${index + 1}`,
          mediaType,
          size: bytes.length,
          sha256: sha256(bytes),
          storage: { mode: "inline", inlineBase64: base64 },
        });
      } else {
        assets.push({
          id: assetId,
          kind: "image",
          name: typeof block.name === "string" ? block.name : `image-${index + 1}`,
          mediaType,
          size: Number(block.size ?? 0),
          sha256: sha256(JSON.stringify(imageUrl ?? block)),
          storage: { mode: "reference", reference: { assetId } },
        });
        degradations.push(makeDegradation(`${sourcePath}:image:${index}`, "Codex image preserved as external reference", 1, "placeholder", "info", "images.reference"));
      }
      out.push({ type: "image", assetId });
    } else {
      out.push({ type: "unknown", originalType: `codex:${String(block.type ?? "unknown")}`, data: block });
      degradations.push(makeDegradation(`${sourcePath}:content:${index}`, `Unsupported Codex content block: ${String(block.type ?? "unknown")}`));
    }
  });
  return out;
}

function codexBlocks(content: unknown, sessionId: string, sourcePath: string, assets: Asset[], degradations: Degradation[]): Block[] {
  return codexContent(content, sessionId, sourcePath, assets, degradations) as Block[];
}

interface CodexProjectAssignment {
  projectId: string;
  name: string;
  roots: string[];
  mode: "chat" | "project";
  confidence: "sqlite" | "global" | "projectless";
}

async function readCodexProjectIndex(ctx: PluginContext, root: string): Promise<Map<string, CodexProjectAssignment>> {
  const assignments = new Map<string, CodexProjectAssignment>();
  const codexHome = path.basename(root).toLowerCase() === "sessions" ? path.dirname(root) : root;
  const globalPath = path.join(codexHome, ".codex-global-state.json");
  const globalState = (await readJsonFile<Record<string, unknown>>(globalPath).catch(() => ({}))) as Record<string, unknown>;
  const localProjects = globalState["local-projects"] && typeof globalState["local-projects"] === "object"
    ? globalState["local-projects"] as Record<string, unknown>
    : {};
  const threadAssignments = globalState["thread-project-assignments"] && typeof globalState["thread-project-assignments"] === "object"
    ? globalState["thread-project-assignments"] as Record<string, unknown>
    : {};
  const projectless = new Set(Array.isArray(globalState["projectless-thread-ids"]) ? globalState["projectless-thread-ids"].map(String) : []);
  const legacyMaps = globalState["app-server-project-id-by-legacy-project-id-by-host"] && typeof globalState["app-server-project-id-by-legacy-project-id-by-host"] === "object"
    ? Object.values(globalState["app-server-project-id-by-legacy-project-id-by-host"] as Record<string, unknown>)
    : [];
  const legacyToSqlite = new Map<string, string>();
  for (const value of legacyMaps) {
    if (!value || typeof value !== "object") continue;
    for (const [legacyId, sqliteId] of Object.entries(value as Record<string, unknown>)) {
      if (typeof sqliteId === "string") legacyToSqlite.set(legacyId, sqliteId);
    }
  }

  const sqlitePath = path.join(codexHome, "state_5.sqlite");
  if (await pathExists(sqlitePath)) {
    let db: any;
    try {
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
      db = new DatabaseSync(sqlitePath, { readOnly: true });
      const tables = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as any[]).map((row) => String(row.name)));
      const projects = new Map<string, { name: string; roots: string[] }>();
      if (tables.has("projects")) {
        for (const row of db.prepare("SELECT id, name FROM projects").all() as any[]) {
          projects.set(String(row.id), { name: String(row.name ?? row.id), roots: [] });
        }
      }
      if (tables.has("project_roots")) {
        for (const row of db.prepare("SELECT project_id, path FROM project_roots").all() as any[]) {
          const project = projects.get(String(row.project_id));
          if (project && typeof row.path === "string") project.roots.push(row.path);
        }
      }
      if (tables.has("threads")) {
        const columns = new Set((db.prepare("PRAGMA table_info(threads)").all() as any[]).map((row) => String(row.name)));
        if (columns.has("id") && columns.has("project_id")) {
          for (const row of db.prepare("SELECT id, project_id FROM threads WHERE project_id IS NOT NULL AND project_id <> ''").all() as any[]) {
            const projectId = String(row.project_id);
            const project = projects.get(projectId);
            assignments.set(String(row.id), { projectId, name: project?.name ?? projectId, roots: project?.roots ?? [], mode: "project", confidence: "sqlite" });
          }
        }
      }
    } catch {
      // Global state below remains a valid fallback.
    } finally {
      db?.close();
    }
  }

  for (const [threadId, rawAssignment] of Object.entries(threadAssignments)) {
    if (assignments.has(threadId)) continue;
    const assignment = rawAssignment && typeof rawAssignment === "object" ? rawAssignment as Record<string, unknown> : {};
    const legacyId = typeof assignment.projectId === "string" ? assignment.projectId : typeof rawAssignment === "string" ? rawAssignment : "";
    if (!legacyId) continue;
    const projectId = legacyToSqlite.get(legacyId) ?? legacyId;
    const local = localProjects[legacyId] && typeof localProjects[legacyId] === "object" ? localProjects[legacyId] as Record<string, unknown> : {};
    const name = typeof local.name === "string" ? local.name : projectId;
    const roots = Array.isArray(local.rootPaths) ? local.rootPaths.filter((value): value is string => typeof value === "string") : [];
    assignments.set(threadId, { projectId, name, roots, mode: "project", confidence: "global" });
  }
  for (const threadId of projectless) {
    if (!assignments.has(threadId)) assignments.set(threadId, { projectId: "", name: "未分配项目", roots: [], mode: "chat", confidence: "projectless" });
  }
  return assignments;
}

async function listCodexStateSessions(root: string, projectIndex: Map<string, CodexProjectAssignment>, knownFiles: Set<string>): Promise<Map<string, SessionPage["sessions"][number]>> {
  const summaries = new Map<string, SessionPage["sessions"][number]>();
  const codexHome = path.basename(root).toLowerCase() === "sessions" ? path.dirname(root) : root;
  const sqlitePath = path.join(codexHome, "state_5.sqlite");
  if (!await pathExists(sqlitePath)) return summaries;
  let db: any;
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
    db = new DatabaseSync(sqlitePath, { readOnly: true });
    const tables = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as any[]).map((row) => String(row.name)));
    if (!tables.has("threads")) return summaries;
    const rows = db.prepare("SELECT * FROM threads").all() as any[];
    const parentById = new Map<string, string>();
    for (const row of rows) {
      try {
        const sourceValue = typeof row.source === "string" ? JSON.parse(row.source) : row.source;
        const parentThreadId = sourceValue?.subagent?.thread_spawn?.parent_thread_id;
        if (typeof parentThreadId === "string" && parentThreadId) parentById.set(String(row.id), parentThreadId);
      } catch {
        // No structured parent id.
      }
    }
    const resolveRoot = (threadId: string): string => {
      const seen = new Set<string>();
      let current = threadId;
      while (parentById.has(current) && !seen.has(current)) {
        seen.add(current);
        current = parentById.get(current)!;
      }
      return current;
    };
    for (const row of rows) {
      const nativeId = String(row.id ?? "");
      if (!nativeId) continue;
      let rolloutPath = typeof row.rollout_path === "string" ? row.rollout_path : "";
      if (!rolloutPath || /backup/i.test(rolloutPath)) continue;
      const normalizedPath = path.normalize(rolloutPath).toLowerCase();
      if (!knownFiles.has(normalizedPath) && knownFiles.has(path.normalize(`${rolloutPath}.zst`).toLowerCase())) rolloutPath = `${rolloutPath}.zst`;
      if (!knownFiles.has(path.normalize(rolloutPath).toLowerCase())) continue;
      const rootSessionId = resolveRoot(String(row.attached_thread_parent_id ?? nativeId));
      const sessionKind = rootSessionId !== nativeId || row.thread_source === "subagent" ? "subagent" as const : "main" as const;
      const project = projectIndex.get(nativeId) ?? projectIndex.get(rootSessionId);
      const cwd = typeof row.cwd === "string" ? toPathRef(row.cwd.replace(/^\\\\\?\\/, "")) : undefined;
      const createdMs = Number(row.created_at_ms ?? (Number(row.created_at ?? 0) * 1000)) || Date.now();
      const updatedMs = Number(row.updated_at_ms ?? (Number(row.updated_at ?? 0) * 1000)) || createdMs;
      const title = normalizeTitle(row.title || row.name || row.first_user_message || nativeId, nativeId);
      summaries.set(nativeId, {
        id: nativeId,
        nativeId,
        title,
        projectRef: project?.mode === "project"
          ? { stableProjectKey: `codex-project:${project.projectId}`, name: project.name }
          : { stableProjectKey: `codex:${cwd?.absolutePath ?? root}`, name: cwd ? path.basename(cwd.absolutePath) : path.basename(root) },
        createdAt: new Date(createdMs).toISOString(),
        updatedAt: new Date(updatedMs).toISOString(),
        model: typeof row.model === "string" ? row.model : undefined,
        lifecycle: row.archived ? "archived" : "active",
        sourcePresence: "present",
        sessionKind,
        sessionMode: project?.mode,
        path: { ...toPathRef(rolloutPath), exists: true, resolution: "realpath" },
        metadata: {
          root,
          projectId: project?.projectId ?? project?.name,
          projectConfidence: project?.confidence,
          rootSessionId,
          sessionMode: project?.mode,
          source: row.source,
          threadSource: row.thread_source,
        },
      });
    }
  } catch {
    // File scan fallback remains available.
  } finally {
    db?.close();
  }
  return summaries;
}

function parseCodexFile(filePath: string, root: string, bytes: Buffer, project?: CodexProjectAssignment): { ir: IR; summary: SessionPage["sessions"][number] } {
  const { records, degradations } = parseJsonLines(bytes.toString("utf8"), filePath);
  const metaRecord = records.find((record) => record.type === "session_meta");
  const meta = payloadOf(metaRecord ?? {});
  const schemaVersions = [...new Set([
    ...records.flatMap((record) => [record.schemaVersion, record.schema_version, payloadOf(record).schemaVersion, payloadOf(record).schema_version]),
    meta.schemaVersion,
    meta.schema_version,
  ].filter((value) => value !== undefined).map(String))];
  for (const schemaVersion of schemaVersions) {
    if (schemaVersion !== "1") {
      degradations.push(makeDegradation(
        `${filePath}:schema-version`,
        `Unknown Codex private schema version ${schemaVersion}; using compatible rollout event mapping`,
        1,
        "text-fallback",
        "warning",
        "native_version_pinning",
        { schemaVersion, supportedSchemaVersion: 1 },
      ));
    }
  }
  const nativeSchemaVersion = schemaVersions[0];
  const fileNameId = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(path.basename(filePath))?.[1];
  const rootSessionId = safeId(meta.session_id ?? meta.id ?? fileNameId ?? path.basename(filePath).replace(/\.jsonl(?:\.zst)?$/i, ""));
  const nativeId = safeId(meta.id ?? rootSessionId);
  const sessionKind = nativeId !== rootSessionId ? "subagent" as const : "main" as const;
  const cwdValue = meta.cwd ?? records.find((record) => typeof payloadOf(record).cwd === "string")?.payload?.cwd;
  const cwd = typeof cwdValue === "string" ? toPathRef(cwdValue) : undefined;
  const hasResponseUser = records.some((record) => record.type === "response_item" && payloadOf(record).type === "message" && payloadOf(record).role === "user");
  const hasResponseAssistant = records.some((record) => record.type === "response_item" && payloadOf(record).type === "message" && payloadOf(record).role === "assistant");
  const hasResponseReasoning = records.some((record) => record.type === "response_item" && payloadOf(record).type === "reasoning");
  const assets: Asset[] = [];
  const entries: IREntry[] = [];
  const seenToolCalls = new Set<string>();
  let title = nativeId;
  let model = typeof meta.model === "string" ? meta.model : undefined;
  let createdAt: string | undefined;
  let updatedAt: string | undefined;

  const push = (role: IREntry["role"], blocks: Block[], record: Json, nativeType: string, timestamp?: string) => {
    entries.push({
      id: `entry-${randomUUID()}`,
      seq: entries.length,
      role,
      blocks,
      createdAt: timestamp,
      model: typeof payloadOf(record).model === "string" ? payloadOf(record).model : undefined,
      source: {
        eventId: typeof payloadOf(record).id === "string" ? payloadOf(record).id : undefined,
        sequence: typeof record.ordinal === "number" ? record.ordinal : entries.length,
        nativeType,
      },
      visibility: role === "system" ? "internal" : "model",
    });
  };

  for (const record of records) {
    const timestamp = typeof record.timestamp === "string" ? isoFromUnknown(record.timestamp) : undefined;
    if (timestamp) {
      createdAt ??= timestamp;
      updatedAt = timestamp;
    }
    const payload = payloadOf(record);
    if (record.type === "session_meta") continue;
    if (record.type === "turn_context") {
      if (typeof payload.model === "string") model = payload.model;
      continue;
    }
    if (record.type === "event_msg") {
      if (payload.type === "user_message" && !hasResponseUser) {
        const text = typeof payload.message === "string" ? payload.message : extractText(payload.message);
        if (title === nativeId && !isCodexContextText(text)) title = normalizeTitle(text, nativeId);
        push("user", text ? [{ type: "text", text }] : [], record, "event_msg:user_message", timestamp);
      } else if (payload.type === "agent_message" && !hasResponseAssistant) {
        const text = typeof payload.message === "string" ? payload.message : extractText(payload.message);
        push("assistant", text ? [{ type: "text", text }] : [], record, "event_msg:agent_message", timestamp);
      } else if (payload.type === "agent_reasoning") {
        if (!hasResponseReasoning) {
          const text = typeof payload.text === "string" ? payload.text : extractText(payload.text);
          push("assistant", [{ type: "reasoning", text: text || undefined, visibility: text ? "plaintext" : "opaque" }], record, "event_msg:agent_reasoning", timestamp);
        }
      } else if (payload.type === "user_message" || payload.type === "agent_message") {
        // Duplicate of a response_item message; response_item is authoritative.
      } else if (!["task_started", "task_complete", "token_count", "thread_settings_applied", "item_completed"].includes(String(payload.type))) {
        degradations.push(makeDegradation(`${filePath}:${record.ordinal ?? entries.length}`, `Codex event_msg preserved as degradation: ${String(payload.type ?? "unknown")}`, 1, "skip", "info"));
      }
      continue;
    }
    if (record.type !== "response_item") {
      degradations.push(makeDegradation(`${filePath}:${record.ordinal ?? entries.length}`, `Skipped Codex record type: ${String(record.type ?? "unknown")}`, 1, "skip", "info"));
      continue;
    }
    if (payload.type === "message") {
      const role = payload.role === "developer" ? "system" : payload.role;
      if (!["user", "assistant", "system"].includes(String(role))) continue;
      const blocks = codexBlocks(payload.content, nativeId, filePath, assets, degradations);
      if (role === "user" && title === nativeId && !isCodexContextText(extractText(payload.content))) title = normalizeTitle(extractText(payload.content), nativeId);
      push(role as IREntry["role"], blocks, record, "response_item:message", timestamp);
    } else if (payload.type === "reasoning") {
      const summary = extractText(payload.summary);
      const body = extractText(payload.content);
      const text = [summary, body].filter(Boolean).join("\n");
      const encrypted = typeof payload.encrypted_content === "string" ? payload.encrypted_content : undefined;
      push("assistant", [{ type: "reasoning", text: text || undefined, encrypted, visibility: text ? "plaintext" : "opaque" }], record, "response_item:reasoning", timestamp);
    } else if (["function_call", "local_shell_call", "custom_tool_call"].includes(String(payload.type))) {
      const id = String(payload.call_id ?? payload.id ?? randomUUID());
      seenToolCalls.add(id);
      push(
        "assistant",
        [{ type: "tool_call", id, name: String(payload.name ?? "tool"), arguments: parseArguments(payload.input ?? payload.arguments ?? payload.action ?? {}) }],
        record,
        `response_item:${String(payload.type)}`,
        timestamp,
      );
    } else if (["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(String(payload.type))) {
      const toolCallId = String(payload.call_id ?? "");
      if (!toolCallId || !seenToolCalls.has(toolCallId)) {
        push("user", [{ type: "unknown", originalType: "codex:orphan-tool-result", data: payload }], record, `response_item:${String(payload.type)}`, timestamp);
        degradations.push(makeDegradation(`${filePath}:${record.ordinal ?? entries.length}`, "Codex tool result has no preceding tool call", 1, "skip", "warning", "tool.results"));
      } else {
        push(
          "user",
          [{ type: "tool_result", toolCallId, content: codexContent(payload.output, nativeId, filePath, assets, degradations), isError: Boolean(payload.is_error ?? payload.isError) }],
          record,
          `response_item:${String(payload.type)}`,
          timestamp,
        );
      }
    } else {
      push("system", [{ type: "unknown", originalType: `codex:${String(payload.type ?? "unknown")}`, data: payload }], record, `response_item:${String(payload.type)}`, timestamp);
      degradations.push(makeDegradation(`${filePath}:${record.ordinal ?? entries.length}`, `Unsupported Codex response_item: ${String(payload.type ?? "unknown")}`));
    }
  }

  const created = createdAt ?? isoFromUnknown(meta.timestamp, new Date(0).toISOString());
  const fingerprint = sha256(bytes);
  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: nativeId,
      source: {
        sourceInstanceId: "local",
        pluginId: PLUGIN_ID,
        pluginVersion: manifest.version,
        harnessId: "codex",
        nativeId,
        nativeVersion: typeof meta.cli_version === "string" ? meta.cli_version : undefined,
        locator: { filePath, root, sessionId: nativeId },
        sourceRoot: toPathRef(root),
        pathNamespace: toPathRef(root).namespace,
        sourceRevision: {
          algorithm: "sha256",
          value: fingerprint,
          strategy: "content",
          size: bytes.length,
          mtime: 0,
          eventCount: records.length,
          computedAt: new Date().toISOString(),
        },
        fingerprint: { algorithm: "sha256", value: fingerprint },
      },
      title,
      createdAt: created,
      updatedAt: updatedAt ?? created,
      sessionKind,
      sessionMode: project?.mode,
      lifecycle: "active",
      sourcePresence: "present",
      cwd,
      cwdHistory: cwd ? [cwd] : [],
      projectRef: project?.mode === "project"
        ? {
            stableProjectKey: `codex-project:${project.projectId}`,
            projectId: project.projectId,
            sourceInstanceId: "local",
            name: project.name,
            rootPath: project.roots[0] ? toPathRef(project.roots[0]) : cwd,
            observedPaths: project.roots.map((value) => toPathRef(value)),
          }
        : {
            stableProjectKey: `codex:${cwd?.absolutePath ?? root}`,
            sourceInstanceId: "local",
            name: cwd ? path.basename(cwd.absolutePath) : path.basename(root),
            rootPath: cwd,
            observedPaths: cwd ? [cwd] : [],
          },
      model,
      ...(sessionKind === "subagent" ? { lineage: { parentSessionId: rootSessionId, relation: "spawn" as const } } : {}),
      metadata: {
        originator: meta.originator,
        source: meta.source,
        modelProvider: meta.model_provider,
        recordCount: records.length,
        rootSessionId,
        sessionMode: project?.mode,
        projectConfidence: project?.confidence,
      },
    },
    entries,
    assets,
    degradations,
    extensions: { nativeFormat: /\.jsonl\.zst$/i.test(filePath) ? "codex-rollout-jsonl-zstd" : "codex-rollout-jsonl", sessionMeta: meta, ...(nativeSchemaVersion ? { nativeSchemaVersion } : {}) },
  };
  return {
    ir,
    summary: {
      id: nativeId,
      nativeId,
      title,
      projectRef: ir.session.projectRef ? { stableProjectKey: ir.session.projectRef.stableProjectKey, name: ir.session.projectRef.name } : undefined,
      createdAt: created,
      updatedAt: updatedAt ?? created,
      messageCount: entries.length,
      model,
      lifecycle: "active",
      sourcePresence: "present",
      sessionKind,
      sessionMode: project?.mode,
      path: { ...toPathRef(filePath), exists: true, resolution: "realpath" },
      metadata: {
        root,
        projectId: ir.session.projectRef?.projectId ?? ir.session.projectRef?.stableProjectKey,
        projectConfidence: project?.confidence,
        rootSessionId,
        sessionMode: project?.mode,
      },
    },
  };
}

async function readCodexBytes(filePath: string, signal?: AbortSignal): Promise<{ bytes: Buffer; stat: Awaited<ReturnType<typeof readSourceFile>>["stat"] }> {
  const { bytes, stat } = await readSourceFile(filePath, signal);
  return { bytes: /\.jsonl\.zst$/i.test(filePath) ? zstdDecompressSync(bytes) : bytes, stat };
}

async function resolveCodexFile(ctx: PluginContext, ref: SessionRef, root = codexRoot(ctx), signal?: AbortSignal): Promise<{ filePath: string; root: string }> {
  if (ref.path) {
    const filePath = await assertWithinRoot(root, ref.path, ctx);
    if (!(await pathExists(filePath))) throw new AdapterError("SOURCE_NOT_FOUND", `Codex session not found: ${filePath}`);
    return { filePath, root };
  }
  const nativeId = ref.nativeId ?? ref.metadata?.sessionId;
  if (!nativeId) throw new AdapterError("SOURCE_NOT_FOUND", "Codex session reference has no nativeId or path");
  const codexHome = path.basename(root).toLowerCase() === "sessions" ? path.dirname(root) : root;
  const statePath = path.join(codexHome, "state_5.sqlite");
  if (await pathExists(statePath)) {
    let db: any;
    try {
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
      db = new DatabaseSync(statePath, { readOnly: true });
      const row = db.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(nativeId) as any;
      const candidate = typeof row?.rollout_path === "string" ? row.rollout_path : "";
      if (candidate && await pathExists(candidate)) return { filePath: candidate, root };
      if (candidate && await pathExists(`${candidate}.zst`)) return { filePath: `${candidate}.zst`, root };
    } catch {
      // Fall through to the file scan for older Codex layouts.
    } finally {
      db?.close();
    }
  }
  const files = await walkFiles(root, (name) => /^rollout-.*\.jsonl(?:\.zst)?$/i.test(name) && !/backup/i.test(name), signal);
  const direct = files.find((filePath) => path.basename(filePath).includes(String(nativeId)));
  if (direct) return { filePath: direct, root };
  for (const filePath of files) {
    try {
      const { bytes } = await readCodexBytes(filePath, signal);
      const first = bytes.toString("utf8").split(/\r?\n/).find((line) => line.includes('"session_meta"'));
      if (first) {
        const meta = payloadOf(JSON.parse(first));
        if (meta.session_id === nativeId || meta.id === nativeId) return { filePath, root };
      }
    } catch (error) {
      if (signal?.aborted) throwIfAborted(signal);
      // Continue scanning; readSession performs the authoritative parse.
    }
  }
  throw new AdapterError("SOURCE_NOT_FOUND", `Codex session not found: ${String(nativeId)}`);
}

async function resolveTargetCwd(
  ctx: PluginContext,
  ir: IR,
  target: SessionRef,
  options: PlanWriteInput["options"],
  root: string,
): Promise<string> {
  const explicitPath = options?.targetPath?.trim();
  const targetProjectId = options?.targetProjectId ?? target.projectId ?? (typeof target.metadata?.targetProjectId === "string" ? target.metadata.targetProjectId : undefined);
  if (options?.targetMode === "choose-existing" && targetProjectId) {
    const page = await adapter.listSessions(ctx, { projectId: targetProjectId, limit: 1, filters: { root } });
    const existing = page.sessions[0];
    if (!existing) throw new AdapterError("TARGET_NOT_FOUND", `Codex project not found: ${targetProjectId}`);
    const read = await adapter.readSession(ctx, {
      pluginId: PLUGIN_ID,
      nativeId: existing.nativeId,
      path: existing.path,
      metadata: { ...(existing.metadata ?? {}), root },
    });
    const cwd = read.ir.session.cwd?.absolutePath ?? read.ir.session.projectRef?.rootPath?.absolutePath;
    if (!cwd) throw new AdapterError("TARGET_NOT_FOUND", `Codex project has no workspace path: ${targetProjectId}`);
    if (explicitPath && path.resolve(pathRefToNative(explicitPath, ctx)) !== path.resolve(cwd)) {
      throw new AdapterError("TARGET_WRITE_CONFLICT", "Codex targetProjectId resolves to a different workspace path", {
        projectId: targetProjectId,
        selectedPath: pathRefToNative(explicitPath, ctx),
        existingPath: cwd,
      });
    }
    return cwd;
  }
  if (explicitPath) return pathRefToNative(explicitPath, ctx);

  const metadataCwd = target.metadata?.cwd;
  if (metadataCwd) return pathRefToNative(metadataCwd as string | PathRef, ctx);
  return ir.session.cwd?.absolutePath ?? ir.session.projectRef?.rootPath?.absolutePath ?? process.cwd();
}

function targetLayout(ctx: PluginContext, ir: IR, target: SessionRef, cwd = ir.session.cwd?.absolutePath ?? ir.session.projectRef?.rootPath?.absolutePath ?? process.cwd()) {
  const policy = (target.metadata?.policy ?? {}) as Json;
  const root = pathRefToNative((policy.root ?? target.metadata?.root ?? codexRoot(ctx)) as string | PathRef, ctx);
  const requestedId = String(target.nativeId ?? "").trim();
  let nativeId: string;
  if (requestedId) {
    if (!UUID_RE.test(requestedId)) {
      throw new AdapterError("INVALID_NATIVE_FORMAT", `Codex target id must be a UUID: ${requestedId}`);
    }
    nativeId = requestedId.toLowerCase();
  } else {
    const sourceId = String(ir.session.source.nativeId ?? "").trim();
    if (UUID_RE.test(sourceId)) {
      nativeId = sourceId.toLowerCase();
    } else {
      const digest = sha256(contentHash({ sourceId, root, cwd, createdAt: isoFromUnknown(ir.session.createdAt) }));
      nativeId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
    }
  }
  const createdAt = isoFromUnknown(ir.session.createdAt);
  const date = new Date(createdAt);
  const stamp = createdAt.replace(/:/g, "-").replace(/\.\d{3}Z$/, "");
  const targetPath = path.join(root, String(date.getUTCFullYear()), String(date.getUTCMonth() + 1).padStart(2, "0"), String(date.getUTCDate()).padStart(2, "0"), `rollout-${stamp}-${nativeId}.jsonl`);
  return { root, cwd, nativeId, targetPath, manifestPath: manifestPathFor(targetPath) };
}

function resolveCodexPolicy(target: SessionRef, options: PlanWriteInput["options"]): { approvalPolicy: string; sandboxPolicy: Json } {
  const targetPolicy = (target.metadata?.policy ?? {}) as Json;
  const optionPolicy = (options?.policy ?? {}) as Json;
  const requested = optionPolicy.approvalPolicy ?? optionPolicy.approval_policy ?? targetPolicy.approvalPolicy ?? targetPolicy.approval_policy;
  const approvalPolicy = typeof requested === "string" && requested.trim() ? requested.trim() : "on-request";
  if (!["never", "on-request", "on-failure", "untrusted"].includes(approvalPolicy)) {
    throw new AdapterError("INVALID_CONFIG", `Unsupported Codex approval policy: ${approvalPolicy}`);
  }
  const sandboxPolicy = optionPolicy.sandboxPolicy ?? optionPolicy.sandbox_policy ?? targetPolicy.sandboxPolicy ?? targetPolicy.sandbox_policy ?? { type: "workspace-write" };
  if (!sandboxPolicy || typeof sandboxPolicy !== "object" || Array.isArray(sandboxPolicy)) {
    throw new AdapterError("INVALID_CONFIG", "Codex sandboxPolicy must be an object");
  }
  return { approvalPolicy, sandboxPolicy: sandboxPolicy as Json };
}

function textFromBlocks(blocks: Block[], degradations: Degradation[]): string {
  return blocks
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "reasoning") return block.text ?? "";
      if (block.type === "image" || block.type === "artifact") {
        degradations.push(makeDegradation(`write:${block.assetId}`, `${block.type} written as reference placeholder`, 1, "text-fallback", "warning"));
        return `[${block.type}:${block.assetId}]`;
      }
      if (block.type === "unknown") {
        degradations.push(makeDegradation(`write:${block.originalType}`, "Unknown block written as text placeholder", 1, "text-fallback", "warning"));
        return `[unknown:${block.originalType}]`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function nativeMessageContent(blocks: Block[], role: "user" | "assistant" | "system", degradations: Degradation[]): Json[] {
  const content: Json[] = [];
  for (const block of blocks) {
    if (block.type === "text") content.push({ type: role === "assistant" ? "output_text" : "input_text", text: block.text });
    else if (block.type === "image") {
      content.push({ type: "input_image", image_url: `asset:${block.assetId}` });
      degradations.push(makeDegradation(`write:${block.assetId}`, "Image written as asset URI reference", 1, "placeholder", "info", "images.reference"));
    } else if (block.type === "artifact") content.push({ type: "input_text", text: `[artifact:${block.assetId}]` });
    else content.push({ type: "input_text", text: `[${block.type}]` });
  }
  return content;
}

function serializeCodex(
  ir: IR,
  layout: ReturnType<typeof targetLayout>,
  policy: { approvalPolicy: string; sandboxPolicy: Json } = { approvalPolicy: "on-request", sandboxPolicy: { type: "workspace-write" } },
): { text: string; degradations: Degradation[]; targetRecordCount: number } {
  const lines: string[] = [];
  const degradations: Degradation[] = [];
  const createdAt = isoFromUnknown(ir.session.createdAt);
  const meta = (ir.extensions?.sessionMeta ?? {}) as Json;
  lines.push(JSON.stringify({
    timestamp: createdAt,
    ordinal: 0,
    type: "session_meta",
    payload: {
      ...meta,
      id: layout.nativeId,
      session_id: layout.nativeId,
      timestamp: createdAt,
      cwd: layout.cwd,
      originator: "harnessbridge",
      cli_version: typeof meta.cli_version === "string" && meta.cli_version.trim() ? meta.cli_version : "0.0.0",
      source: "cli",
      model_provider: typeof meta.model_provider === "string" && meta.model_provider.trim() ? meta.model_provider : "openai",
      instructions: meta.instructions ?? null,
    },
  }));
  lines.push(JSON.stringify({
    timestamp: createdAt,
    ordinal: 1,
    type: "turn_context",
    payload: { cwd: layout.cwd, model: ir.session.model ?? "migrated", approval_policy: policy.approvalPolicy, sandbox_policy: policy.sandboxPolicy, summary: "auto" },
  }));
  let ordinal = 2;
  const push = (timestamp: string, type: string, payload: Json) => {
    lines.push(JSON.stringify({ timestamp, ordinal: ordinal++, type, payload }));
  };
  for (const entry of ir.entries) {
    const timestamp = entry.createdAt ?? ir.session.updatedAt ?? createdAt;
    let messageBlocks: Block[] = [];
    const flushMessage = () => {
      if (messageBlocks.length === 0) return;
      const text = messageBlocks
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      if (entry.role !== "system" && text) {
        push(timestamp, "event_msg", entry.role === "user"
          ? { type: "user_message", message: text }
          : { type: "agent_message", message: text });
      }
      push(timestamp, "response_item", {
        type: "message",
        id: `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        role: entry.role,
        content: nativeMessageContent(messageBlocks, entry.role, degradations),
      });
      messageBlocks = [];
    };

    if (entry.blocks.length === 0) {
      push(timestamp, "response_item", {
        type: "message",
        id: `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        role: entry.role,
        content: [],
      });
      continue;
    }

    for (const block of entry.blocks) {
      if (block.type === "reasoning") {
        flushMessage();
        if (block.text) push(timestamp, "event_msg", { type: "agent_reasoning", text: block.text });
        push(timestamp, "response_item", {
          type: "reasoning",
          summary: block.text ? [{ type: "summary_text", text: block.text }] : [],
          content: [],
          encrypted_content: block.encrypted ?? null,
        });
      } else if (block.type === "tool_call") {
        flushMessage();
        push(timestamp, "response_item", {
          type: "function_call",
          id: `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          call_id: block.id,
          name: block.name,
          arguments: typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {}),
        });
      } else if (block.type === "tool_result") {
        flushMessage();
        const output = block.content.map((item) => {
          if (item.type === "text") return item.text;
          degradations.push(makeDegradation(`write:tool-result:${block.toolCallId}`, `Codex tool result ${item.type} written as text placeholder`, 1, "text-fallback", "warning", "tool.results"));
          return `[${item.type}]`;
        }).join("\n");
        push(timestamp, "response_item", {
          type: "function_call_output",
          call_id: block.toolCallId,
          output,
          ...(block.isError ? { is_error: true } : {}),
        });
      } else if (block.type === "text" || block.type === "image" || block.type === "artifact") {
        messageBlocks.push(block);
      } else {
        flushMessage();
        push(timestamp, "response_item", {
          type: "message",
          id: `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          role: entry.role,
          content: nativeMessageContent([block], entry.role, degradations),
        });
      }
    }
    flushMessage();
  }
  return { text: lines.join("\n") + "\n", degradations, targetRecordCount: lines.length };
}

async function validateWritePlan(ctx: PluginContext, plan: WritePlan, expectedPlanHash: string): Promise<{ ext: Json; targetPath: string; manifestPath: string; targetRoot: string }> {
  const ext = plan.extensions ?? {};
  const { planHash: recordedPlanHash, ...extensionsWithoutHash } = ext;
  const computedPlanHash = contentHash({ ...plan, extensions: extensionsWithoutHash });
  if (!expectedPlanHash || recordedPlanHash !== expectedPlanHash || computedPlanHash !== expectedPlanHash) {
    throw new AdapterError("SOURCE_CHANGED", "Codex write plan hash does not match its contents", {
      expected: expectedPlanHash,
      recorded: recordedPlanHash,
      computed: computedPlanHash,
    });
  }
  const ir = ext.ir as IR;
  if (!ir) throw new AdapterError("INVALID_NATIVE_FORMAT", "Codex write plan is missing IR");
  IRSchema.parse(ir);
  const targetPath = String(ext.targetPath ?? "");
  const manifestPath = String(ext.manifestPath ?? manifestPathFor(targetPath));
  const targetRoot = path.resolve(String(ext.targetRoot ?? ""));
  if (!targetPath || !targetRoot) throw new AdapterError("INVALID_NATIVE_FORMAT", "Codex write plan is missing target paths");
  const expectedLayout = targetLayout(ctx, ir, plan.target, String(ext.cwd ?? ""));
  if (String(ext.nativeId ?? "") !== expectedLayout.nativeId || path.resolve(targetPath) !== path.resolve(expectedLayout.targetPath) || path.resolve(manifestPath) !== path.resolve(expectedLayout.manifestPath) || targetRoot !== path.resolve(expectedLayout.root)) {
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Codex write plan target layout is inconsistent");
  }
  if (!plan.target.path || path.resolve(pathRefToNative(plan.target.path, ctx)) !== path.resolve(targetPath)) {
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Codex write plan target path does not match plan.target.path");
  }
  const expectedIndexPath = sessionIndexPathFor(expectedLayout.root);
  const expectedIndexTitle = normalizeTitle(ir.session.title ?? "", "");
  const expectedIndexWrite = Boolean(expectedIndexTitle && expectedIndexTitle !== expectedLayout.nativeId);
  if (String(ext.sessionIndexPath ?? "") !== expectedIndexPath || String(ext.sessionIndexTitle ?? "") !== expectedIndexTitle || Boolean(ext.sessionIndexWrite) !== expectedIndexWrite) {
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Codex write plan session index metadata is inconsistent");
  }
  await assertWithinRoot(targetRoot, targetPath, ctx);
  await assertWithinRoot(targetRoot, manifestPath, ctx);
  await assertWithinRoot(path.dirname(expectedLayout.root), expectedIndexPath, ctx);
  return { ext, targetPath, manifestPath, targetRoot };
}

type CodexWriteCounts = { sourceEntryCount: number; targetRecordCount: number; parsedEntryCount: number };

function buildManifest(plan: WritePlan, operationId: string, targetPath: string, hash: string, size: number, state: string, extra: Degradation[] = [], planHashOverride?: string, counts?: CodexWriteCounts) {
  const ir = plan.extensions?.ir as IR;
  const sourceEntryCount = counts?.sourceEntryCount ?? ir?.entries?.length ?? 0;
  return {
    schemaVersion: 1,
    id: `manifest-${operationId}`,
    operationId,
    adapter: { id: PLUGIN_ID, version: manifest.version },
    state,
    source: plan.source,
    target: plan.target,
    planHash: planHashOverride ?? String(plan.extensions?.planHash ?? ""),
    sourceRevisionHash: plan.extensions?.sourceRevisionHash,
    policy: plan.extensions?.codexPolicy,
    targetPath: toPathRef(targetPath),
    sessionIndexPath: plan.extensions?.sessionIndexWrite ? toPathRef(String(plan.extensions.sessionIndexPath)) : undefined,
    sessionIndexTitle: plan.extensions?.sessionIndexWrite ? String(plan.extensions.sessionIndexTitle ?? "") : undefined,
    content: { algorithm: "sha256", value: hash, size },
    entryCount: sourceEntryCount,
    sourceEntryCount,
    targetRecordCount: counts?.targetRecordCount ?? 0,
    parsedEntryCount: counts?.parsedEntryCount ?? sourceEntryCount,
    degradations: [...(ir?.degradations ?? []), ...extra],
    createdAt: new Date().toISOString(),
  };
}

async function verifyTarget(
  ctx: PluginContext,
  ref: SessionRef,
  expected?: { planHash?: string; sourceRevisionHash?: string },
  signal?: AbortSignal,
): Promise<VerificationReport> {
  throwIfAborted(signal);
  const root = pathRefToNative((ref.metadata?.root ?? codexRoot(ctx)) as string | PathRef, ctx);
  const { filePath } = await resolveCodexFile(ctx, ref, root, signal);
  const { bytes } = await readSourceFile(filePath, signal);
  const actualHash = sha256(bytes);
  const manifestFile = manifestPathFor(filePath);
  const stored = (await pathExists(manifestFile)) ? await readJsonFile<Json>(manifestFile, signal) : undefined;
  const parsed = parseCodexFile(filePath, root, bytes);
  const expectedCwd = typeof ref.metadata?.cwd === "string" ? ref.metadata.cwd : ref.metadata?.cwd && typeof ref.metadata.cwd === "object" ? String((ref.metadata.cwd as PathRef).absolutePath ?? "") : undefined;
  const actualCwd = parsed.ir.session.cwd?.absolutePath;
  const expectedProjectId = ref.projectId ?? (typeof ref.metadata?.targetProjectId === "string" ? ref.metadata.targetProjectId : undefined);
  const storedProjectId = stored?.target?.projectId;
  const expectedPolicy = stored?.policy;
  const { records, degradations: jsonDegradations } = parseJsonLines(bytes.toString("utf8"), filePath);
  const sessionMeta = records.find((record) => record.type === "session_meta");
  const nativeMeta = payloadOf(sessionMeta ?? {});
  const turnContext = records.find((record) => record.type === "turn_context")?.payload;
  const malformedJson = jsonDegradations.some((degradation) => degradation.message === "Malformed JSONL record" || degradation.message === "JSONL record is not an object");
  const actualNativeId = parsed.ir.session.source.nativeId;
  let indexedTitle: string | undefined;
  if (stored?.sessionIndexPath) {
    const indexPath = pathRefToNative(stored.sessionIndexPath as PathRef, ctx);
    if (await pathExists(indexPath)) {
      const { bytes: indexBytes } = await readSourceFile(indexPath, signal);
      const { records: indexRecords } = parseJsonLines(indexBytes.toString("utf8"), indexPath);
      indexedTitle = indexRecords.find((record) => record.id === actualNativeId && typeof record.thread_name === "string")?.thread_name;
    }
  }
  const expectedParsedEntryCount = stored?.parsedEntryCount ?? stored?.targetEntryCount ?? stored?.entryCount;
  const checks = [
    { name: "jsonl-valid", ok: !malformedJson, actual: malformedJson ? "malformed" : "valid" },
    { name: "session-meta", ok: Boolean(sessionMeta), actual: Boolean(sessionMeta) },
    { name: "readable-rollout", ok: records.length > 0 && Boolean(sessionMeta), actual: records.length },
    { name: "target-id", ok: !ref.nativeId || actualNativeId.toLowerCase() === String(ref.nativeId).toLowerCase(), expected: ref.nativeId, actual: actualNativeId },
    { name: "native-source", ok: !stored || nativeMeta.source === "cli", expected: stored ? "cli" : undefined, actual: nativeMeta.source },
    { name: "session-index", ok: !stored?.sessionIndexPath || indexedTitle === stored.sessionIndexTitle, expected: stored?.sessionIndexTitle, actual: indexedTitle },
    { name: "content-sha256", ok: !stored?.content || stored.content.value === actualHash, expected: stored?.content?.value, actual: actualHash },
    { name: "entry-count", ok: !stored || expectedParsedEntryCount === parsed.ir.entries.length, expected: expectedParsedEntryCount, actual: parsed.ir.entries.length },
    { name: "source-entry-count", ok: !stored || stored.sourceEntryCount === undefined || stored.sourceEntryCount === stored.entryCount, expected: stored?.sourceEntryCount, actual: stored?.entryCount },
    { name: "target-record-count", ok: !stored || stored.targetRecordCount === undefined || stored.targetRecordCount === records.length, expected: stored?.targetRecordCount, actual: records.length },
    { name: "plan-hash", ok: !expected?.planHash || stored?.planHash === expected.planHash, expected: expected?.planHash ?? stored?.planHash, actual: stored?.planHash },
    { name: "source-revision", ok: !expected?.sourceRevisionHash || stored?.sourceRevisionHash === expected.sourceRevisionHash, expected: expected?.sourceRevisionHash ?? stored?.sourceRevisionHash, actual: stored?.sourceRevisionHash },
    { name: "workspace.bound", ok: !expectedCwd || Boolean(actualCwd && path.resolve(actualCwd) === path.resolve(expectedCwd)), expected: expectedCwd, actual: actualCwd },
    { name: "project-id", ok: !expectedProjectId || Boolean(storedProjectId && storedProjectId === expectedProjectId), expected: expectedProjectId, actual: storedProjectId },
    { name: "approval-policy", ok: !expectedPolicy?.approvalPolicy || turnContext?.approval_policy === expectedPolicy.approvalPolicy, expected: expectedPolicy?.approvalPolicy, actual: turnContext?.approval_policy },
    { name: "sandbox-policy", ok: !expectedPolicy?.sandboxPolicy || JSON.stringify(turnContext?.sandbox_policy) === JSON.stringify(expectedPolicy.sandboxPolicy), expected: expectedPolicy?.sandboxPolicy, actual: turnContext?.sandbox_policy },
  ];
  return {
    ok: checks.every((check) => check.ok),
    checks,
    degradations: parsed.ir.degradations,
    verifiedAt: new Date().toISOString(),
    target: ref,
    extensions: {
      actualHash,
      manifestPath: toPathRef(manifestFile),
      sourceEntryCount: stored?.sourceEntryCount,
      targetRecordCount: records.length,
      parsedEntryCount: parsed.ir.entries.length,
    },
  };
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const root = codexRoot(ctx);
    const installed = await pathExists(root);
    return { installed, healthy: installed, harnessId: "codex", executable: "codex", storageRoots: [toPathRef(root)], limitations: installed ? [] : ["Codex storage root was not found"] };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    const startedAt = Date.now();
    const mark = (stage: string) => ctx.log?.info("codex.list.timing", { stage, durationMs: Date.now() - startedAt });
    const root = codexRoot(ctx, query);
    const titleIndex = await readCodexTitleIndex(ctx, root, operationSignal(ctx));
    mark("title-index");
    const projectIndex = await readCodexProjectIndex(ctx, root);
    mark("project-index");
    const collectFiles = async (scanRoot: string): Promise<string[]> => {
      const entries = await fs.readdir(scanRoot, { recursive: true, withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && /^rollout-.*\.jsonl(?:\.zst)?$/i.test(entry.name) && !/backup/i.test(entry.name))
        .map((entry) => path.join(entry.parentPath, entry.name));
    };
    const files = await collectFiles(root);
    const archivedFiles = query?.includeArchived
      ? await collectFiles(path.join(path.dirname(root), "archived_sessions")).catch(() => [])
      : [];
    const allFiles = [...files, ...archivedFiles];
    mark("collect-files");
    const knownFiles = new Set(allFiles.map((filePath) => path.normalize(filePath).toLowerCase()));
    const summariesById = await listCodexStateSessions(root, projectIndex, knownFiles);
    mark("state-sessions");
    for (const filePath of allFiles) {
      if (!query?.includeArchived && /[\\/]archived_sessions[\\/]/i.test(filePath)) continue;
      const fileId = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(path.basename(filePath))?.[1];
      if (fileId && summariesById.has(fileId)) continue;
      try {
        const { bytes } = await readCodexBytes(filePath, operationSignal(ctx));
        let parsed = parseCodexFile(filePath, root, bytes);
        const rootSessionId = String(parsed.summary.metadata?.rootSessionId ?? parsed.summary.nativeId);
        const project = projectIndex.get(parsed.summary.nativeId) ?? projectIndex.get(rootSessionId);
        if (project && parsed.summary.sessionMode !== project.mode) parsed = parseCodexFile(filePath, root, bytes, project);
        const summary = parsed.summary;
        const existing = summariesById.get(summary.nativeId);
        if (!existing || Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(existing.updatedAt ?? existing.createdAt)) summariesById.set(summary.nativeId, summary);
      } catch (error) {
        if (error instanceof AdapterError && error.code === "OPERATION_CANCELLED") throw error;
        ctx.log?.warn("Failed to scan Codex session", { filePath, error: String(error) });
      }
    }
    const summaries = [...summariesById.values()]
      .map((summary) => {
        const rootSessionId = String(summary.metadata?.rootSessionId ?? summary.nativeId);
        const indexed = titleIndex.get(summary.nativeId) ?? titleIndex.get(rootSessionId);
        if (indexed) {
          summary.title = indexed.title;
          if (indexed.updatedAt) summary.updatedAt = indexed.updatedAt;
        }
        return summary;
      })
      .filter((summary) => {
        if (!query?.includeArchived && summary.lifecycle === "archived") return false;
        if (query?.search && !`${summary.title ?? ""} ${summary.nativeId}`.toLowerCase().includes(query.search.toLowerCase())) return false;
        if (query?.since && Date.parse(summary.updatedAt ?? summary.createdAt) < Date.parse(query.since)) return false;
        if (query?.until && Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(query.until)) return false;
        if (query?.projectId && summary.projectRef?.stableProjectKey !== query.projectId && summary.metadata?.projectId !== query.projectId) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.updatedAt ?? b.createdAt) - Date.parse(a.updatedAt ?? a.createdAt));
    mark("fallback-scan");
    const offset = query?.cursor ? Number(Buffer.from(query.cursor, "base64url").toString("utf8")) || 0 : 0;
    const limit = query?.limit ?? 100;
    mark("done");
    return {
      sessions: summaries.slice(offset, offset + limit),
      nextCursor: offset + limit < summaries.length ? Buffer.from(String(offset + limit)).toString("base64url") : null,
      snapshotId: contentHash(summaries.map((summary) => summary.id)),
      total: summaries.length,
    };
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    const root = pathRefToNative((ref.metadata?.root ?? codexRoot(ctx)) as string | PathRef, ctx);
    const { filePath } = await resolveCodexFile(ctx, ref, root, operationSignal(ctx));
    const { bytes, stat } = await readCodexBytes(filePath, operationSignal(ctx));
    const projectIndex = await readCodexProjectIndex(ctx, root);
    let parsed = parseCodexFile(filePath, root, bytes);
    const rootSessionId = String(parsed.summary.metadata?.rootSessionId ?? parsed.summary.nativeId);
    const project = projectIndex.get(parsed.summary.nativeId) ?? projectIndex.get(rootSessionId);
    if (project && parsed.summary.sessionMode !== project.mode) parsed = parseCodexFile(filePath, root, bytes, project);
    const { ir } = parsed;
    const indexed = (await readCodexTitleIndex(ctx, root, operationSignal(ctx))).get(ir.session.source.nativeId)
      ?? (await readCodexTitleIndex(ctx, root, operationSignal(ctx))).get(rootSessionId);
    if (indexed) ir.session.title = indexed.title;
    if (ir.session.source.sourceRevision) ir.session.source.sourceRevision.mtime = Number(stat.mtimeMs);
    return { ir, degradations: ir.degradations, extensions: { filePath: toPathRef(filePath) } };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(operationSignal(ctx));
    IRSchema.parse(input.ir);
    const ir = input.ir;
    const options = input.options ?? {};
    const policy = (input.target.metadata?.policy ?? {}) as Json;
    const root = pathRefToNative((policy.root ?? input.target.metadata?.root ?? codexRoot(ctx)) as string | PathRef, ctx);
    const cwd = await resolveTargetCwd(ctx, ir, input.target, options, root);
    const layout = targetLayout(ctx, ir, input.target, cwd);
    const sessionIndexPath = sessionIndexPathFor(layout.root);
    const sessionIndexTitle = normalizeTitle(ir.session.title ?? "", "");
    const sessionIndexWrite = Boolean(sessionIndexTitle && sessionIndexTitle !== layout.nativeId);
    const codexPolicy = resolveCodexPolicy(input.target, options);
    const targetProjectId = options.targetProjectId ?? input.target.projectId;
    const source: SessionRef = {
      pluginId: ir.session.source.pluginId,
      instanceId: ir.session.source.sourceInstanceId,
      nativeId: ir.session.source.nativeId,
      path: typeof ir.session.source.locator.filePath === "string" ? toPathRef(ir.session.source.locator.filePath) : ir.session.source.sourceRoot,
      metadata: { locator: ir.session.source.locator },
    };
    const target: SessionRef = {
      ...input.target,
      pluginId: PLUGIN_ID,
      nativeId: layout.nativeId,
      projectId: targetProjectId,
      path: toPathRef(layout.targetPath),
      metadata: {
        ...(input.target.metadata ?? {}),
        root: toPathRef(layout.root),
        cwd: toPathRef(layout.cwd),
        sessionIndexPath: toPathRef(sessionIndexPath),
        targetMode: options.targetMode,
        targetProjectId,
        targetPath: options.targetPath,
        targetPathExplicit: Boolean(options.targetPath?.trim()),
        projectMapping: {
          strategy: options.targetMode ?? "reuse-source-project",
          targetProjectId,
          workspacePath: layout.cwd,
          evidence: options.targetPath ? ["options.targetPath"] : options.targetMode === "choose-existing" ? ["targetProjectId"] : ["source.cwd"],
        },
      },
    };
    const plan: WritePlan = {
      id: `plan-${randomUUID()}`,
      mode: (options.policy?.mode as WritePlan["mode"]) ?? "native",
      source,
      target,
      losses: ir.degradations.map((degradation) => ({ path: degradation.path, field: degradation.capability ?? "native", status: degradation.severity === "error" ? "degraded" : "transformed", reason: degradation.message, sourceCapability: degradation.capability as any })),
      requiredCapabilities: ["write", "atomic_write", "source_fingerprint"],
      assetRequirements: ir.assets.map((asset) => ({ assetId: asset.id, sha256: asset.sha256, size: asset.size })),
      estimatedBytes: Buffer.byteLength(JSON.stringify(ir)),
      dryRun: options.dryRun,
      extensions: {
        adapterId: PLUGIN_ID,
        ir,
        targetPath: layout.targetPath,
        manifestPath: layout.manifestPath,
        targetRoot: layout.root,
        sessionIndexPath,
        sessionIndexTitle,
        sessionIndexWrite,
        cwd: layout.cwd,
        nativeId: layout.nativeId,
        targetProjectId,
        targetPathExplicit: Boolean(options.targetPath?.trim()),
        codexPolicy,
        options,
        sourceRevisionHash: input.sourceRevisionHash ?? ir.session.source.fingerprint?.value,
        transformerVersion: options.transformerVersion ?? manifest.version,
      },
    };
    plan.extensions = { ...(plan.extensions ?? {}), planHash: contentHash(plan) };
    return plan;
  },

  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    const signal = operationSignal(ctx, options.signal);
    throwIfAborted(signal);
    const { ext, targetPath, manifestPath, targetRoot } = await validateWritePlan(ctx, plan, options.planHash);
    await assertSourceUnchanged(plan, signal);
    const journalPath = journalPathFor(targetRoot, options.operationId);
    if (await pathExists(journalPath)) {
      const existing = await readJsonFile<Json>(journalPath, signal);
      if (existing.idempotencyKey === options.idempotencyKey) {
        if (existing.planHash !== options.planHash) throw new AdapterError("SOURCE_CHANGED", "Idempotency key reused with a different plan hash");
        return { operationId: options.operationId, journalToken: journalPath, state: existing.state, target: plan.target, createdAt: existing.createdAt };
      }
      throw new AdapterError("TARGET_WRITE_CONFLICT", "Operation id already exists with a different idempotency key");
    }
    const overwrite = (ext.options as Json)?.conflictPolicy === "overwrite";
    if (!overwrite && ((await pathExists(targetPath)) || (await pathExists(manifestPath)))) {
      throw new AdapterError("TARGET_WRITE_CONFLICT", `Target already exists: ${targetPath}`);
    }
    throwIfAborted(signal);
    const codexPolicy = (ext.codexPolicy ?? { approvalPolicy: "on-request", sandboxPolicy: { type: "workspace-write" } }) as { approvalPolicy: string; sandboxPolicy: Json };
    const serialized = serializeCodex(ext.ir as IR, { cwd: String(ext.cwd), nativeId: String(ext.nativeId) } as ReturnType<typeof targetLayout>, codexPolicy);
    const stagedParsed = parseCodexFile(targetPath, targetRoot, Buffer.from(serialized.text));
    const counts: CodexWriteCounts = {
      sourceEntryCount: (ext.ir as IR).entries.length,
      targetRecordCount: serialized.targetRecordCount,
      parsedEntryCount: stagedParsed.ir.entries.length,
    };
    const staged = await atomicStage(targetPath, serialized.text, signal);
    let stagedManifest: Awaited<ReturnType<typeof atomicStage>> | undefined;
    let stagedIndex: Awaited<ReturnType<typeof atomicStage>> | undefined;
    let sessionIndexExisted: boolean | undefined;
    let sessionIndexBaseSha256: string | undefined;
    let sessionIndexBaseSize: number | undefined;
    try {
      await assertFileHash(staged.tempPath, staged.sha256, staged.size, signal);
      const manifestValue = buildManifest(plan, options.operationId, targetPath, staged.sha256, staged.size, "STAGED", serialized.degradations, options.planHash, counts);
      stagedManifest = await atomicStage(manifestPath, JSON.stringify(manifestValue, null, 2) + "\n", signal);
      await assertFileHash(stagedManifest.tempPath, stagedManifest.sha256, stagedManifest.size, signal);
      if (ext.sessionIndexWrite) {
        const indexPath = String(ext.sessionIndexPath);
        sessionIndexExisted = await pathExists(indexPath);
        const existingIndexBytes = sessionIndexExisted ? await fs.readFile(indexPath) : Buffer.alloc(0);
        sessionIndexBaseSha256 = sha256(existingIndexBytes);
        sessionIndexBaseSize = existingIndexBytes.length;
        const indexText = mergeSessionIndex(existingIndexBytes.toString("utf8"), String(ext.nativeId), String(ext.sessionIndexTitle), new Date().toISOString());
        stagedIndex = await atomicStage(indexPath, indexText, signal);
        await assertFileHash(stagedIndex.tempPath, stagedIndex.sha256, stagedIndex.size, signal);
      }
      const createdAt = new Date().toISOString();
      await writeJsonAtomic(journalPath, {
        operationId: options.operationId,
        idempotencyKey: options.idempotencyKey,
        planHash: options.planHash,
        state: "STAGED",
        createdAt,
        updatedAt: createdAt,
        plan,
        targetPath,
        manifestPath,
        stagedPath: staged.tempPath,
        stagedSha256: staged.sha256,
        stagedSize: staged.size,
        stagedManifestPath: stagedManifest.tempPath,
        stagedManifestSha256: stagedManifest.sha256,
        sessionIndexPath: ext.sessionIndexWrite ? String(ext.sessionIndexPath) : undefined,
        sessionIndexExisted,
        sessionIndexBaseSha256,
        sessionIndexBaseSize,
        stagedIndexPath: stagedIndex?.tempPath,
        stagedIndexSha256: stagedIndex?.sha256,
        stagedIndexSize: stagedIndex?.size,
        counts,
        writeDegradations: serialized.degradations,
      }, false, signal);
      return { operationId: options.operationId, journalToken: journalPath, state: "STAGED", target: plan.target, createdAt };
    } catch (error) {
      await fs.rm(staged.tempPath, { force: true }).catch(() => undefined);
      if (stagedManifest) await fs.rm(stagedManifest.tempPath, { force: true }).catch(() => undefined);
      if (stagedIndex) await fs.rm(stagedIndex.tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    const signal = operationSignal(ctx, options?.signal);
    throwIfAborted(signal);
    const journalPath = operation.journalToken;
    const journal = await readJsonFile<Json>(journalPath, signal);
    if (options?.planHash && options.planHash !== journal.planHash) throw new AdapterError("SOURCE_CHANGED", "planHash does not match staged write", { expected: journal.planHash, actual: options.planHash });
    if (journal.state === "COMMITTED") return journal.result as WriteResult;
    if (journal.state !== "STAGED") throw new AdapterError("TARGET_WRITE_CONFLICT", `Operation is not staged: ${journal.state}`);
    const validated = await validateWritePlan(ctx, journal.plan, journal.planHash);
    if (validated.targetPath !== String(journal.targetPath) || validated.manifestPath !== String(journal.manifestPath)) {
      throw new AdapterError("INVALID_NATIVE_FORMAT", "Codex journal paths do not match the staged plan");
    }
    await assertSourceUnchanged(journal.plan, signal);
    await assertFileHash(String(journal.stagedPath), String(journal.stagedSha256), Number(journal.stagedSize), signal);
    await assertFileHash(String(journal.stagedManifestPath), String(journal.stagedManifestSha256), undefined, signal);
    const sessionIndexPath = journal.sessionIndexPath ? String(journal.sessionIndexPath) : undefined;
    const sessionIndexExisted = sessionIndexPath ? await pathExists(sessionIndexPath) : undefined;
    if (sessionIndexPath) {
      if (!journal.stagedIndexPath || !journal.stagedIndexSha256) throw new AdapterError("INVALID_NATIVE_FORMAT", "Codex journal is missing staged session index");
      await assertFileHash(String(journal.stagedIndexPath), String(journal.stagedIndexSha256), Number(journal.stagedIndexSize), signal);
      if (sessionIndexExisted !== journal.sessionIndexExisted) throw new AdapterError("TARGET_WRITE_CONFLICT", "Codex session index existence changed while staging");
      if (sessionIndexExisted) {
        const { bytes } = await readSourceFile(sessionIndexPath, signal);
        if (bytes.length !== Number(journal.sessionIndexBaseSize) || sha256(bytes) !== String(journal.sessionIndexBaseSha256)) {
          throw new AdapterError("TARGET_WRITE_CONFLICT", "Codex session index changed while staging");
        }
      }
    }
    const targetPath = String(journal.targetPath);
    const manifestPath = String(journal.manifestPath);
    const overwrite = (journal.plan.extensions?.options as Json)?.conflictPolicy === "overwrite";
    const targetExisted = await pathExists(targetPath);
    const manifestExisted = await pathExists(manifestPath);
    if (!overwrite && (targetExisted || manifestExisted)) throw new AdapterError("TARGET_WRITE_CONFLICT", `Target already exists: ${targetPath}`);
    const committedAt = new Date().toISOString();
    const manifestValue = buildManifest(journal.plan, operation.operationId, targetPath, journal.stagedSha256, journal.stagedSize, "COMMITTED", journal.writeDegradations ?? [], journal.planHash, journal.counts);
    manifestValue.createdAt = committedAt;
    let finalManifest: Awaited<ReturnType<typeof atomicStage>> | undefined;
    let targetBackup: FileBackup | undefined;
    let manifestBackup: FileBackup | undefined;
    let sessionIndexBackup: FileBackup | undefined;
    try {
      finalManifest = await atomicStage(manifestPath, JSON.stringify(manifestValue, null, 2) + "\n", signal);
      await assertFileHash(finalManifest.tempPath, finalManifest.sha256, finalManifest.size, signal);
      targetBackup = await backupFile(targetPath, path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${operation.operationId}.bak`), signal);
      manifestBackup = await backupFile(manifestPath, path.join(path.dirname(manifestPath), `.${path.basename(manifestPath)}.${operation.operationId}.bak`), signal);
      if (sessionIndexPath) sessionIndexBackup = await backupFile(sessionIndexPath, path.join(path.dirname(sessionIndexPath), `.${path.basename(sessionIndexPath)}.${operation.operationId}.bak`), signal);
      journal.state = "COMMIT_UNKNOWN";
      journal.targetExisted = targetExisted;
      journal.manifestExisted = manifestExisted;
      journal.targetBackup = targetBackup;
      journal.manifestBackup = manifestBackup;
      journal.sessionIndexBackup = sessionIndexBackup;
      journal.finalManifestPath = finalManifest.tempPath;
      journal.updatedAt = new Date().toISOString();
      await writeJsonAtomic(journalPath, journal, true, signal);
    } catch (error) {
      if (finalManifest) await fs.rm(finalManifest.tempPath, { force: true }).catch(() => undefined);
      if (targetBackup) await fs.rm(targetBackup.path, { force: true }).catch(() => undefined);
      if (manifestBackup) await fs.rm(manifestBackup.path, { force: true }).catch(() => undefined);
      if (sessionIndexBackup) await fs.rm(sessionIndexBackup.path, { force: true }).catch(() => undefined);
      throw error;
    }
    try {
      throwIfAborted(signal);
      if (targetExisted) await fs.rm(targetPath, { force: true });
      await fs.rename(journal.stagedPath, targetPath);
      throwIfAborted(signal);
      if (manifestExisted) await fs.rm(manifestPath, { force: true });
      await fs.rename(finalManifest.tempPath, manifestPath);
      if (sessionIndexPath) {
        if (sessionIndexExisted) await fs.rm(sessionIndexPath, { force: true });
        await fs.rename(String(journal.stagedIndexPath), sessionIndexPath);
      }
      await fs.rm(journal.stagedManifestPath, { force: true }).catch(() => undefined);
      const verification = await verifyTarget(ctx, journal.plan.target, { planHash: journal.planHash, sourceRevisionHash: journal.plan.extensions?.sourceRevisionHash }, signal);
      if (!verification.ok) throw new AdapterError("VERIFICATION_FAILED", "Codex target verification failed", { checks: verification.checks });
      const result: WriteResult = { operationId: operation.operationId, state: "COMMITTED", target: journal.plan.target, manifestId: `manifest-${operation.operationId}`, committedAt, verification };
      journal.state = "COMMITTED";
      journal.result = result;
      journal.backupDeleted = !journal.targetBackup && !journal.manifestBackup && !journal.sessionIndexBackup;
      journal.updatedAt = committedAt;
      await writeJsonAtomic(journalPath, journal, true, signal);
    } catch (error) {
      await rollbackFileJournal(journalPath).catch((rollbackError) => {
        journal.rollbackError = String(rollbackError);
      });
      journal.error = String(error);
      journal.updatedAt = new Date().toISOString();
      await writeJsonAtomic(journalPath, journal, true).catch(() => undefined);
      throw error;
    }
    return journal.result as WriteResult;
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    await rollbackFileJournal(operation.journalToken, operationSignal(ctx));
    return { ok: true, operationId: operation.operationId };
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    return verifyTarget(ctx, ref, expected, operationSignal(ctx));
  },

  async resumePlan(ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
    let nativeId = ref.nativeId ?? (typeof ref.metadata?.nativeId === "string" ? ref.metadata.nativeId : undefined);
    const cwdValue = ref.metadata?.cwd;
    let cwd = typeof cwdValue === "string" ? toPathRef(cwdValue) : (cwdValue as PathRef | undefined);
    let parsedIr: IR | undefined;
    if (options?.mode === "handoff" || !nativeId || !cwd) {
      const root = pathRefToNative((ref.metadata?.root ?? codexRoot(ctx)) as string | PathRef, ctx);
      const { filePath } = await resolveCodexFile(ctx, ref, root, operationSignal(ctx));
      const { bytes } = await readSourceFile(filePath, operationSignal(ctx));
      parsedIr = parseCodexFile(filePath, root, bytes).ir;
      nativeId ??= parsedIr.session.source.nativeId;
      cwd ??= parsedIr.session.cwd;
    }
    if (!nativeId) throw new AdapterError("SOURCE_NOT_FOUND", "Codex session reference has no nativeId");
    if (options?.mode === "handoff") {
      const content = (parsedIr?.entries ?? []).map((entry) => `## ${entry.role}\n${entry.blocks.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n")}`).join("\n\n");
      return { mode: "handoff", pluginId: PLUGIN_ID, nativeId, handoff: { content }, dryRun: options.dryRun };
    }
    return { mode: "native", pluginId: PLUGIN_ID, nativeId, command: { executableId: "codex", argv: ["resume", nativeId], cwd, env: {} }, dryRun: options?.dryRun };
  },
});

export default adapter;
