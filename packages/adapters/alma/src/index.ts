import { randomUUID } from "node:crypto";
import path from "node:path";
import { defineAdapter } from "@harnessbridge/plugin-sdk";
import type { BeginWriteOptions, CommitWriteOptions, PluginContext } from "@harnessbridge/plugin-sdk";
import { IRSchema } from "@harnessbridge/protocol";
import type {
  AdapterManifest,
  Block,
  HarnessDetection,
  IR,
  IREntry,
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
  contentHash,
  defaultRoot,
  extractText,
  isoFromUnknown,
  normalizeTitle,
  parseJson,
  pathExists,
  pathRefToNative,
  queryRoot,
  safeId,
  toPathRef,
  type Json,
} from "./common.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.adapter.alma",
  version: "0.2.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Alma", en: "Alma" },
  description: { "zh-CN": "读取并原生写回 Alma SQLite 会话", en: "Read and write Alma SQLite sessions natively" },
  publisher: { id: "harnessbridge", name: "HarnessBridge" },
  entrypoints: { windows: ["node", "dist/index.js"], linux: ["node", "dist/index.js"], macos: ["node", "dist/index.js"] },
  transport: "stdio-jsonrpc",
  capabilities: ["discover", "read", "write", "verify", "resume.native", "resume.handoff", "tool.calls", "tool.results", "reasoning.plaintext", "images.reference", "artifacts", "source_fingerprint", "atomic_write", "handoff.markdown", "handoff.prompt"],
  permissions: ["session.discover", "session.read", "session.write", "session.delete", "asset.read", "asset.write", "fs.read", "fs.write"],
  limits: { maxRpcFrameBytes: 16_777_216, maxSessionBytes: 536_870_912, maxAssetBytes: 104_857_600, maxAssetsPerSession: 10_000, maxEntriesPerRead: 100_000, operationTimeoutMs: 300_000, maxConcurrentOperations: 2 },
  compatibility: { core: ">=0.1.0", harnessVersions: [">=1.0.0"] },
  handoff: { markdown: true, prompt: true, referenceFile: true, maxInlineBytes: 32_768 },
  extensions: { storageRoots: ["%APPDATA%/alma"], format: "sqlite-chat-threads", nativeWrite: true },
};

const PLUGIN_ID = manifest.id;

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface PreparedMessage {
  rowId: string;
  messageId: string;
  entry: IREntry;
  parts: Json[];
  timestamp: string;
  metadata: Json;
}

interface StoredWrite {
  plan: WritePlan;
  planHash: string;
  idempotencyKey: string;
  ir: IR;
  dbPath: string;
  targetRoot: string;
  workspacePath: string;
  targetProjectId?: string;
  threadId: string;
  state: "STAGED" | "COMMITTED" | "FAILED" | "ROLLED_BACK";
  createdAt: string;
  workspaceId?: string;
  createdWorkspace: boolean;
  result?: WriteResult;
  error?: string;
}

const writes = new Map<string, StoredWrite>();
const idempotency = new Map<string, string>();

function openDb(filePath: string, readOnly = true): SqliteDatabase {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
  return new DatabaseSync(filePath, { readOnly }) as SqliteDatabase;
}

function tableExists(db: SqliteDatabase, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function tableColumns(db: SqliteDatabase, table: string): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String((row as Json).name)));
}

function insertDynamic(db: SqliteDatabase, table: string, values: Record<string, unknown>): void {
  const columns = tableColumns(db, table);
  const entries = Object.entries(values).filter(([name]) => columns.has(name));
  if (!entries.length) throw new AdapterError("INVALID_TARGET", `Alma table has no compatible columns: ${table}`);
  const sql = `INSERT INTO ${table} (${entries.map(([name]) => name).join(",")}) VALUES (${entries.map(() => "?").join(",")})`;
  db.prepare(sql).run(...entries.map(([, value]) => value === undefined ? null : value));
}

function comparablePath(value: string): string {
  return path.normalize(value).replace(/[\\/]+$/, "").toLowerCase();
}

function samePath(left: string, right: string): boolean {
  return comparablePath(left) === comparablePath(right);
}

function workspacePathFromProjectId(projectId: string): string | undefined {
  return projectId.startsWith("alma:") && projectId.slice(5).trim() ? projectId.slice(5) : undefined;
}

