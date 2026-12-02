import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import { hashCanonical } from "@harnessbridge/protocol";
import type { Degradation, IR, PlanWriteInput, SessionRef, WritePlan } from "@harnessbridge/protocol";
import {
  getEnv,
  getHome,
  isDirectory,
  isFile,
  makeDegradation,
  pathExists,
  pathRefToNative,
  sha256File,
  throwIfAborted,
  workbuddySlug,
} from "./common.js";
import { discoverWorkBuddyRoots } from "./discovery.js";

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export interface WorkBuddyWriteLayout {
  root: string;
  cwd: string;
  nativeId: string;
  dbPath: string;
  transcriptPath: string;
  workspacePath: string;
  title: string;
  userId: string;
  sourceKey: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  serialized: string;
  serializedSha256: string;
  serializedSize: number;
  recordCount: number;
  entryCount: number;
  degradations: Degradation[];
}

export interface WorkBuddyJournal {
  version: 1;
  operationId: string;
  idempotencyKey: string;
  planHash: string;
  state: "STAGED" | "COMMIT_UNKNOWN" | "COMMITTED" | "ROLLED_BACK" | "FAILED";
  createdAt: string;
  updatedAt: string;
  plan: WritePlan;
  layout: WorkBuddyWriteLayout;
  stagedPath: string;
  workspaceExisted: boolean;
  workspaceBackup: { path: string; last_opened_at: number } | null;
  workspaceChanged: boolean;
  targetExisted: boolean;
  rowExisted: boolean;
  rowBackup: Record<string, unknown> | null;
  createdTranscript: boolean;
  insertedRow: boolean;
  result?: unknown;
  error?: string;
}

