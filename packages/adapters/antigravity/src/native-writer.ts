import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Degradation, IR } from "@harnessbridge/protocol";
import { AdapterError, canonicalJson, makeDegradation, sha256 } from "./common.js";

const execFileAsync = promisify(execFile);

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as unknown as {
  DatabaseSync: new (filename: string, options?: { readOnly?: boolean }) => any;
};

export const ANTIGRAVITY_STEP_TYPE_USER_INPUT = 14;
export const ANTIGRAVITY_STEP_TYPE_PLANNER_RESPONSE = 15;
export const ANTIGRAVITY_STEP_TYPE_SYSTEM_MESSAGE = 101;
export const ANTIGRAVITY_STEP_TYPE_GENERIC = 132;
export const ANTIGRAVITY_STEP_STATUS_DONE = 3;
export const ANTIGRAVITY_STEP_STATUS_ERROR = 7;
export const ANTIGRAVITY_TRAJECTORY_TYPE_CASCADE = 4;
export const ANTIGRAVITY_DESKTOP_SOURCE = 1;
export const ANTIGRAVITY_OUTSIDE_PROJECT = "outside-of-project";

const STEP_PAYLOAD_FIELDS: Record<number, number> = {
  [ANTIGRAVITY_STEP_TYPE_USER_INPUT]: 19,
  [ANTIGRAVITY_STEP_TYPE_PLANNER_RESPONSE]: 20,
  [ANTIGRAVITY_STEP_TYPE_SYSTEM_MESSAGE]: 114,
  [ANTIGRAVITY_STEP_TYPE_GENERIC]: 140,
};

const MAX_NATIVE_BYTES = 256 * 1024 * 1024;
const MAX_PROTO_VALUE_BYTES = 64 * 1024 * 1024;
const MAX_PROTO_FIELDS = 100_000;
const MAX_JSON_NODES = 100_000;

const SUMMARY_COLUMNS = [
  "conversation_id",
  "title",
  "preview",
  "step_count",
  "last_modified_time",
  "workspace_uris",
  "status",
  "source",
  "project_id",
  "agent_name",
  "parent_conversation_id",
  "nesting_depth",
  "battle_id",
  "winning_conversation_id",
  "not_fully_idle",
  "killed",
  "last_user_input_time",
  "last_user_input_step_index",
  "app_data_dir",
] as const;

export interface NativeConversationOptions {
  conversationId?: string;
  trajectoryId?: string;
  title: string;
  targetPath: string;
  projectId?: string;
  timestamp?: string;
  stagingRoot?: string;
}

export type NativeProjectionEvent =
  | { type: "system"; text: string }
  | { type: "user"; text: string }
  | { type: "assistant"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; input: unknown; text: string; isError: boolean };

export interface NativeAnalysis {
  events: NativeProjectionEvent[];
  degradations: Degradation[];
  stepCount: number;
  lastUserInputIndex: number;
  preview: string;
  projectionSha256: string;
}

export interface NativeConversationBuild extends NativeAnalysis {
  database: Buffer;
  conversationId: string;
  trajectoryId: string;
  projectId: string;
  workspaceUri: string;
  timestamp: string;
  title: string;
  summaryProto: Buffer;
}

export interface InstalledNativeConversation {
  conversationId: string;
  conversationPath: string;
  summaryPath: string;
  stepCount: number;
}

export interface NativeConversationProjection {
  conversationId: string;
  trajectoryId: string;
  projectId?: string;
  startedAt?: string;
  cwd?: string;
  source: number;
  trajectoryType: number;
  stepCount: number;
  events: NativeProjectionEvent[];
  projectionSha256: string;
  integrityOk: boolean;
}

interface StepRow {
  index: number;
  stepType: number;
  status: number;
  source: number;
  executionId: string;
  timestamp: number;
  metadata: Buffer;
  payload: Buffer;
}

interface PendingCall {
  id: string;
  name: string;
  input: unknown;
}

interface WireField {
  number: number;
  wireType: number;
  value: number | Buffer;
}

interface DegradationCount {
  message: string;
  count: number;
  capability?: string;
  strategy: Degradation["strategy"];
  severity: Degradation["severity"];
}

export function nativeProjectionSha256(events: NativeProjectionEvent[]): string {
  return sha256(canonicalJson(events));
}