function findWorkspace(db: SqliteDatabase, projectId: string | undefined, workspacePath: string): any {
  const rows = db.prepare("SELECT * FROM workspaces").all() as Json[];
  const byPath = rows.find((row) => samePath(String(row.path), workspacePath));
  if (!projectId) return byPath;

  const byId = rows.find((row) => String(row.id) === projectId);
  if (byId) return byId;

  const projectPath = workspacePathFromProjectId(projectId);
  if (projectPath) {
    const byProjectPath = rows.find((row) => samePath(String(row.path), projectPath));
    if (byProjectPath) return byProjectPath;
  }

  const byProjectIdAsPath = rows.find((row) => samePath(String(row.path), projectId));
  if (byProjectIdAsPath) return byProjectIdAsPath;
  if (byPath) return byPath;

  throw new AdapterError("TARGET_NOT_FOUND", `Alma workspace not found for targetProjectId: ${projectId}`, { projectId, workspacePath });
}

function markdownFor(ir: IR): string {
  const lines = [`# ${ir.session.title ?? ir.session.source.nativeId}`, "", `> 从 ${ir.session.source.harnessId} 导出`, ""];
  for (const entry of ir.entries) {
    lines.push(`## ${entry.role} · ${entry.createdAt ?? ""}`, "");
    for (const block of entry.blocks) {
      if (block.type === "text") lines.push(block.text, "");
      else if (block.type === "reasoning") lines.push("### Thinking", block.text ?? "", "");
      else if (block.type === "tool_call") lines.push(`### Tool: ${block.name}`, "```json", JSON.stringify(block.arguments ?? {}, null, 2), "```", "");
      else if (block.type === "tool_result") lines.push("### Tool result", "```text", typeof block.content === "string" ? block.content : JSON.stringify(block.content), "```", "");
    }
  }
  return lines.join("\n");
}

function blocksForMessage(message: Json): Block[] {
  const blocks: Block[] = [];
  const parts = Array.isArray(message.parts) ? message.parts : [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") blocks.push({ type: "text", text: part.text });
    else if (part.type === "reasoning" && typeof part.text === "string") blocks.push({ type: "reasoning", text: part.text, visibility: "plaintext" });
    else if (typeof part.type === "string" && part.type.startsWith("tool-") && part.type !== "tool-result") {
      const id = String(part.toolCallId ?? randomUUID());
      blocks.push({ type: "tool_call", id, name: part.type.slice(5), arguments: part.input ?? part.rawInput ?? {} });
      if (part.output !== undefined || part.errorText !== undefined) {
        const output = part.output ?? part.errorText ?? "";
        const text = typeof output === "string" ? output : extractText(output);
        blocks.push({ type: "tool_result", toolCallId: id, content: [{ type: "text", text }], isError: Boolean(part.errorText) });
      }
    }
  }
  return blocks;
}