function sqliteOpen(dbPath: string, readOnly = false): any {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
  try {
    return new DatabaseSync(dbPath, { readOnly });
  } catch (error) {
    throw new PluginError(DomainCode.INTERNAL_ERROR, `WorkBuddy database open failed: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
      details: { dbPath, readOnly, cwd: process.cwd() },
    });
  }
}

function sqliteTables(db: any): Set<string> {
  return new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row: any) => String(row.name)));
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableUuid(value: string): string {
  const hash = digest(value);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function timestampOf(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function recordId(nativeId: string, index: number, kind: string): string {
  return `${kind}-${digest(`${nativeId}:${index}:${kind}`).slice(0, 24)}`;
}

function textFromBlocks(blocks: IR["entries"][number]["blocks"], degradations: Degradation[], entryIndex: number): string[] {
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") texts.push(block.text);
    else if (block.type === "reasoning") continue;
    else if (block.type === "unknown") {
      degradations.push(makeDegradation(
        `write.entries[${entryIndex}]`,
        `WorkBuddy native message write preserved an unknown ${String(block.originalType)} block as a text placeholder.`,
        1,
        "text-fallback",
        "warning",
      ));
      texts.push(`[unknown:${String(block.originalType)}]`);
    } else if (block.type !== "tool_call" && block.type !== "tool_result") {
      degradations.push(makeDegradation(
        `write.entries[${entryIndex}]`,
        `WorkBuddy native message write converted ${block.type} to a text placeholder.`,
        1,
        "text-fallback",
        "warning",
      ));
      texts.push(`[${block.type}]`);
    }
  }
  return texts.filter((text) => text.length > 0);
}

function serializeWorkBuddySession(ir: IR, layout: Omit<WorkBuddyWriteLayout, "serialized" | "serializedSha256" | "serializedSize" | "recordCount" | "entryCount" | "degradations">): {
  serialized: string;
  recordCount: number;
  entryCount: number;
  degradations: Degradation[];
} {
  const degradations: Degradation[] = [];
  const firstTimestamp = timestampOf(ir.entries[0]?.createdAt, layout.createdAt);
  const records: Record<string, unknown>[] = [
    {
      type: "session-meta",
      id: `${layout.nativeId}-meta`,
      sessionId: layout.nativeId,
      timestamp: firstTimestamp,
      meta: {
        cwd: layout.cwd,
        importedFrom: "harnessbridge",
        importSourceKey: layout.sourceKey,
      },
    },
    {
      type: "custom-title",
      id: `${layout.nativeId}-title`,
      sessionId: layout.nativeId,
      customTitle: layout.title,
      timestamp: firstTimestamp,
    },
  ];
  let parentId: string | undefined = `${layout.nativeId}-title`;
  let requestId = "";
  let turnIndex = -1;

  for (let entryIndex = 0; entryIndex < ir.entries.length; entryIndex += 1) {
    const entry = ir.entries[entryIndex];
    const timestamp = timestampOf(entry.createdAt, layout.createdAt + entryIndex);
    if (entry.role === "user") {
      turnIndex += 1;
      requestId = `${layout.nativeId}-request-${turnIndex}`;
    }
    const messageTexts = textFromBlocks(entry.blocks, degradations, entryIndex);
    if (entry.role === "user" || entry.role === "assistant" || entry.role === "system") {
      if (messageTexts.length > 0) {
        const id = recordId(layout.nativeId, entryIndex, "message");
        records.push({
          type: "message",
          id,
          sessionId: layout.nativeId,
          cwd: layout.cwd,
          parentId,
          role: entry.role,
          timestamp,
          content: messageTexts.map((text) => ({ type: entry.role === "assistant" ? "output_text" : "input_text", text })),
          status: "completed",
          providerData: {
            conversationRequestId: requestId || `${layout.nativeId}-request-0`,
            importedFrom: "harnessbridge",
          },
        });
        parentId = id;
      }
    }
    for (let blockIndex = 0; blockIndex < entry.blocks.length; blockIndex += 1) {
      const block = entry.blocks[blockIndex];
      if (block.type === "reasoning") {
        const id = recordId(layout.nativeId, entryIndex * 1000 + blockIndex, "reasoning");
        records.push({
          type: "reasoning",
          id,
          sessionId: layout.nativeId,
          cwd: layout.cwd,
          parentId,
          timestamp,
          ...(block.text ? { rawContent: block.text } : {}),
          ...(block.encrypted ? { encrypted: block.encrypted } : {}),
        });
        parentId = id;
      } else if (block.type === "tool_call") {
        const id = recordId(layout.nativeId, entryIndex * 1000 + blockIndex, "call");
        records.push({
          type: "function_call",
          id,
          sessionId: layout.nativeId,
          cwd: layout.cwd,
          parentId,
          callId: block.id,
          name: block.name,
          arguments: JSON.stringify(block.arguments ?? {}),
          timestamp,
        });
        parentId = id;
      } else if (block.type === "tool_result") {
        const id = recordId(layout.nativeId, entryIndex * 1000 + blockIndex, "result");
        records.push({
          type: "function_call_result",
          id,
          sessionId: layout.nativeId,
          cwd: layout.cwd,
          parentId,
          callId: block.toolCallId,
          status: block.isError ? "error" : "success",
          output: block.content,
          timestamp,
        });
        parentId = id;
      }
    }
  }

  return {
    serialized: `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    recordCount: records.length,
    entryCount: ir.entries.length,
    degradations,
  };
}

export async function resolveWorkBuddyWriteLayout(ctx: any, ir: IR, target: SessionRef, input: PlanWriteInput): Promise<WorkBuddyWriteLayout> {
  const env = getEnv(ctx);
  const metadata = target.metadata ?? {};
  const requestedRoot = typeof metadata.root === "string" ? metadata.root : metadata.root ? pathRefToNative(metadata.root as any, ctx) : undefined;
  const discovered = await discoverWorkBuddyRoots(ctx, requestedRoot);
  const root = discovered[0]?.root ?? path.resolve(requestedRoot ?? env.WORKBUDDY_CONFIG_DIR?.trim() ?? env.CODEBUDDY_CONFIG_DIR?.trim() ?? path.join(getHome(ctx), ".workbuddy"));
  const cwdCandidate = metadata.cwd
    ? pathRefToNative(metadata.cwd as any, ctx)
    : input.options?.targetPath
      ? pathRefToNative(input.options.targetPath, ctx)
      : ir.session.cwd?.absolutePath ?? ir.session.projectRef?.rootPath?.absolutePath ?? process.cwd();
  const cwd = path.resolve(cwdCandidate);
  const dbPath = path.join(root, "workbuddy.db");
  if (!(await isFile(dbPath))) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "WorkBuddy native write target database does not exist", { details: { dbPath, root } });
  }
  const requestedId = String(target.nativeId ?? "").trim();
  if (requestedId && !UUID_RE.test(requestedId)) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "WorkBuddy target session id must be a UUID", { details: { nativeId: requestedId } });
  }
  const sourceId = String(ir.session.source.nativeId ?? ir.session.id ?? "workbuddy-source");
  const nativeId = requestedId ? requestedId.toLowerCase() : stableUuid(`${sourceId}:${root}:${cwd}`);
  const title = String(metadata.title ?? ir.session.title ?? "未命名会话").replace(/\s+/g, " ").trim().slice(0, 160) || "未命名会话";
  const userId = String(metadata.userId ?? target.accountId ?? "");
  const sourceKey = digest(`${sourceId}:${ir.session.source.fingerprint?.value ?? ir.session.source.sourceRevision?.value ?? ir.session.id}`);
  const createdAt = timestampOf(ir.session.createdAt, Date.now());
  const updatedAt = timestampOf(ir.session.updatedAt, createdAt);
  const model = String(ir.session.model ?? metadata.model ?? "harnessbridge");
  const transcriptPath = path.join(root, "projects", workbuddySlug(cwd), `${nativeId}.jsonl`);
  const base = {
    root,
    cwd,
    nativeId,
    dbPath,
    transcriptPath,
    workspacePath: path.join(root, ".harnessbridge", "workspaces", digest(cwd)),
    title,
    userId,
    sourceKey,
    createdAt,
    updatedAt,
    model,
  };
  const serialized = serializeWorkBuddySession(ir, base);
  const bytes = Buffer.from(serialized.serialized, "utf8");
  return {
    ...base,
    ...serialized,
    serializedSha256: digest(serialized.serialized),
    serializedSize: bytes.length,
  };
}