export function analyzeNativeConversation(ir: IR): NativeAnalysis {
  const events: NativeProjectionEvent[] = [];
  const pending = new Map<string, PendingCall>();
  const degradationCounts = new Map<string, DegradationCount>();
  let generatedCallNumber = 0;

  const degrade = (
    key: string,
    message: string,
    count = 1,
    capability?: string,
    strategy: Degradation["strategy"] = "skip",
    severity: Degradation["severity"] = "warning",
  ): void => {
    const current = degradationCounts.get(key);
    if (current) current.count += count;
    else degradationCounts.set(key, { message, count, capability, strategy, severity });
  };

  const portableJson = (value: unknown, reason: string): unknown => {
    let nodes = 0;
    const visit = (item: unknown, depth: number): unknown => {
      nodes += 1;
      if (nodes > MAX_JSON_NODES || depth > 100) throw new Error("JSON safety limit exceeded");
      if (item === null || typeof item === "string" || typeof item === "boolean") return item;
      if (typeof item === "number") {
        if (!Number.isFinite(item)) throw new Error("non-finite number");
        return item;
      }
      if (Array.isArray(item)) return item.map((entry) => visit(entry, depth + 1));
      if (typeof item === "object") {
        const result: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(item as Record<string, unknown>)) {
          if (entry === undefined) continue;
          result[key] = visit(entry, depth + 1);
        }
        return result;
      }
      throw new Error("non-JSON value");
    };
    try {
      return visit(value, 0);
    } catch {
      degrade(reason, "Tool arguments contained a non-portable JSON value and were replaced with an empty object", 1, "tool.calls");
      return {};
    }
  };

  for (const entry of ir.entries) {
    if (entry.role === "system") {
      for (const block of entry.blocks) {
        if (block.type === "text" && block.text) events.push({ type: "system", text: block.text });
        else degrade("message:system_non_text", "Non-text system-message blocks were omitted", 1, "reasoning.plaintext");
      }
      continue;
    }

    for (const block of entry.blocks) {
      if (block.type === "text") {
        if (!block.text) continue;
        if (entry.role === "user" && /^\s*(?:<environment_context\b|# AGENTS\.md instructions\b|# Files pasted by the user:)/i.test(block.text)) {
          events.push({ type: "system", text: block.text });
        } else {
          events.push(entry.role === "user" ? { type: "user", text: block.text } : { type: "assistant", text: block.text });
        }
        continue;
      }

      if (block.type === "tool_call") {
        generatedCallNumber += 1;
        const id = block.id || `session-migrate-${generatedCallNumber}`;
        if (!block.id) degrade("tool_call:missing_id", "A tool call without an ID received a generated linkage ID", 1, "tool.calls");
        const name = block.name || "unknown_tool";
        if (!block.name) degrade("tool_call:missing_name", "A tool call without a name was preserved as unknown_tool", 1, "tool.calls");
        const input = portableJson(block.arguments, "tool_call:nonportable_input");
        if (input === null || typeof input !== "object" || Array.isArray(input)) {
          degrade("tool_call:non_object_input", "Scalar tool arguments remain in the native call JSON but have no generic argument-map entries", 1, "tool.calls");
        }
        pending.set(id, { id, name, input });
        events.push({ type: "tool_call", id, name, input });
        continue;
      }

      if (block.type === "tool_result") {
        let call = pending.get(block.toolCallId);
        if (!call) {
          generatedCallNumber += 1;
          call = { id: block.toolCallId || `session-migrate-result-${generatedCallNumber}`, name: "unknown_tool", input: {} };
          pending.set(call.id, call);
          events.push({ type: "tool_call", id: call.id, name: call.name, input: call.input });
          degrade("tool_result:orphan_id", "A tool result without a preceding call received a synthetic native call", 1, "tool.results");
        }
        const textParts: string[] = [];
        for (const content of block.content) {
          if (content.type === "text") textParts.push(content.text);
          else degrade("tool_result:non_text_block", "Non-text tool-result blocks were omitted from the generic text result", 1, "tool.results");
        }
        pending.delete(block.toolCallId);
        events.push({
          type: "tool_result",
          id: call.id,
          name: call.name,
          input: call.input,
          text: textParts.join("\n"),
          isError: block.isError,
        });
        continue;
      }

      if (block.type === "reasoning") {
        degrade("thinking:private", "Private thinking/reasoning text and signatures were omitted", 1, "reasoning.plaintext");
        continue;
      }

      if (block.type === "image" || block.type === "artifact") {
        degrade(`asset-block:${block.type}`, `${block.type} blocks have no proven native Antigravity step and were omitted`, 1, "artifacts");
        continue;
      }

      degrade("block:unknown", `Unknown IR block ${block.originalType} was omitted`, 1, "artifacts");
    }
  }

  if (ir.assets.length) {
    degrade("assets", "IR assets were not copied into the Antigravity conversation database", ir.assets.length, "artifacts");
  }

  const firstUser = events.find((event) => event.type === "user");
  if (!firstUser || firstUser.type !== "user") {
    throw new AdapterError("INVALID_PLAN", "Antigravity native write requires at least one portable user message");
  }
  let lastUserInputIndex = -1;
  for (let index = 0; index < events.length; index += 1) {
    if (events[index].type === "user") lastUserInputIndex = index;
  }
  const degradations = [...degradationCounts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, value]) => makeDegradation(
      "entries",
      value.message,
      value.count,
      value.strategy,
      value.severity,
      value.capability,
      { reason },
    ));

  return {
    events,
    degradations,
    stepCount: events.length,
    lastUserInputIndex,
    preview: firstUser.text,
    projectionSha256: nativeProjectionSha256(events),
  };
}

export function buildNativeConversation(ir: IR, options: NativeConversationOptions): NativeConversationBuild {
  const analysis = analyzeNativeConversation(ir);
  const conversationId = requireUuid4(options.conversationId ?? randomUUID(), "Antigravity conversation ID");
  const trajectoryId = requireUuid4(options.trajectoryId ?? randomUUID(), "Antigravity trajectory ID");
  if (conversationId === trajectoryId) {
    throw new AdapterError("INVALID_PLAN", "Antigravity conversation and trajectory IDs must differ");
  }
  const timestamp = normalizeTimestamp(options.timestamp ?? new Date().toISOString());
  const targetPath = path.resolve(options.targetPath);
  const workspaceUri = pathToFileURL(targetPath).href;
  const projectId = options.projectId?.trim() || ANTIGRAVITY_OUTSIDE_PROJECT;
  let currentExecutionId: string | undefined;
  const eventExecutionIds = analysis.events.map((event) => {
    if (event.type === "user") currentExecutionId = undefined;
    if (event.type === "assistant" || event.type === "tool_call" || event.type === "tool_result") currentExecutionId ??= randomUUID();
    currentExecutionId ??= randomUUID();
    return currentExecutionId;
  });
  const timestampMs = new Date(timestamp).getTime();
  const rows = analysis.events.map((event, index) => buildStepRow(event, index, conversationId, trajectoryId, eventExecutionIds[index], timestampMs));
  const trajectoryMetadata = encodeTrajectoryMetadata(conversationId, timestamp, workspaceUri, projectId);
  const database = buildDatabase(rows, { conversationId, trajectoryId, trajectoryMetadata }, options.stagingRoot);
  const rawTitle = options.title.trim();
  const title = (!rawTitle || rawTitle.startsWith("<") || rawTitle.includes("\n") || rawTitle.length > 200)
    ? analysis.preview.slice(0, 120)
    : rawTitle.slice(0, 4_096);
  const preview = analysis.preview.slice(0, 16_384);
  const summaryProto = encodeSummaryProto({
    title,
    preview,
    stepCount: analysis.stepCount,
    timestamp,
    trajectoryId,
    conversationId,
    projectId,
    workspaceUri,
    lastUserInputIndex: analysis.lastUserInputIndex,
    trajectoryMetadata,
  });
  return {
    ...analysis,
    database,
    conversationId,
    trajectoryId,
    projectId,
    workspaceUri,
    timestamp: new Date(timestamp).toISOString(),
    title,
    summaryProto,
  };
}