function toolOutput(content: Array<{ type: string; [key: string]: unknown }>): unknown {
  if (content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") return content[0].text;
  return content;
}

function prepareMessages(ir: IR, threadId: string, operationId: string, planHash: string, sourceRevisionHash?: string): PreparedMessage[] {
  const toolParts = new Map<string, Json>();
  const fallback = Date.parse(ir.session.createdAt);
  return ir.entries.map((entry, index) => {
    const parts: Json[] = [];
    for (const block of entry.blocks) {
      if (block.type === "text") {
        parts.push({ type: "text", text: block.text });
      } else if (block.type === "reasoning") {
        parts.push({
          type: "reasoning",
          text: block.text ?? "",
          state: "done",
          ...(block.signature ? { signature: block.signature } : {}),
        });
      } else if (block.type === "tool_call") {
        const part: Json = {
          type: `tool-${block.name}`,
          toolCallId: block.id,
          state: "input-available",
          input: block.arguments ?? {},
        };
        parts.push(part);
        toolParts.set(block.id, part);
      } else if (block.type === "tool_result") {
        const part = toolParts.get(block.toolCallId);
        const output = toolOutput(block.content as Array<{ type: string; [key: string]: unknown }>);
        if (part) {
          part.state = block.isError ? "output-error" : "output-available";
          part.output = output;
          if (block.isError) part.errorText = typeof output === "string" ? output : JSON.stringify(output);
        } else {
          parts.push({
            type: "tool-result",
            toolCallId: block.toolCallId,
            state: block.isError ? "output-error" : "output-available",
            output,
            ...(block.isError ? { errorText: typeof output === "string" ? output : JSON.stringify(output) } : {}),
          });
        }
      } else if (block.type === "unknown") {
        parts.push({ type: "unknown", originalType: block.originalType, data: block.data });
      } else {
        parts.push({ type: "unknown", originalType: block.type, data: block });
      }
    }

    const messageId = safeId(entry.id, randomUUID());
    const rowId = `${threadId}--${messageId}`;
    const timestamp = isoFromUnknown(entry.createdAt, new Date(fallback + index).toISOString());
    const metadata: Json = {
      harnessbridge: {
        sourcePluginId: ir.session.source.pluginId,
        sourceHarnessId: ir.session.source.harnessId,
        sourceNativeId: ir.session.source.nativeId,
        entryId: entry.id,
        seq: entry.seq,
        operationId,
        planHash,
        ...(sourceRevisionHash ? { sourceRevisionHash } : {}),
      },
      ...(entry.usage ? { usage: entry.usage } : {}),
    };
    return { rowId, messageId, entry, parts, timestamp, metadata };
  });
}

function threadMetadata(ir: IR, messages: PreparedMessage[], operationId: string, planHash: string, sourceRevisionHash?: string): Json {
  const userTimes = messages.filter((message) => message.entry.role === "user").map((message) => message.timestamp);
  return {
    activePath: messages.map((message) => message.rowId),
    chronology: {
      firstUserMessageAt: userTimes[0],
      lastUserMessageAt: userTimes[userTimes.length - 1],
      coverage: "active-path",
    },
    harnessbridge: {
      sourcePluginId: ir.session.source.pluginId,
      sourceHarnessId: ir.session.source.harnessId,
      sourceNativeId: ir.session.source.nativeId,
      operationId,
      planHash,
      ...(sourceRevisionHash ? { sourceRevisionHash } : {}),
      entryCount: messages.length,
      importedAt: new Date().toISOString(),
    },
  };
}

function nativeContentHash(rows: Array<{ id: unknown; message: unknown }>): string {
  return contentHash(rows.map((row) => ({ id: String(row.id), message: parseJson(row.message, row.message) })));
}

function buildTarget(
  base: SessionRef,
  dbPath: string,
  targetRoot: string,
  workspacePath: string,
  workspaceId: string,
  threadId: string,
  messageCount: number,
  hash: string,
  operationId: string,
  planHash: string,
  createdWorkspace: boolean,
  sourceRevisionHash?: string,
): SessionRef {
  return {
    ...base,
    pluginId: PLUGIN_ID,
    nativeId: threadId,
    projectId: `alma:${workspacePath}`,
    path: toPathRef(dbPath),
    metadata: {
      ...(base.metadata ?? {}),
      root: toPathRef(targetRoot),
      databasePath: dbPath,
      targetPath: workspacePath,
      workspaceId,
      workspacePath,
      threadId,
      messageCount,
      contentHash: hash,
      operationId,
      planHash,
      createdWorkspace,
      ...(sourceRevisionHash ? { sourceRevisionHash } : {}),
    },
  };
}

function databasePathFromRef(ctx: PluginContext, ref: SessionRef): string {
  if (ref.path?.absolutePath) return ref.path.absolutePath;
  if (typeof ref.metadata?.databasePath === "string") return ref.metadata.databasePath;
  return path.join(queryRoot(undefined, ctx), "chat_threads.db");
}

async function findAlmaExecutable(): Promise<string> {
  const candidates: string[] = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "Programs", "Alma", "Alma.exe"));
    candidates.push(path.join(process.env.LOCALAPPDATA, "Programs", "alma", "Alma.exe"));
  }
  if (process.env.PROGRAMFILES) candidates.push(path.join(process.env.PROGRAMFILES, "Alma", "Alma.exe"));
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (directory.trim()) candidates.push(path.join(directory.trim(), "Alma.exe"));
  }
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  return "Alma.exe";
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const base = defaultRoot(ctx);
    const installed = await pathExists(path.join(base, "chat_threads.db"));
    const executable = await findAlmaExecutable();
    return { installed, healthy: installed, harnessId: "alma", executable, storageRoots: [toPathRef(base, ctx)], limitations: installed ? [] : ["Alma chat database not found"] };
  },

  async listSessions(ctx: PluginContext, query: SessionQuery = {}): Promise<SessionPage> {
    const base = queryRoot(query, ctx);
    const dbPath = path.join(base, "chat_threads.db");
    if (!(await pathExists(dbPath))) return { sessions: [], nextCursor: null, total: 0 };
    const db = openDb(dbPath);
    let rows: any[];
    try {
      rows = db.prepare(`SELECT t.*, w.path AS workspace_path, w.name AS workspace_name,
        w.is_session AS workspace_is_session, w.show_in_list AS workspace_show_in_list,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.thread_id = t.id) AS message_count
        FROM chat_threads t LEFT JOIN workspaces w ON w.id = t.workspace_id
        ORDER BY t.updated_at DESC`).all();
    } finally {
      db.close();
    }
    let items = rows.map((row) => {
      const id = String(row.id);
      const cwd = typeof row.workspace_path === "string" ? row.workspace_path : undefined;
      return {
        id,
        nativeId: id,
        title: normalizeTitle(String(row.title ?? ""), id),
        projectRef: row.workspace_is_session || !row.workspace_show_in_list
          ? undefined
          : { stableProjectKey: `alma:${cwd ?? row.workspace_id ?? id}`, name: String(row.workspace_name ?? (cwd ? path.win32.basename(cwd) : "未分组")) },
        createdAt: String(row.created_at ?? new Date(0).toISOString()),
        updatedAt: String(row.updated_at ?? row.created_at ?? new Date(0).toISOString()),
        messageCount: Number(row.message_count ?? 0),
        model: row.model ?? undefined,
        lifecycle: "active" as const,
        sourcePresence: "present" as const,
        sessionKind: row.parent_thread_id ? "subagent" as const : "main" as const,
        path: toPathRef(dbPath, ctx),
        metadata: { root: base, workspaceId: row.workspace_id, workspacePath: cwd },
      };
    });
    if (query.search) {
      const search = query.search.toLowerCase();
      items = items.filter((item) => `${item.title} ${item.nativeId} ${item.projectRef?.name ?? ""}`.toLowerCase().includes(search));
    }
    if (query.projectId) items = items.filter((item) => item.projectRef?.stableProjectKey === query.projectId || item.metadata?.workspaceId === query.projectId);
    if (query.includeSubagents === false) items = items.filter((item) => item.sessionKind !== "subagent");
    items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const offset = query.cursor ? Number(query.cursor) : 0;
    const limit = query.limit ?? 100;
    return { sessions: items.slice(offset, offset + limit), nextCursor: offset + limit < items.length ? String(offset + limit) : null, total: items.length, snapshotId: contentHash(items.map((item) => item.id)) };
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    const base = queryRoot(undefined, ctx);
    const dbPath = databasePathFromRef(ctx, ref);
    const nativeId = safeId(ref.nativeId ?? ref.metadata?.sessionId, "");
    const db = openDb(dbPath);
    let thread: any;
    let workspace: any;
    let rows: any[];
    try {
      thread = db.prepare("SELECT * FROM chat_threads WHERE id = ?").get(nativeId);
      if (!thread) throw new AdapterError("SOURCE_NOT_FOUND", `Alma thread not found: ${nativeId}`);
      workspace = thread.workspace_id ? db.prepare("SELECT * FROM workspaces WHERE id = ?").get(thread.workspace_id) : undefined;
      const hasOpTraces = tableExists(db, "agent_op_traces");
      const messageColumns = tableColumns(db, "chat_messages");
      const order = messageColumns.has("depth") ? "m.depth ASC, m.timestamp ASC, m.id ASC" : "m.timestamp ASC, m.id ASC";
      rows = hasOpTraces
        ? db.prepare(`SELECT m.*, o.model AS op_model, o.provider_id AS op_provider
            FROM chat_messages m LEFT JOIN agent_op_traces o ON o.message_id = m.id
            WHERE m.thread_id = ? ORDER BY ${order}`).all(nativeId)
        : db.prepare(`SELECT m.*, NULL AS op_model, NULL AS op_provider
            FROM chat_messages m WHERE m.thread_id = ? ORDER BY ${order}`).all(nativeId);
    } finally {
      db.close();
    }
    const entries: IREntry[] = [];
    const degradations = [] as IR["degradations"];
    for (const row of rows) {
      const message = parseJson(row.message, {}) as Json;
      const blocks = blocksForMessage(message);
      if (!blocks.length) continue;
      entries.push({
        id: String(row.id),
        seq: entries.length,
        role: message.role === "user" ? "user" : message.role === "system" ? "system" : "assistant",
        blocks,
        createdAt: String(row.timestamp ?? row.created_at),
        model: row.op_model ?? thread.model ?? undefined,
        source: { eventId: String(row.id), nativeType: "alma-message" },
        visibility: message.role === "user" ? "user" : message.role === "system" ? "internal" : "model",
      });
    }
    const snapshot = contentHash({ thread, messages: rows });
    const workspacePath = typeof workspace?.path === "string" ? workspace.path : undefined;
    const ir: IR = IRSchema.parse({
      irVersion: "1.0",
      session: {
        id: nativeId,
        source: {
          sourceInstanceId: "local",
          pluginId: PLUGIN_ID,
          pluginVersion: manifest.version,
          harnessId: "alma",
          nativeId,
          locator: { filePath: dbPath, root: base, sessionId: nativeId },
          sourceRoot: toPathRef(base, ctx),
          pathNamespace: toPathRef(base, ctx).namespace,
          sourceRevision: { algorithm: "sha256", value: snapshot, strategy: "content", size: rows.length, mtime: 0, eventCount: rows.length, computedAt: new Date().toISOString() },
          fingerprint: { algorithm: "sha256", value: snapshot },
        },
        title: normalizeTitle(String(thread.title ?? ""), nativeId),
        createdAt: String(thread.created_at ?? new Date().toISOString()),
        updatedAt: String(thread.updated_at ?? thread.created_at ?? new Date().toISOString()),
        sessionKind: thread.parent_thread_id ? "subagent" : "main",
        lifecycle: "active",
        sourcePresence: "present",
        cwd: workspacePath ? toPathRef(workspacePath, ctx) : undefined,
        cwdHistory: [],
        projectRef: { stableProjectKey: `alma:${workspacePath ?? thread.workspace_id ?? nativeId}`, sourceInstanceId: "local", name: String(workspace?.name ?? thread.title ?? "未分组"), observedPaths: workspacePath ? [toPathRef(workspacePath, ctx)] : [] },
        model: thread.model ?? undefined,
      },
      entries,
      assets: [],
      checkpoints: [],
      degradations,
      handoff: { mode: "markdown", content: "" },
      extensions: { nativeFormat: "alma-sqlite", databasePath: dbPath },
    });
    ir.handoff = { mode: "markdown", content: markdownFor(ir) };
    return { ir, degradations, extensions: { filePath: toPathRef(dbPath, ctx) } };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    const ir = IRSchema.parse(input.ir);
    const options = input.options ?? {};
    const targetRoot = pathRefToNative(
      (input.target.metadata?.root as string | PathRef | undefined)
        ?? (options.policy?.root as string | PathRef | undefined)
        ?? defaultRoot(ctx),
      ctx,
    );
    const dbPath = path.join(targetRoot, "chat_threads.db");
    const targetProjectId = options.targetProjectId ?? input.target.projectId;
    const explicitTargetPath = options.targetPath?.trim()
      || (typeof input.target.metadata?.targetPath === "string" ? input.target.metadata.targetPath.trim() : "")
      || "";
    let workspacePath = explicitTargetPath ? pathRefToNative(explicitTargetPath, ctx) : "";
    const targetPathExplicit = Boolean(workspacePath);

    if (!workspacePath && targetProjectId) {
      const projectPath = workspacePathFromProjectId(targetProjectId);
      if (projectPath) {
        workspacePath = pathRefToNative(projectPath, ctx);
      } else if (await pathExists(dbPath)) {
        const db = openDb(dbPath);
        try {
          if (!tableExists(db, "workspaces")) throw new AdapterError("INVALID_TARGET", "Alma database has no workspaces table");
          workspacePath = String(findWorkspace(db, targetProjectId, "").path);
        } finally {
          db.close();
        }
      } else {
        throw new AdapterError("TARGET_NOT_FOUND", `Alma workspace not found for targetProjectId: ${targetProjectId}`);
      }
    }

    workspacePath ||= ir.session.cwd?.absolutePath
      ?? ir.session.projectRef?.rootPath?.absolutePath
      ?? input.target.path?.absolutePath
      ?? process.cwd();
    workspacePath = pathRefToNative(workspacePath, ctx);

    const threadId = randomUUID();
    const target: SessionRef = {
      ...input.target,
      pluginId: PLUGIN_ID,
      nativeId: threadId,
      projectId: targetProjectId,
      path: toPathRef(dbPath, ctx),
      metadata: {
        ...(input.target.metadata ?? {}),
        root: toPathRef(targetRoot, ctx),
        databasePath: dbPath,
        targetPath: workspacePath,
        targetPathExplicit,
        targetMode: options.targetMode,
        targetProjectId,
      },
    };
    const sourceRevisionHash = input.sourceRevisionHash ?? ir.session.source.fingerprint?.value;
    const planHash = contentHash({ source: ir.session.source, target, ir, targetRoot, dbPath, workspacePath, options, sourceRevisionHash });
    return {
      id: randomUUID(),
      mode: "native",
      source: { pluginId: ir.session.source.pluginId, nativeId: ir.session.source.nativeId },
      target,
      losses: [],
      requiredCapabilities: ["write", "verify", "atomic_write", "source_fingerprint"],
      assetRequirements: ir.assets.map((asset) => ({ assetId: asset.id, sha256: asset.sha256, size: asset.size })),
      estimatedBytes: Buffer.byteLength(JSON.stringify(ir)),
      dryRun: options.dryRun ?? false,
      extensions: {
        ir,
        databasePath: dbPath,
        dbPath,
        targetRoot,
        targetPath: workspacePath,
        targetPathExplicit,
        targetProjectId,
        threadId,
        options,
        sourceRevisionHash,
        planHash,
      },
    };
  },

  async beginWrite(_ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    const existingId = idempotency.get(options.idempotencyKey);
    if (existingId) {
      const existing = writes.get(existingId)!;
      if (existing.planHash !== options.planHash) throw new AdapterError("SOURCE_CHANGED", "Idempotency key reused with a different plan");
      return { operationId: existingId, journalToken: existingId, state: "STAGED", target: existing.result?.target ?? existing.plan.target, createdAt: existing.createdAt };
    }
    const byOperation = writes.get(options.operationId);
    if (byOperation && (byOperation.idempotencyKey !== options.idempotencyKey || byOperation.planHash !== options.planHash)) {
      throw new AdapterError("TARGET_WRITE_CONFLICT", "Operation id already exists with different idempotency data");
    }
    if (plan.mode !== "native") throw new AdapterError("INVALID_PLAN", "Alma native write plan must use native mode");
    const ir = IRSchema.parse(plan.extensions?.ir);
    const dbPath = String(plan.extensions?.databasePath ?? plan.extensions?.dbPath ?? "");
    const targetRoot = String(plan.extensions?.targetRoot ?? "");
    const workspacePath = String(plan.extensions?.targetPath ?? "");
    const threadId = String(plan.extensions?.threadId ?? plan.target.nativeId ?? "");
    if (!dbPath || !targetRoot || !workspacePath || !threadId) {
      throw new AdapterError("INVALID_PLAN", "Alma native write plan is missing databasePath, targetRoot, targetPath, or threadId");
    }
    if (!(await pathExists(dbPath))) throw new AdapterError("TARGET_NOT_FOUND", `Alma database not found: ${dbPath}`);

    const db = openDb(dbPath);
    try {
      for (const table of ["workspaces", "chat_threads", "chat_messages"]) {
        if (!tableExists(db, table)) throw new AdapterError("INVALID_TARGET", `Alma database is missing table: ${table}`);
      }
    } finally {
      db.close();
    }

    const now = new Date().toISOString();
    const stored: StoredWrite = {
      plan,
      planHash: options.planHash,
      idempotencyKey: options.idempotencyKey,
      ir,
      dbPath,
      targetRoot,
      workspacePath,
      targetProjectId: typeof plan.extensions?.targetProjectId === "string" ? plan.extensions.targetProjectId : plan.target.projectId,
      threadId,
      state: "STAGED",
      createdAt: now,
      createdWorkspace: false,
    };
    writes.set(options.operationId, stored);
    idempotency.set(options.idempotencyKey, options.operationId);
    return { operationId: options.operationId, journalToken: options.operationId, state: "STAGED", target: plan.target, createdAt: now };
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    const stored = writes.get(operation.operationId);
    if (!stored) throw new AdapterError("OPERATION_NOT_FOUND", `Unknown operation: ${operation.operationId}`);
    if (options?.planHash && options.planHash !== stored.planHash) throw new AdapterError("SOURCE_CHANGED", "Plan hash changed before commit");
    if (stored.state === "COMMITTED" && stored.result) return stored.result;
    if (stored.state === "FAILED" || stored.state === "ROLLED_BACK") {
      throw new AdapterError("TARGET_WRITE_CONFLICT", `Alma operation is not writable: ${stored.state}`);
    }

    let db: SqliteDatabase | undefined;
    let transactionOpen = false;
    let committed = false;
    try {
      db = openDb(stored.dbPath, false);
      db.exec("PRAGMA foreign_keys = ON");
      db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;

      let workspace = findWorkspace(db, stored.targetProjectId, stored.workspacePath);
      let createdWorkspace = false;
      if (workspace && stored.targetProjectId && stored.plan.extensions?.targetPathExplicit && !samePath(String(workspace.path), stored.workspacePath)) {
        throw new AdapterError("TARGET_WRITE_CONFLICT", "Alma targetProjectId resolves to a different workspace path", {
          projectId: stored.targetProjectId,
          selectedPath: stored.workspacePath,
          existingPath: workspace.path,
        });
      }
      if (!workspace) {
        const workspaceId = randomUUID();
        const now = new Date().toISOString();
        insertDynamic(db, "workspaces", {
          id: workspaceId,
          path: stored.workspacePath,
          name: path.win32.basename(stored.workspacePath) || stored.ir.session.title || "Imported workspace",
          is_temporary: 0,
          show_in_list: 1,
          is_session: 0,
          created_at: now,
          updated_at: now,
        });
        workspace = { id: workspaceId, path: stored.workspacePath };
        createdWorkspace = true;
      }

      const sourceRevisionHash = typeof stored.plan.extensions?.sourceRevisionHash === "string"
        ? stored.plan.extensions.sourceRevisionHash
        : undefined;
      const messages = prepareMessages(stored.ir, stored.threadId, operation.operationId, stored.planHash, sourceRevisionHash);
      const createdAt = stored.ir.session.createdAt;
      const updatedAt = messages[messages.length - 1]?.timestamp ?? stored.ir.session.updatedAt ?? createdAt;
      insertDynamic(db, "chat_threads", {
        id: stored.threadId,
        title: normalizeTitle(stored.ir.session.title ?? stored.ir.session.source.nativeId, "Imported conversation"),
        model: stored.ir.session.model ?? null,
        workspace_id: String(workspace.id),
        parent_thread_id: null,
        created_at: createdAt,
        updated_at: updatedAt,
        metadata: JSON.stringify(threadMetadata(stored.ir, messages, operation.operationId, stored.planHash, sourceRevisionHash)),
      });

      let parentId: string | undefined;
      let depth = 0;
      for (const message of messages) {
        insertDynamic(db, "chat_messages", {
          id: message.rowId,
          thread_id: stored.threadId,
          parent_id: parentId ?? null,
          slot_id: message.rowId,
          depth,
          message: JSON.stringify({ id: message.messageId, role: message.entry.role, parts: message.parts }),
          timestamp: message.timestamp,
          metadata: JSON.stringify(message.metadata),
          parent_tool_call_id: null,
          created_at: message.timestamp,
          updated_at: message.timestamp,
        });
        parentId = message.rowId;
        depth += 1;
      }

      const inserted = db.prepare("SELECT id, message FROM chat_messages WHERE thread_id = ? ORDER BY depth ASC, rowid ASC").all(stored.threadId) as Array<{ id: unknown; message: unknown }>;
      if (inserted.length !== messages.length) {
        throw new AdapterError("VERIFICATION_FAILED", "Alma message count changed inside write transaction", { expected: messages.length, actual: inserted.length });
      }
      const hash = nativeContentHash(inserted);
      db.exec("COMMIT");
      transactionOpen = false;
      committed = true;

      stored.workspaceId = String(workspace.id);
      stored.createdWorkspace = createdWorkspace;
      stored.state = "COMMITTED";
      const target = buildTarget(
        stored.plan.target,
        stored.dbPath,
        stored.targetRoot,
        String(workspace.path),
        String(workspace.id),
        stored.threadId,
        inserted.length,
        hash,
        operation.operationId,
        stored.planHash,
        createdWorkspace,
        sourceRevisionHash,
      );
      const verification = await adapter.verifySession(ctx, target, { planHash: stored.planHash, sourceRevisionHash });
      if (!verification.ok) {
        throw new AdapterError("VERIFICATION_FAILED", "Alma native session verification failed", { checks: verification.checks });
      }
      const result: WriteResult = {
        operationId: operation.operationId,
        state: "COMMITTED",
        target,
        manifestId: `alma-native-${operation.operationId}`,
        committedAt: new Date().toISOString(),
        verification,
      };
      stored.result = result;
      return result;
    } catch (error) {
      if (transactionOpen && db) {
        try { db.exec("ROLLBACK"); } catch { /* preserve original error */ }
      }
      stored.state = "FAILED";
      stored.error = error instanceof Error ? error.message : String(error);
      if (committed) await adapter.rollbackWrite!(ctx, operation).catch(() => undefined);
      if (error instanceof AdapterError) throw error;
      throw new AdapterError("NATIVE_WRITE_FAILED", stored.error, { cause: error });
    } finally {
      db?.close();
    }
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    const dbPath = databasePathFromRef(ctx, ref);
    const nativeId = ref.nativeId ?? (typeof ref.metadata?.threadId === "string" ? ref.metadata.threadId : undefined);
    const checks: VerificationReport["checks"] = [];
    if (!nativeId) {
      checks.push({ name: "session.nativeId", ok: false, message: "Alma nativeId is required" });
      return { ok: false, checks, degradations: [], verifiedAt: new Date().toISOString(), target: ref };
    }
    if (!(await pathExists(dbPath))) {
      checks.push({ name: "database.exists", ok: false, expected: dbPath });
      return { ok: false, checks, degradations: [], verifiedAt: new Date().toISOString(), target: ref };
    }

    try {
      const db = openDb(dbPath);
      try {
        const thread = db.prepare("SELECT * FROM chat_threads WHERE id = ?").get(nativeId) as Json | undefined;
        checks.push({ name: "thread.exists", ok: Boolean(thread), actual: Boolean(thread) });
        if (!thread) return { ok: false, checks, degradations: [], verifiedAt: new Date().toISOString(), target: ref };

        const rows = db.prepare("SELECT id, message, timestamp FROM chat_messages WHERE thread_id = ? ORDER BY depth ASC, rowid ASC").all(nativeId) as Array<{ id: unknown; message: unknown; timestamp: unknown }>;
        const expectedCount = typeof ref.metadata?.messageCount === "number" ? ref.metadata.messageCount : rows.length;
        checks.push({ name: "messages.count", ok: rows.length === expectedCount, expected: expectedCount, actual: rows.length });
        const partsOk = rows.every((row) => {
          const message = parseJson(row.message, {}) as Json;
          return Array.isArray(message.parts);
        });
        checks.push({ name: "messages.parts", ok: partsOk });

        const workspaceId = typeof ref.metadata?.workspaceId === "string" ? ref.metadata.workspaceId : String(thread.workspace_id ?? "");
        const workspace = workspaceId ? db.prepare("SELECT * FROM workspaces WHERE id = ?").get(workspaceId) as Json | undefined : undefined;
        const expectedWorkspacePath = typeof ref.metadata?.workspacePath === "string" ? ref.metadata.workspacePath : undefined;
        checks.push({
          name: "workspace.bound",
          ok: Boolean(workspace) && (!expectedWorkspacePath || samePath(String(workspace?.path), expectedWorkspacePath)),
          expected: expectedWorkspacePath,
          actual: workspace?.path,
        });

        const threadMeta = parseJson(thread.metadata, {}) as Json;
        const activePath = Array.isArray(threadMeta.activePath) ? threadMeta.activePath.map(String) : [];
        checks.push({
          name: "thread.activePath",
          ok: activePath.length === rows.length && activePath.every((id, index) => id === String(rows[index]?.id)),
          expected: rows.map((row) => String(row.id)),
          actual: activePath,
        });

        const expectedHash = typeof ref.metadata?.contentHash === "string" ? ref.metadata.contentHash : undefined;
        const actualHash = nativeContentHash(rows);
        checks.push({ name: "messages.sha256", ok: !expectedHash || expectedHash === actualHash, expected: expectedHash, actual: actualHash });
        if (expected?.planHash) checks.push({ name: "plan.hash", ok: ref.metadata?.planHash === expected.planHash, expected: expected.planHash, actual: ref.metadata?.planHash });
        if (expected?.sourceRevisionHash) checks.push({ name: "source.revision", ok: ref.metadata?.sourceRevisionHash === expected.sourceRevisionHash, expected: expected.sourceRevisionHash, actual: ref.metadata?.sourceRevisionHash });

        return { ok: checks.every((check) => check.ok), checks, degradations: [], verifiedAt: new Date().toISOString(), target: ref };
      } finally {
        db.close();
      }
    } catch (error) {
      checks.push({ name: "database.read", ok: false, message: error instanceof Error ? error.message : String(error) });
      return { ok: false, checks, degradations: [], verifiedAt: new Date().toISOString(), target: ref };
    }
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    const stored = writes.get(operation.operationId);
    const target = stored?.plan.target ?? operation.target;
    const dbPath = stored?.dbPath ?? target?.path?.absolutePath;
    const threadId = stored?.threadId ?? target?.nativeId ?? (typeof target?.metadata?.threadId === "string" ? target.metadata.threadId : undefined);
    const workspaceId = stored?.workspaceId ?? (typeof target?.metadata?.workspaceId === "string" ? target.metadata.workspaceId : undefined);
    const createdWorkspace = stored?.createdWorkspace ?? Boolean(target?.metadata?.createdWorkspace);

    if (dbPath && threadId && await pathExists(dbPath)) {
      const db = openDb(dbPath, false);
      try {
        db.exec("PRAGMA foreign_keys = ON");
        db.exec("BEGIN IMMEDIATE");
        if (tableExists(db, "chat_messages")) db.prepare("DELETE FROM chat_messages WHERE thread_id = ?").run(threadId);
        if (tableExists(db, "chat_threads")) db.prepare("DELETE FROM chat_threads WHERE id = ?").run(threadId);
        if (createdWorkspace && workspaceId && tableExists(db, "workspaces")) {
          const remaining = db.prepare("SELECT COUNT(*) AS count FROM chat_threads WHERE workspace_id = ?").get(workspaceId) as Json | undefined;
          if (Number(remaining?.count ?? 0) === 0) db.prepare("DELETE FROM workspaces WHERE id = ?").run(workspaceId);
        }
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      } finally {
        db.close();
      }
    }

    if (stored) stored.state = "ROLLED_BACK";
    for (const [key, value] of idempotency) if (value === operation.operationId) idempotency.delete(key);
    return { ok: true, operationId: operation.operationId };
  },

  async resumePlan(ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
    const nativeId = ref.nativeId ?? (typeof ref.metadata?.threadId === "string" ? ref.metadata.threadId : undefined);
    if (options?.mode === "handoff") {
      const result = await adapter.readSession(ctx, ref);
      return { mode: "handoff", pluginId: PLUGIN_ID, nativeId, handoff: { content: result.ir.handoff?.content ?? markdownFor(result.ir) }, dryRun: options.dryRun };
    }
    return {
      mode: "native",
      pluginId: PLUGIN_ID,
      nativeId,
      dryRun: options?.dryRun,
      extensions: {
        threadId: nativeId,
        databasePath: databasePathFromRef(ctx, ref),
        resumeHint: nativeId ? "在 Alma 会话列表中选择该原生会话即可继续。" : "提供 Alma nativeId 后可定位原生会话。",
      },
    };
  },
});

export default adapter;