export function computeWorkBuddyPlanHash(plan: WritePlan): string {
  const extensions = { ...(plan.extensions ?? {}) };
  delete extensions.planHash;
  return hashCanonical({ ...plan, extensions });
}

export function assertWorkBuddyPlanHash(plan: WritePlan, expected: string): void {
  const adapterHash = plan.extensions?.adapterPlanHash;
  if (typeof adapterHash === "string" && expected === plan.extensions?.planHash) return;
  const actual = computeWorkBuddyPlanHash(plan);
  if (!expected || actual !== expected) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "WorkBuddy write plan hash mismatch", { details: { expected, actual } });
  }
}

export async function atomicStage(targetPath: string, data: string, signal?: AbortSignal): Promise<{ tempPath: string; sha256: string; size: number }> {
  throwIfAborted(signal);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  const handle = await fs.open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync().catch((error) => { if ((error as NodeJS.ErrnoException).code !== "ERR_ACCESS_DENIED" && !/fsync API is disabled/i.test(String(error))) throw error; });
  } finally {
    await handle.close();
  }
  throwIfAborted(signal);
  const stat = await fs.stat(tempPath);
  return { tempPath, sha256: await sha256File(tempPath), size: stat.size };
}

export async function writeJsonAtomic(filePath: string, value: unknown, signal?: AbortSignal): Promise<void> {
  const staged = await atomicStage(filePath, `${JSON.stringify(value, null, 2)}\n`, signal);
  await fs.rename(staged.tempPath, filePath);
}

export async function readWorkBuddyRow(dbPath: string, nativeId: string): Promise<Record<string, unknown> | null> {
  const db = sqliteOpen(dbPath, true);
  try {
    const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(nativeId);
    return row ? { ...row } : null;
  } catch (error) {
    throw new PluginError(DomainCode.INTERNAL_ERROR, `WorkBuddy session query failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error, details: { dbPath, nativeId } });
  } finally {
    db.close();
  }
}

export async function readWorkBuddyWorkspace(dbPath: string, cwd: string): Promise<{ path: string; last_opened_at: number } | null> {
  const db = sqliteOpen(dbPath, true);
  try {
    const row = db.prepare("SELECT path, last_opened_at FROM workspaces WHERE path = ?").get(cwd);
    return row ? { path: String(row.path), last_opened_at: Number(row.last_opened_at) } : null;
  } catch (error) {
    throw new PluginError(DomainCode.INTERNAL_ERROR, `WorkBuddy workspace query failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error, details: { dbPath, cwd } });
  } finally {
    db.close();
  }
}

function sessionSettingsFor(layout: WorkBuddyWriteLayout, planHash: string, operationId: string, sourceRevisionHash?: string): string {
  return JSON.stringify({
    importSourceKey: layout.sourceKey,
    harnessbridge: {
      planHash,
      operationId,
      sourceRevisionHash,
      writer: "workbuddy-native-write-v1",
    },
  });
}