function buildDatabase(
  rows: StepRow[],
  options: { conversationId: string; trajectoryId: string; trajectoryMetadata: Buffer },
  stagingRoot?: string,
): Buffer {
  const directory = mkdtempSync(path.join(stagingRoot ?? os.tmpdir(), "harnessbridge-antigravity-"));
  const databasePath = path.join(directory, "conversation.db");
  let db: any;
  try {
    db = new DatabaseSync(databasePath);
    db.exec("PRAGMA journal_mode=DELETE");
    db.exec("PRAGMA synchronous=FULL");
    db.exec("PRAGMA user_version=1");
    db.exec(`
      CREATE TABLE trajectory_meta (
        trajectory_id text, cascade_id text, trajectory_type integer, source integer,
        PRIMARY KEY (trajectory_id)
      );
      CREATE TABLE steps (
        idx integer, step_type integer NOT NULL DEFAULT 0,
        status integer NOT NULL DEFAULT 0,
        has_subtrajectory numeric NOT NULL DEFAULT false,
        metadata blob, error_details blob, permissions blob, task_details blob,
        render_info blob, step_payload blob,
        step_format integer NOT NULL DEFAULT 0,
        PRIMARY KEY (idx)
      );
      CREATE INDEX idx_steps_status ON steps(status);
      CREATE INDEX idx_steps_step_type ON steps(step_type);
      CREATE TABLE gen_metadata (
        idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx)
      );
      CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx));
      CREATE TABLE parent_references (idx integer, data blob, PRIMARY KEY (idx));
      CREATE TABLE trajectory_metadata_blob (
        id text DEFAULT "main", data blob, PRIMARY KEY (id)
      );
      CREATE TABLE battle_mode_infos (idx integer, data blob, PRIMARY KEY (idx));
    `);
    db.prepare("INSERT INTO trajectory_meta(trajectory_id,cascade_id,trajectory_type,source) VALUES(?,?,?,?)")
      .run(options.trajectoryId, options.conversationId, ANTIGRAVITY_TRAJECTORY_TYPE_CASCADE, ANTIGRAVITY_DESKTOP_SOURCE);
    const insert = db.prepare(
      "INSERT INTO steps(idx,step_type,status,has_subtrajectory,metadata,step_payload,step_format) VALUES(?,?,?,0,?,?,0)",
    );
    for (const row of rows) insert.run(row.index, row.stepType, row.status, row.metadata, row.payload);
    const groups = new Map<string, StepRow[]>();
    for (const row of rows) {
      const group = groups.get(row.executionId) ?? [];
      group.push(row);
      groups.set(row.executionId, group);
    }
    const insertGen = db.prepare("INSERT INTO gen_metadata(idx,data,size) VALUES(?,?,?)");
    const insertExecutor = db.prepare("INSERT INTO executor_metadata(idx,data) VALUES(?,?)");
    let generationIndex = 0;
    for (const [executionId, group] of groups) {
      const generated = group.filter((row) => row.stepType === ANTIGRAVITY_STEP_TYPE_PLANNER_RESPONSE || row.stepType === ANTIGRAVITY_STEP_TYPE_GENERIC);
      const indexed = generated.length ? generated : group;
      const packedIndices = Buffer.concat(indexed.map((row) => varint(row.index)));
      const chatModel = Buffer.concat([fieldText(19, "imported"), fieldText(21, "Imported")]);
      const genData = Buffer.concat([
        fieldBytes(2, packedIndices),
        fieldText(4, executionId),
        fieldBytes(1, chatModel),
      ]);
      insertGen.run(generationIndex, genData, genData.length);
      const lastStepIndex = group.reduce((last, row) => Math.max(last, row.index), 0);
      const executorData = Buffer.concat([
        fieldVarint(1, 4),
        fieldVarint(2, 1),
        fieldVarint(3, lastStepIndex),
        fieldText(9, executionId),
      ]);
      insertExecutor.run(generationIndex, executorData);
      generationIndex += 1;
    }
    db.prepare("INSERT INTO trajectory_metadata_blob(id,data) VALUES('main',?)").run(options.trajectoryMetadata);
    const integrity = db.prepare("PRAGMA integrity_check(1)").get();
    if (integrity?.integrity_check !== "ok") {
      throw new AdapterError("INVALID_NATIVE_FORMAT", "Generated Antigravity database failed integrity_check");
    }
    db.close();
    db = undefined;
    const data = readFileSync(databasePath);
    if (!data.length || data.length > MAX_NATIVE_BYTES) {
      throw new AdapterError("INVALID_NATIVE_FORMAT", "Generated Antigravity database exceeds the size limit");
    }
    return data;
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Could not construct Antigravity conversation database", { error: String(error) });
  } finally {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function summaryCachePath(targetRoot: string): string {
  return path.join(targetRoot, "agyhub_summaries_proto.pb");
}

function summaryEntryKey(entry: Buffer): string | undefined {
  try {
    return optionalText(decodeFields(entry), 1);
  } catch {
    return undefined;
  }
}

async function writeSummaryCache(targetRoot: string, fields: WireField[]): Promise<void> {
  const target = summaryCachePath(targetRoot);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const data = Buffer.concat(fields.map(encodeWireField));
  await fs.writeFile(temporary, data, { flag: "wx" });
  await fs.rename(temporary, target).catch(async (error) => {
    if ((error as NodeJS.ErrnoException).code === "EPERM" || (error as NodeJS.ErrnoException).code === "EEXIST") {
      await fs.rm(target, { force: true });
      await fs.rename(temporary, target);
    } else {
      throw error;
    }
  });
}

async function publishSummaryCache(targetRoot: string, conversationId: string, summaryProto: Buffer): Promise<void> {
  const target = summaryCachePath(targetRoot);
  const current = await fs.readFile(target).catch(() => Buffer.alloc(0));
  const fields = current.length ? decodeFields(current) : [];
  if (fields.some((field) => field.number === 1 && field.wireType === 2 && summaryEntryKey(Buffer.from(field.value as Buffer)) === conversationId)) {
    throw new AdapterError("TARGET_WRITE_CONFLICT", `Antigravity summary cache already contains ${conversationId}`);
  }
  fields.push({ number: 1, wireType: 2, value: Buffer.concat([fieldText(1, conversationId), fieldBytes(2, summaryProto)]) });
  await writeSummaryCache(targetRoot, fields);
}

async function removeSummaryCacheEntry(targetRoot: string, conversationId: string): Promise<void> {
  const target = summaryCachePath(targetRoot);
  const current = await fs.readFile(target).catch(() => Buffer.alloc(0));
  if (!current.length) return;
  const fields = decodeFields(current);
  const next = fields.filter((field) => !(field.number === 1 && field.wireType === 2 && summaryEntryKey(Buffer.from(field.value as Buffer)) === conversationId));
  if (next.length !== fields.length) await writeSummaryCache(targetRoot, next);
}

async function assertAntigravityClosed(): Promise<void> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], { windowsHide: true });
      const output = String(stdout).toLowerCase();
      if (output.includes('"antigravity.exe"') || output.includes('"language_server.exe"')) {
        throw new AdapterError("TARGET_WRITE_CONFLICT", "Antigravity must be closed before native SQLite import");
      }
    } else {
      const { stdout } = await execFileAsync("ps", ["-A", "-o", "comm="]);
      const output = String(stdout).toLowerCase();
      if (output.split(/\r?\n/).some((line) => /antigravity|language_server/.test(line))) {
        throw new AdapterError("TARGET_WRITE_CONFLICT", "Antigravity must be closed before native SQLite import");
      }
    }
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError("TARGET_WRITE_CONFLICT", "Could not verify that Antigravity is closed", { error: String(error) });
  }
}