function insertSessionRow(db: any, layout: WorkBuddyWriteLayout, planHash: string, operationId: string, sourceRevisionHash?: string): void {
  db.prepare(`INSERT INTO sessions
    (id,cwd,user_id,title,custom_title,status,created_at,updated_at,last_activity_at,deleted_at,is_playground,source_mode,is_background_automation,mode,model,permission_mode,use_sandbox_cli,project_id,plugin_context_json,addon_selection,session_settings,context_window,buddy_snapshot_id,buddy_binding_json,thought_level,transport,conversation_origin,visibility,unread,space_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    layout.nativeId,
    layout.cwd,
    layout.userId,
    layout.title,
    layout.title,
    "completed",
    layout.createdAt,
    layout.updatedAt,
    layout.updatedAt,
    null,
    0,
    "local",
    0,
    "local",
    layout.model,
    "default",
    1,
    null,
    null,
    null,
    sessionSettingsFor(layout, planHash, operationId, sourceRevisionHash),
    200000,
    null,
    null,
    "medium",
    "local",
    null,
    null,
    0,
    null,
  );
}

function upsertWorkspaceRow(db: any, cwd: string, updatedAt: number): void {
  db.prepare(`INSERT INTO workspaces(path,last_opened_at) VALUES (?,?)
    ON CONFLICT(path) DO UPDATE SET last_opened_at=excluded.last_opened_at`).run(cwd, updatedAt);
}

function restoreWorkspaceRow(db: any, cwd: string, backup: { path: string; last_opened_at: number } | null): void {
  if (backup) upsertWorkspaceRow(db, backup.path, backup.last_opened_at);
  else db.prepare("DELETE FROM workspaces WHERE path = ?").run(cwd);
}

export async function commitWorkBuddyJournal(journalPath: string, signal?: AbortSignal): Promise<Record<string, any>> {
  const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as WorkBuddyJournal;
  if (journal.state === "COMMITTED" && journal.result) return journal.result as Record<string, any>;
  if (journal.state !== "STAGED" && journal.state !== "COMMIT_UNKNOWN") {
    throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `WorkBuddy operation is not staged: ${journal.state}`);
  }
  throwIfAborted(signal);
  const stagedStat = await fs.stat(journal.stagedPath);
  if ((await sha256File(journal.stagedPath)) !== journal.layout.serializedSha256 || stagedStat.size !== journal.layout.serializedSize) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, "WorkBuddy staged transcript hash mismatch");
  }
  const db = sqliteOpen(journal.layout.dbPath);
  let transactionOpen = false;
  try {
    db.exec("PRAGMA busy_timeout=10000");
    const tables = sqliteTables(db);
    if (!tables.has("sessions") || !tables.has("workspaces")) {
      throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "WorkBuddy database is missing sessions/workspaces tables");
    }
    db.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    const existing = db.prepare("SELECT id FROM sessions WHERE id = ?").get(journal.layout.nativeId);
    if (existing) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "WorkBuddy target session appeared while staging", { details: { nativeId: journal.layout.nativeId } });
    }
    if (await pathExists(journal.layout.transcriptPath)) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "WorkBuddy target transcript appeared while staging", { details: { transcriptPath: journal.layout.transcriptPath } });
    }
    journal.state = "COMMIT_UNKNOWN";
    journal.updatedAt = new Date().toISOString();
    await writeJsonAtomic(journalPath, journal, signal);
    await fs.link(journal.stagedPath, journal.layout.transcriptPath);
    journal.createdTranscript = true;
    const sourceRevisionHash = typeof journal.plan.extensions?.sourceRevisionHash === "string" ? journal.plan.extensions.sourceRevisionHash : undefined;
    insertSessionRow(db, journal.layout, journal.planHash, journal.operationId, sourceRevisionHash);
    journal.insertedRow = true;
    upsertWorkspaceRow(db, journal.layout.cwd, journal.layout.updatedAt);
    journal.workspaceChanged = true;
    db.exec("COMMIT");
    transactionOpen = false;
    const row = await readWorkBuddyRow(journal.layout.dbPath, journal.layout.nativeId);
    const settings = row?.session_settings ? JSON.parse(String(row.session_settings)) : {};
    const checks = {
      row: Boolean(row),
      transcript: await isFile(journal.layout.transcriptPath),
      title: row?.custom_title === journal.layout.title,
      cwd: row?.cwd === journal.layout.cwd,
      planHash: settings?.harnessbridge?.planHash === journal.planHash,
      transcriptHash: (await sha256File(journal.layout.transcriptPath)) === journal.layout.serializedSha256,
    };
    if (!Object.values(checks).every(Boolean)) {
      throw new PluginError(DomainCode.VERIFICATION_FAILED, "WorkBuddy native write verification failed", { details: checks });
    }
    const result = {
      operationId: journal.operationId,
      state: "COMMITTED",
      target: journal.plan.target,
      manifestId: `workbuddy:${journal.layout.nativeId}`,
      committedAt: new Date().toISOString(),
      verification: {
        ok: true,
        checks: Object.entries(checks).map(([name, ok]) => ({ name, ok })),
        degradations: journal.layout.degradations,
        verifiedAt: new Date().toISOString(),
        target: journal.plan.target,
        extensions: {
          nativeId: journal.layout.nativeId,
          transcriptPath: journal.layout.transcriptPath,
          recordCount: journal.layout.recordCount,
          parsedEntryCount: journal.layout.entryCount,
        },
      },
    };
    journal.state = "COMMITTED";
    journal.result = result;
    journal.updatedAt = new Date().toISOString();
    await writeJsonAtomic(journalPath, journal, signal);
    return result;
  } catch (error) {
    if (transactionOpen) {
      try { db.exec("ROLLBACK"); } catch {}
    }
    try { db.close(); } catch {}
    await rollbackWorkBuddyJournal(journalPath, signal).catch((rollbackError) => {
      journal.error = `rollback:${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`;
    });
    if (error instanceof PluginError) throw error;
    throw new PluginError(DomainCode.INTERNAL_ERROR, `WorkBuddy native commit failed: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
      details: { dbPath: journal.layout.dbPath, transcriptPath: journal.layout.transcriptPath, state: journal.state, cwd: journal.layout.cwd },
    });
  } finally {
    try { db.close(); } catch {}
  }
}

export async function rollbackWorkBuddyJournal(journalPath: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  let journal: WorkBuddyJournal;
  try {
    journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as WorkBuddyJournal;
  } catch (error: any) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (journal.state === "ROLLED_BACK") return;
  const db = sqliteOpen(journal.layout.dbPath);
  try {
    db.exec("PRAGMA busy_timeout=10000");
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT session_settings FROM sessions WHERE id = ?").get(journal.layout.nativeId);
    const settings = row?.session_settings ? JSON.parse(String(row.session_settings)) : {};
    if (journal.insertedRow || settings?.harnessbridge?.operationId === journal.operationId) {
      db.prepare("DELETE FROM sessions WHERE id = ?").run(journal.layout.nativeId);
    }
    if (journal.workspaceChanged || journal.workspaceExisted) {
      restoreWorkspaceRow(db, journal.layout.cwd, journal.workspaceExisted ? journal.workspaceBackup : null);
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
  if (journal.createdTranscript || !journal.targetExisted) {
    await fs.rm(journal.layout.transcriptPath, { force: true });
  }
  await fs.rm(journal.stagedPath, { force: true });
  const operationDirectory = path.dirname(journalPath);
  await fs.rm(operationDirectory, { recursive: true, force: true });
  const harnessDirectory = path.dirname(operationDirectory);
  try {
    const entries = await fs.readdir(harnessDirectory);
    if (entries.length === 0) await fs.rmdir(harnessDirectory);
  } catch {}
}

export function journalPathFor(root: string, operationId: string): string {
  const safeOperationId = operationId.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!safeOperationId) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "WorkBuddy operation id is invalid");
  return path.join(root, ".harnessbridge", "operations", `${safeOperationId}.json`);
}

export async function createWorkBuddyJournal(input: {
  operationId: string;
  idempotencyKey: string;
  plan: WritePlan;
  layout: WorkBuddyWriteLayout;
  stagedPath: string;
  signal?: AbortSignal;
}): Promise<WorkBuddyJournal> {
  const { operationId, idempotencyKey, plan, layout, stagedPath, signal } = input;
  const now = new Date().toISOString();
  const row = await readWorkBuddyRow(layout.dbPath, layout.nativeId);
  const workspace = await readWorkBuddyWorkspace(layout.dbPath, layout.cwd);
  const journal: WorkBuddyJournal = {
    version: 1,
    operationId,
    idempotencyKey,
    planHash: String(plan.extensions?.planHash ?? ""),
    state: "STAGED",
    createdAt: now,
    updatedAt: now,
    plan,
    layout,
    stagedPath,
    workspaceExisted: Boolean(workspace),
    workspaceBackup: workspace,
    workspaceChanged: false,
    targetExisted: Boolean(row) || await pathExists(layout.transcriptPath),
    rowExisted: Boolean(row),
    rowBackup: row,
    createdTranscript: false,
    insertedRow: false,
  };
  return journal;
}