export async function installNativeConversation(
  base: string,
  build: NativeConversationBuild,
  options: NativeConversationOptions,
): Promise<InstalledNativeConversation> {
  requireUuid4(build.conversationId, "Antigravity conversation ID");
  requireUuid4(build.trajectoryId, "Antigravity trajectory ID");
  if (!build.database.length || build.database.length > MAX_NATIVE_BYTES) {
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Antigravity conversation database has an invalid size");
  }
  await assertAntigravityClosed();
  const targetRoot = path.resolve(base);
  const conversationsDir = path.join(targetRoot, "conversations");
  const conversationPath = path.join(conversationsDir, `${build.conversationId}.db`);
  const summaryPath = path.join(targetRoot, "conversation_summaries.db");
  await fs.mkdir(conversationsDir, { recursive: true });
  await ensureSummaryDatabase(summaryPath);

  const temporaryPath = path.join(conversationsDir, `.${build.conversationId}.${process.pid}.${randomUUID()}.tmp`);
  await fs.writeFile(temporaryPath, build.database, { flag: "wx" });
  await fs.chmod(temporaryPath, 0o600).catch(() => undefined);
  let published = false;
  let db: any;
  try {
    db = new DatabaseSync(summaryPath);
    db.exec("PRAGMA busy_timeout = 15000");
    assertSummarySchema(db);
    db.exec("BEGIN IMMEDIATE");
    const collision = db.prepare("SELECT 1 FROM conversation_summaries WHERE conversation_id = ?").get(build.conversationId);
    if (collision || await pathExists(conversationPath)) {
      db.exec("ROLLBACK");
      throw new AdapterError("TARGET_WRITE_CONFLICT", `Antigravity conversation already exists: ${build.conversationId}`);
    }
    await fs.link(temporaryPath, conversationPath);
    published = true;
    const timestamp = normalizeTimestamp(options.timestamp ?? new Date().toISOString());
    const row: Record<string, string | number | Buffer> = {
      conversation_id: build.conversationId,
      title: build.title.slice(0, 4_096),
      preview: build.preview.slice(0, 16_384),
      step_count: build.stepCount,
      last_modified_time: sqliteTimestamp(timestamp),
      workspace_uris: JSON.stringify([pathToFileURL(path.resolve(options.targetPath)).href]),
      status: "CASCADE_RUN_STATUS_IDLE",
      source: "",
      project_id: build.projectId,
      agent_name: "",
      parent_conversation_id: "",
      nesting_depth: 0,
      battle_id: "",
      winning_conversation_id: "",
      not_fully_idle: 0,
      killed: 0,
      last_user_input_time: sqliteTimestamp(timestamp),
      last_user_input_step_index: build.lastUserInputIndex,
      app_data_dir: "antigravity",
    };
    const columns = summaryColumns(db);
    if (columns.includes("raw_summary")) row.raw_summary = build.summaryProto;
    if (columns.includes("group_id")) row.group_id = "";
    const names = Object.keys(row);
    db.prepare(`INSERT INTO conversation_summaries(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`)
      .run(...names.map((name) => row[name]));
    const hasFts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversations_fts'").get());
    if (hasFts) {
      const userBody = build.events.filter((event) => event.type === "user" || event.type === "system").map((event) => event.text).join("\n");
      const agentBody = build.events.filter((event) => event.type === "assistant" || event.type === "tool_result").map((event) => event.text).join("\n");
      db.prepare(`INSERT INTO conversations_fts(
        conversation_id,chunk_index,chunk_first_step,chunk_last_step,last_modified_time,step_count,last_step_created_at,archived,
        user_step_byte_offsets,agent_step_byte_offsets,title,workspace,project,user_body,agent_body
      ) VALUES(?,0,0,?,?,?,?,0,'','',?,?,?,?,?)`).run(
        build.conversationId,
        Math.max(0, build.stepCount - 1),
        sqliteTimestamp(timestamp),
        build.stepCount,
        sqliteTimestamp(timestamp),
        build.title,
        path.resolve(options.targetPath),
        build.projectId,
        userBody,
        agentBody,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db) {
      try { db.exec("ROLLBACK"); } catch { /* transaction already ended */ }
    }
    if (published) await fs.rm(conversationPath, { force: true }).catch(() => undefined);
    if (error instanceof AdapterError) throw error;
    throw new AdapterError("TARGET_WRITE_CONFLICT", "Could not atomically install Antigravity conversation", { error: String(error) });
  } finally {
    db?.close();
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
  try {
    await publishSummaryCache(targetRoot, build.conversationId, build.summaryProto);
  } catch (error) {
    await removeNativeConversation(targetRoot, build.conversationId).catch(() => undefined);
    throw error;
  }
  return {
    conversationId: build.conversationId,
    conversationPath,
    summaryPath,
    stepCount: build.stepCount,
  };
}

export async function removeNativeConversation(base: string, conversationId: string): Promise<void> {
  requireUuid4(conversationId, "Antigravity conversation ID");
  const targetRoot = path.resolve(base);
  for (const suffix of [".db", ".db-wal", ".db-shm"]) {
    await fs.rm(path.join(targetRoot, "conversations", `${conversationId}${suffix}`), { force: true });
  }
  const summaryPath = path.join(targetRoot, "conversation_summaries.db");
  if (!(await pathExists(summaryPath))) return;
  const db = new DatabaseSync(summaryPath);
  try {
    db.exec("PRAGMA busy_timeout = 15000");
    const tables = new Set<string>(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row: any) => String(row.name)));
    db.exec("BEGIN IMMEDIATE");
    if (tables.has("conversations_fts")) {
      db.prepare("DELETE FROM conversations_fts WHERE conversation_id = ?").run(conversationId);
    }
    if (tables.has("conversation_parents")) {
      db.prepare("DELETE FROM conversation_parents WHERE conversation_id = ?").run(conversationId);
    }
    if (tables.has("conversation_summaries")) {
      db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(conversationId);
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction already ended */ }
    throw error instanceof AdapterError
      ? error
      : new AdapterError("ROLLBACK_FAILED", "Could not remove Antigravity summary row", { error: String(error) });
  } finally {
    db.close();
  }
  await removeSummaryCacheEntry(targetRoot, conversationId);
}

export function readNativeConversation(databasePath: string): NativeConversationProjection {
  let db: any;
  try {
    db = new DatabaseSync(path.resolve(databasePath), { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA trusted_schema = OFF");
    const integrity = db.prepare("PRAGMA integrity_check(1)").get();
    const trajectoryRows = db.prepare(
      "SELECT trajectory_id,cascade_id,trajectory_type,source FROM trajectory_meta WHERE trajectory_type=? AND source=?",
    ).all(ANTIGRAVITY_TRAJECTORY_TYPE_CASCADE, ANTIGRAVITY_DESKTOP_SOURCE);
    if (trajectoryRows.length !== 1) {
      throw new AdapterError("INVALID_NATIVE_FORMAT", "Antigravity database must contain one desktop cascade trajectory");
    }
    const trajectory = trajectoryRows[0];
    const conversationId = requireUuid4(String(trajectory.cascade_id), "Antigravity conversation ID");
    const trajectoryId = requireUuid4(String(trajectory.trajectory_id), "Antigravity trajectory ID");
    const metadataRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get();
    const trajectoryMetadata = metadataRow?.data ? decodeFields(Buffer.from(metadataRow.data)) : [];
    const startedAt = decodeTimestamp(optionalBytes(trajectoryMetadata, 2));
    const projectId = optionalText(trajectoryMetadata, 18) ?? undefined;
    const workspaceUri = optionalText(trajectoryMetadata, 7) ?? undefined;
    let cwd: string | undefined;
    if (workspaceUri?.startsWith("file:")) {
      try { cwd = fileURLToPath(workspaceUri); } catch { cwd = undefined; }
    }

    const rows = db.prepare("SELECT idx,step_type,status,metadata,step_payload FROM steps ORDER BY idx").all();
    const events: NativeProjectionEvent[] = [];
    const pending = new Map<string, PendingCall>();
    for (const [expectedIndex, row] of rows.entries()) {
      if (Number(row.idx) !== expectedIndex) {
        throw new AdapterError("INVALID_NATIVE_FORMAT", "Antigravity step indices are not contiguous");
      }
      const stepType = Number(row.step_type);
      const status = Number(row.status);
      const payloadNumber = STEP_PAYLOAD_FIELDS[stepType];
      if (!payloadNumber) continue;
      const outer = decodeFields(Buffer.from(row.step_payload));
      if (requiredVarint(outer, 1, "step type") !== stepType || requiredVarint(outer, 4, "step status") !== status) {
        throw new AdapterError("INVALID_NATIVE_FORMAT", "Antigravity step row and protobuf envelope disagree");
      }
      const payload = decodeFields(requiredBytes(outer, payloadNumber, "step payload"));
      if (stepType === ANTIGRAVITY_STEP_TYPE_SYSTEM_MESSAGE) {
        const text = optionalText(payload, 1);
        if (text) events.push({ type: "system", text });
        continue;
      }
      if (stepType === ANTIGRAVITY_STEP_TYPE_USER_INPUT) {
        const text = optionalText(payload, 2) ?? optionalText(payload, 1);
        if (text) events.push({ type: "user", text });
        continue;
      }
      if (stepType === ANTIGRAVITY_STEP_TYPE_PLANNER_RESPONSE) {
        const text = optionalText(payload, 1);
        if (text) events.push({ type: "assistant", text });
        for (const callData of bytesValues(payload, 7)) {
          const call = decodeToolCall(callData);
          pending.set(call.id, call);
          events.push({ type: "tool_call", id: call.id, name: call.name, input: call.input });
        }
        continue;
      }
      if (stepType === ANTIGRAVITY_STEP_TYPE_GENERIC) {
        const result = decodeFields(requiredBytes(payload, 2, "generic tool result"));
        const text = optionalText(result, 1) ?? "";
        const metadata = row.metadata ? decodeFields(Buffer.from(row.metadata)) : [];
        const linked = optionalBytes(metadata, 4);
        let call = linked ? decodeToolCall(linked) : undefined;
        if (!call) {
          const linkageId = genericResultLinkageId(result);
          call = linkageId ? pending.get(linkageId) : pending.values().next().value;
        }
        if (!call) call = { id: genericResultLinkageId(result) ?? `antigravity-result-${expectedIndex}`, name: "generic", input: {} };
        pending.delete(call.id);
        events.push({
          type: "tool_result",
          id: call.id,
          name: call.name,
          input: call.input,
          text,
          isError: status === ANTIGRAVITY_STEP_STATUS_ERROR,
        });
      }
    }
    return {
      conversationId,
      trajectoryId,
      projectId,
      startedAt,
      cwd,
      source: Number(trajectory.source),
      trajectoryType: Number(trajectory.trajectory_type),
      stepCount: rows.length,
      events,
      projectionSha256: nativeProjectionSha256(events),
      integrityOk: integrity?.integrity_check === "ok",
    };
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Could not read Antigravity SQLite conversation", { error: String(error) });
  } finally {
    db?.close();
  }
}

function buildStepRow(
  event: NativeProjectionEvent,
  index: number,
  conversationId: string,
  trajectoryId: string,
  executionId: string,
  timestampMs: number,
): StepRow {
  const reference = Buffer.concat([
    fieldText(1, trajectoryId),
    fieldVarint(2, index),
    ...(index > 0 ? [fieldVarint(3, 1)] : []),
    fieldText(4, conversationId),
  ]);
  const source = event.type === "system" ? 5 : event.type === "user" ? 4 : 2;
  let stepType: number;
  let status = ANTIGRAVITY_STEP_STATUS_DONE;
  let nativePayload: Buffer;
  let extraMetadata: Buffer = Buffer.alloc(0);

  if (event.type === "system") {
    stepType = ANTIGRAVITY_STEP_TYPE_SYSTEM_MESSAGE;
    nativePayload = fieldText(1, event.text);
  } else if (event.type === "user") {
    stepType = ANTIGRAVITY_STEP_TYPE_USER_INPUT;
    nativePayload = Buffer.concat([
      fieldText(2, event.text),
      fieldBytes(3, fieldText(1, event.text)),
      fieldBytes(4, Buffer.alloc(0)),
      fieldText(19, randomUUID()),
    ]);
  } else if (event.type === "assistant") {
    stepType = ANTIGRAVITY_STEP_TYPE_PLANNER_RESPONSE;
    nativePayload = Buffer.concat([
      fieldText(1, event.text),
      fieldText(6, `bot-${randomUUID()}`),
      fieldText(8, event.text),
      fieldVarint(12, 2),
    ]);
  } else if (event.type === "tool_call") {
    stepType = ANTIGRAVITY_STEP_TYPE_PLANNER_RESPONSE;
    nativePayload = Buffer.concat([fieldText(6, `bot-${randomUUID()}`), fieldBytes(7, encodeToolCall(event))]);
  } else {
    stepType = ANTIGRAVITY_STEP_TYPE_GENERIC;
    status = event.isError ? ANTIGRAVITY_STEP_STATUS_ERROR : ANTIGRAVITY_STEP_STATUS_DONE;
    const linkage = Buffer.concat([fieldText(1, "session_migrate_call_id"), fieldText(2, event.id)]);
    const result = Buffer.concat([fieldText(1, event.text), fieldBytes(2, linkage)]);
    nativePayload = Buffer.concat([...genericArgumentEntries(event.input), fieldBytes(2, result)]);
    extraMetadata = fieldBytes(4, encodeToolCall(event));
  }

  const metadata = Buffer.concat([
    fieldBytes(1, encodeTimestamp(timestampMs)),
    fieldVarint(3, source),
    fieldText(12, executionId),
    extraMetadata,
    fieldBytes(20, reference),
  ]);
  const payload = Buffer.concat([
    fieldVarint(1, stepType),
    fieldVarint(4, status),
    fieldBytes(5, metadata),
    fieldBytes(STEP_PAYLOAD_FIELDS[stepType], nativePayload),
  ]);
  return { index, stepType, status, source, executionId, timestamp: timestampMs, metadata, payload };
}

function encodeToolCall(call: { id: string; name: string; input: unknown }): Buffer {
  let argumentsJson = "{}";
  try { argumentsJson = JSON.stringify(call.input) ?? "{}"; } catch { argumentsJson = "{}"; }
  return Buffer.concat([fieldText(1, call.id), fieldText(2, call.name), fieldText(3, argumentsJson)]);
}

function decodeToolCall(data: Buffer): PendingCall {
  const fields = decodeFields(data);
  const id = requiredText(fields, 1, "tool call ID");
  const name = requiredText(fields, 2, "tool call name");
  const argumentsText = requiredText(fields, 3, "tool call arguments");
  let input: unknown = {};
  try { input = JSON.parse(argumentsText); } catch { input = { raw: argumentsText }; }
  return { id, name, input };
}

function genericArgumentEntries(value: unknown): Buffer[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const entries: Buffer[] = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!key) continue;
    let rendered: string;
    try { rendered = JSON.stringify(item) ?? "null"; } catch { continue; }
    entries.push(fieldBytes(1, Buffer.concat([fieldText(1, key), fieldText(2, rendered)])));
  }
  return entries;
}

function genericResultLinkageId(result: WireField[]): string | undefined {
  for (const entryData of bytesValues(result, 2)) {
    const entry = decodeFields(entryData);
    if (optionalText(entry, 1) === "session_migrate_call_id") return optionalText(entry, 2) ?? undefined;
  }
  return undefined;
}

function encodeTrajectoryMetadata(conversationId: string, timestamp: number, workspaceUri: string, projectId: string): Buffer {
  return Buffer.concat([
    fieldBytes(1, fieldText(1, workspaceUri)),
    fieldBytes(2, encodeTimestamp(timestamp)),
    fieldText(6, conversationId),
    fieldText(7, workspaceUri),
    fieldText(18, projectId),
  ]);
}

function encodeSummaryProto(options: {
  title: string;
  preview: string;
  stepCount: number;
  timestamp: number;
  trajectoryId: string;
  conversationId: string;
  projectId: string;
  workspaceUri: string;
  lastUserInputIndex: number;
  trajectoryMetadata: Buffer;
}): Buffer {
  const modified = encodeTimestamp(options.timestamp);
  const summaryTrajectoryMetadata = Buffer.concat([
    fieldBytes(2, modified),
    fieldText(3, randomUUID()),
    fieldText(6, options.conversationId),
    fieldText(18, options.projectId),
    fieldVarint(22, 4),
    fieldVarint(28, 4),
  ]);
  return Buffer.concat([
    fieldText(1, options.title),
    fieldVarint(2, options.stepCount),
    fieldBytes(3, modified),
    fieldText(4, options.trajectoryId),
    fieldVarint(5, 1),
    fieldBytes(7, modified),
    fieldBytes(10, modified),
    fieldBytes(15, fieldText(1, options.title)),
    fieldVarint(16, options.lastUserInputIndex),
    fieldBytes(17, summaryTrajectoryMetadata),
    fieldVarint(22, 4),
  ]);
}

function encodeTimestamp(milliseconds: number): Buffer {
  const seconds = Math.floor(milliseconds / 1_000);
  const nanos = Math.max(0, Math.floor((milliseconds - seconds * 1_000) * 1_000_000));
  return Buffer.concat([fieldVarint(1, seconds), fieldVarint(2, nanos)]);
}

function decodeTimestamp(data: Buffer | undefined): string | undefined {
  if (!data) return undefined;
  const fields = decodeFields(data);
  const seconds = optionalVarint(fields, 1);
  if (seconds === undefined) return undefined;
  const nanos = optionalVarint(fields, 2) ?? 0;
  const date = new Date(seconds * 1_000 + Math.floor(nanos / 1_000_000));
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function varint(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) throw new AdapterError("INVALID_NATIVE_FORMAT", "Invalid protobuf varint");
  const bytes: number[] = [];
  let current = value;
  while (current >= 0x80) {
    bytes.push((current & 0x7f) | 0x80);
    current = Math.floor(current / 128);
  }
  bytes.push(current);
  return Buffer.from(bytes);
}

function fieldVarint(number: number, value: number): Buffer {
  return Buffer.concat([varint(number << 3), varint(value)]);
}

function fieldBytes(number: number, value: Buffer | Uint8Array | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  if (bytes.length > MAX_PROTO_VALUE_BYTES) throw new AdapterError("INVALID_NATIVE_FORMAT", "Protobuf value exceeds the size limit");
  return Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
}

function fieldText(number: number, value: string): Buffer {
  return fieldBytes(number, value);
}

function encodeWireField(field: WireField): Buffer {
  if (field.wireType === 0) return fieldVarint(field.number, Number(field.value));
  if (field.wireType === 2) return fieldBytes(field.number, Buffer.from(field.value as Buffer));
  if (field.wireType === 1 || field.wireType === 5) {
    const bytes = Buffer.from(field.value as Buffer);
    return Buffer.concat([varint((field.number << 3) | field.wireType), bytes]);
  }
  throw new AdapterError("INVALID_NATIVE_FORMAT", `Unsupported protobuf wire type: ${field.wireType}`);
}

function decodeFields(data: Buffer): WireField[] {
  const fields: WireField[] = [];
  let offset = 0;
  const readVarint = (): number => {
    let value = 0;
    let scale = 1;
    for (let index = 0; index < 10; index += 1) {
      if (offset >= data.length) throw new AdapterError("INVALID_NATIVE_FORMAT", "Truncated protobuf varint");
      const byte = data[offset++];
      value += (byte & 0x7f) * scale;
      if (!Number.isSafeInteger(value)) throw new AdapterError("INVALID_NATIVE_FORMAT", "Protobuf varint exceeds the safe integer range");
      if (byte < 0x80) return value;
      scale *= 128;
    }
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Protobuf varint is too long");
  };
  while (offset < data.length) {
    if (fields.length >= MAX_PROTO_FIELDS) throw new AdapterError("INVALID_NATIVE_FORMAT", "Protobuf field count exceeds the limit");
    const tag = readVarint();
    const number = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (!number) throw new AdapterError("INVALID_NATIVE_FORMAT", "Protobuf field number is invalid");
    if (wireType === 0) {
      fields.push({ number, wireType, value: readVarint() });
      continue;
    }
    if (wireType === 2) {
      const length = readVarint();
      if (length > MAX_PROTO_VALUE_BYTES || offset + length > data.length) {
        throw new AdapterError("INVALID_NATIVE_FORMAT", "Protobuf length-delimited value is invalid");
      }
      fields.push({ number, wireType, value: data.subarray(offset, offset + length) });
      offset += length;
      continue;
    }
    if (wireType === 1 || wireType === 5) {
      const length = wireType === 1 ? 8 : 4;
      if (offset + length > data.length) throw new AdapterError("INVALID_NATIVE_FORMAT", "Truncated protobuf fixed value");
      fields.push({ number, wireType, value: data.subarray(offset, offset + length) });
      offset += length;
      continue;
    }
    throw new AdapterError("INVALID_NATIVE_FORMAT", `Unsupported protobuf wire type: ${wireType}`);
  }
  return fields;
}

function bytesValues(fields: WireField[], number: number): Buffer[] {
  return fields.filter((field) => field.number === number && field.wireType === 2).map((field) => field.value as Buffer);
}

function optionalBytes(fields: WireField[], number: number): Buffer | undefined {
  const values = bytesValues(fields, number);
  if (values.length > 1) throw new AdapterError("INVALID_NATIVE_FORMAT", "Singular protobuf bytes field is repeated");
  return values[0];
}

function requiredBytes(fields: WireField[], number: number, description: string): Buffer {
  const value = optionalBytes(fields, number);
  if (!value) throw new AdapterError("INVALID_NATIVE_FORMAT", `Antigravity ${description} is missing`);
  return value;
}

function optionalVarint(fields: WireField[], number: number): number | undefined {
  const values = fields.filter((field) => field.number === number && field.wireType === 0);
  if (values.length > 1) throw new AdapterError("INVALID_NATIVE_FORMAT", "Singular protobuf integer field is repeated");
  return values[0] ? Number(values[0].value) : undefined;
}

function requiredVarint(fields: WireField[], number: number, description: string): number {
  const value = optionalVarint(fields, number);
  if (value === undefined) throw new AdapterError("INVALID_NATIVE_FORMAT", `Antigravity ${description} is missing`);
  return value;
}

function optionalText(fields: WireField[], number: number): string | undefined {
  const value = optionalBytes(fields, number);
  if (!value) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Antigravity protobuf text is not UTF-8");
  }
}

function requiredText(fields: WireField[], number: number, description: string): string {
  const value = optionalText(fields, number);
  if (value === undefined || !value) throw new AdapterError("INVALID_NATIVE_FORMAT", `Antigravity ${description} is missing`);
  return value;
}

function requireUuid4(value: string, description: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new AdapterError("INVALID_PLAN", `${description} must be a canonical UUIDv4`);
  }
  return value.toLowerCase();
}

function normalizeTimestamp(value?: string): number {
  const milliseconds = value ? Date.parse(value) : Date.now();
  if (!Number.isFinite(milliseconds)) throw new AdapterError("INVALID_PLAN", "Antigravity write timestamp is invalid");
  return milliseconds;
}

function sqliteTimestamp(value: number): string {
  return new Date(value).toISOString().replace("T", " ").replace("Z", "+00:00");
}

async function ensureSummaryDatabase(summariesPath: string): Promise<void> {
  await fs.mkdir(path.dirname(summariesPath), { recursive: true });
  if (await pathExists(summariesPath)) {
    const stat = await fs.lstat(summariesPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new AdapterError("INVALID_NATIVE_FORMAT", "Antigravity summary database must be a regular file");
    }
  } else {
    const staged = path.join(path.dirname(summariesPath), `.conversation_summaries.${process.pid}.${randomUUID()}.tmp`);
    await fs.writeFile(staged, "", { flag: "wx" });
    try {
      const db = new DatabaseSync(staged);
      try {
        db.exec(`
          CREATE TABLE conversation_summaries (
            conversation_id text,
            title text NOT NULL DEFAULT "",
            preview text NOT NULL DEFAULT "",
            step_count integer NOT NULL DEFAULT 0,
            last_modified_time datetime NOT NULL,
            workspace_uris text NOT NULL,
            status text NOT NULL DEFAULT "",
            source text NOT NULL DEFAULT "",
            project_id text NOT NULL DEFAULT "",
            agent_name text NOT NULL DEFAULT "",
            parent_conversation_id text NOT NULL DEFAULT "",
            nesting_depth integer NOT NULL DEFAULT 0,
            battle_id text NOT NULL DEFAULT "",
            winning_conversation_id text NOT NULL DEFAULT "",
            not_fully_idle numeric NOT NULL DEFAULT false,
            killed numeric NOT NULL DEFAULT false,
            last_user_input_time datetime NOT NULL,
            last_user_input_step_index integer NOT NULL DEFAULT -1,
            app_data_dir text NOT NULL DEFAULT "",
            raw_summary blob,
            group_id text NOT NULL DEFAULT "",
            PRIMARY KEY (conversation_id)
          );
          CREATE INDEX idx_conversation_summaries_last_user_input_time
            ON conversation_summaries(last_user_input_time);
          CREATE INDEX idx_conversation_summaries_last_modified_time
            ON conversation_summaries(last_modified_time);
        `);
      } finally {
        db.close();
      }
      try {
        await fs.link(staged, summariesPath);
      } catch (error) {
        if ((error as { code?: string })?.code !== "EEXIST") throw error;
      }
    } finally {
      await fs.rm(staged, { force: true }).catch(() => undefined);
    }
  }

  const db = new DatabaseSync(summariesPath);
  try {
    db.exec("PRAGMA busy_timeout = 15000");
    assertSummarySchema(db);
    const columns = summaryColumns(db);
    if (!columns.includes("raw_summary")) db.exec("ALTER TABLE conversation_summaries ADD COLUMN raw_summary BLOB");
    if (!columns.includes("group_id")) db.exec("ALTER TABLE conversation_summaries ADD COLUMN group_id TEXT NOT NULL DEFAULT ''");
    const tables = new Set<string>(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row: any) => String(row.name)));
    if (!tables.has("conversations_fts")) {
      db.exec(`CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED, chunk_last_step UNINDEXED,
        last_modified_time UNINDEXED, step_count UNINDEXED, last_step_created_at UNINDEXED, archived UNINDEXED,
        user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED,
        title, workspace, project, user_body, agent_body,
        tokenize='unicode61 remove_diacritics 2', prefix='1 2 3'
      )`);
    }
    if (!tables.has("search_schema_version")) {
      db.exec("CREATE TABLE search_schema_version (version INTEGER PRIMARY KEY)");
      db.prepare("INSERT INTO search_schema_version(version) VALUES(3)").run();
    }
    if (!tables.has("conversation_parents")) {
      db.exec("CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID");
    }
    db.exec("PRAGMA user_version=3");
  } finally {
    db.close();
  }
}

function summaryColumns(db: any): string[] {
  return db.prepare("PRAGMA table_info(conversation_summaries)").all().map((row: any) => String(row.name));
}

function assertSummarySchema(db: any): void {
  const columns = summaryColumns(db);
  const missing = SUMMARY_COLUMNS.filter((column) => !columns.includes(column));
  if (missing.length) {
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Antigravity summary schema is missing required columns", { missing });
  }
}

async function pathExists(value: string): Promise<boolean> {
  try {
    await fs.access(value);
    return true;
  } catch {
    return false;
  }
}
