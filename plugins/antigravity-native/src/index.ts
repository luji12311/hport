import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defineAdapter, DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { BeginWriteOptions, CommitWriteOptions, PluginContext } from "@harnessbridge/plugin-sdk";
import { IRSchema } from "@harnessbridge/protocol";
import type {
  AdapterManifest,
  Block,
  Degradation,
  HarnessDetection,
  IR,
  IREntry,
  OperationStatus,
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
  assertSourceUnchanged,
  atomicWriteFile,
  contentHash,
  getEnv,
  getHome,
  isoFromUnknown,
  journalPathFor,
  makeDegradation,
  normalizeTitle,
  operationSignal,
  parseJsonLines,
  pathExists,
  pathRefToNative,
  readJsonFile,
  safeId,
  sha256,
  throwIfAborted,
  toPathRef,
  writeJsonAtomic,
  type Json,
} from "./common.js";
import {
  analyzeNativeConversation,
  ANTIGRAVITY_OUTSIDE_PROJECT,
  buildNativeConversation,
  installNativeConversation,
  readNativeConversation,
  removeNativeConversation,
  type NativeConversationBuild,
  type NativeProjectionEvent,
} from "./native-writer.js";
import { detectAntigravityRuntime } from "./runtime.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.antigravity-native",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Antigravity 原生导入", en: "Antigravity Native Import" },
  description: {
    "zh-CN": "将 Codex、Claude Code 等会话以原生 SQLite/protobuf 结构写入 Antigravity",
    en: "Write Codex, Claude Code, and other sessions into Antigravity using native SQLite/protobuf structures",
  },
  publisher: { id: "harnessbridge", name: "HarnessBridge" },
  entrypoints: { windows: ["node", "dist/index.js"], linux: ["node", "dist/index.js"], macos: ["node", "dist/index.js"] },
  transport: "stdio-jsonrpc",
  capabilities: [
    "discover",
    "read",
    "write",
    "verify",
    "resume.native",
    "resume.handoff",
    "tool.calls",
    "tool.results",
    "reasoning.plaintext",
    "images.reference",
    "artifacts",
    "source_fingerprint",
    "atomic_write",
    "handoff.markdown",
    "handoff.prompt",
  ],
  permissions: ["session.discover", "session.read", "session.write", "session.delete", "asset.read", "asset.write", "fs.read", "fs.write", "network.http", "process.exec", "env.read"],
  limits: { maxRpcFrameBytes: 16_777_216, maxSessionBytes: 536_870_912, maxAssetBytes: 104_857_600, maxAssetsPerSession: 10_000, maxEntriesPerRead: 100_000, operationTimeoutMs: 300_000, maxConcurrentOperations: 2 },
  compatibility: { core: ">=0.1.0", harnessVersions: [">=2.34.0"], testedHarnessVersions: ["2.34.0", "2.36.0"] },
  handoff: { markdown: true, prompt: true, referenceFile: true, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: ["~/.gemini/antigravity"],
    format: "sqlite",
    nativeWrite: "native-sqlite",
    harnessKind: "ide",
    runtime: {
      fs: {
        read: [
          "~/.gemini/antigravity",
          "~/AppData/Local/Programs/Antigravity",
          "~/AppData/Local/Antigravity",
          "C:/Program Files/Antigravity",
          "C:/Program Files (x86)/Antigravity",
          "/Applications/Antigravity.app",
          "/usr/bin",
          "/usr/local/bin",
          "/opt",
        ],
        write: ["~/.gemini/antigravity"],
      },
      network: {
        allowHosts: ["127.0.0.1", "localhost", "::1", "[::1]"],
      },
    },
  },
};

const PLUGIN_ID = manifest.id;

type NativeJournalState = "STAGED" | "COMMIT_UNKNOWN" | "COMMITTED" | "FAILED" | "ROLLED_BACK";
type AntigravityWriteStrategy = "native-sqlite";
type AntigravityProjectMappingOutcome = "reused" | "created" | "outside-of-project";

interface NativeJournal {
  version: 1;
  operationId: string;
  idempotencyKey: string;
  planHash: string;
  state: NativeJournalState;
  createdAt: string;
  updatedAt: string;
  plan: WritePlan;
  projectionSha256: string;
  nativeDegradations: Degradation[];
  mappingDegradations: Degradation[];
  projectMappingOutcome: AntigravityProjectMappingOutcome;
  writeStrategy: AntigravityWriteStrategy;
  contentFormat: "ir";
  semanticDegradation: boolean;
  migrationLevel: "native";
  targetRoot: string;
  targetPath: string;
  workspaceUri: string;
  targetProjectId?: string;
  model: string;
  stagedDbPath: string;
  stagedDbSha256: string;
  summaryProtoBase64: string;
  conversationId: string;
  trajectoryId: string;
  projectId: string;
  stepCount: number;
  lastUserInputIndex: number;
  preview: string;
  manifestPath: string;
  mutationStartedAt?: string;
  reconciliationError?: string;
  result?: WriteResult;
  error?: string;
  cleanupErrors?: string[];
}

function root(ctx: PluginContext, query?: SessionQuery): string {
  const queryValue = query as (SessionQuery & { root?: string | PathRef; filters?: Record<string, unknown> }) | undefined;
  const queryRoot = queryValue?.filters?.root ?? queryValue?.root ?? queryValue?.filters?.storageRoot;
  if (queryRoot) return pathRefToNative(queryRoot as string | PathRef, ctx);
  const override = getEnv(ctx).ANTIGRAVITY_HOME?.trim();
  return override || path.join(getHome(ctx), ".gemini", "antigravity");
}

function openDb(filePath: string, readOnly = true): any {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
  return new DatabaseSync(filePath, { readOnly });
}

function workspacePaths(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    return entries.flatMap((entry) => {
      if (typeof entry !== "string") return [];
      if (entry.startsWith("file://")) {
        try {
          const decoded = decodeURIComponent(fileURLToPath(entry));
          return [decoded.replace(/^\/([a-zA-Z]:)/, "$1")];
        } catch {
          return [];
        }
      }
      return [entry];
    });
  } catch {
    return [];
  }
}

function workspacePath(value: unknown): string | undefined {
  return workspacePaths(value)[0];
}

function projectName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return path.win32.basename(value.replace(/[\\/]+$/, "")) || path.posix.basename(value);
}

function comparablePath(value: string): string {
  const normalized = path.win32.normalize(value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function transcriptBytes(base: string, id: string, signal?: AbortSignal): Promise<{ bytes: Buffer; filePath: string } | undefined> {
  throwIfAborted(signal);
  const fullDir = path.join(base, "brain", id, ".system_generated", "logs", "chunks", "transcript_full");
  if (await pathExists(fullDir)) {
    const names = (await fs.readdir(fullDir)).filter((name) => name.endsWith(".jsonl")).sort();
    const chunks: Buffer[] = [];
    for (const name of names) {
      throwIfAborted(signal);
      chunks.push(await fs.readFile(path.join(fullDir, name)));
    }
    if (chunks.length) return { bytes: Buffer.concat(chunks), filePath: fullDir };
  }
  const direct = path.join(base, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  if (await pathExists(direct)) return { bytes: await fs.readFile(direct), filePath: direct };
  const partialDir = path.join(base, "brain", id, ".system_generated", "logs", "chunks", "transcript");
  if (await pathExists(partialDir)) {
    const names = (await fs.readdir(partialDir)).filter((name) => name.endsWith(".jsonl")).sort();
    const chunks: Buffer[] = [];
    for (const name of names) {
      throwIfAborted(signal);
      chunks.push(await fs.readFile(path.join(partialDir, name)));
    }
    if (chunks.length) return { bytes: Buffer.concat(chunks), filePath: partialDir };
  }
  return undefined;
}

function cleanUserContent(value: string): string {
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(value);
  return request ? request[1].trim() : value;
}

function blocksForRecord(record: Json): Block[] {
  const blocks: Block[] = [];
  if (typeof record.content === "string" && record.content.trim()) {
    blocks.push({ type: "text", text: record.type === "USER_INPUT" ? cleanUserContent(record.content) : record.content });
  }
  if (typeof record.thinking === "string" && record.thinking.trim()) blocks.push({ type: "reasoning", text: record.thinking, visibility: "plaintext" });
  if (Array.isArray(record.tool_calls)) {
    for (const [index, call] of record.tool_calls.entries()) {
      blocks.push({ type: "tool_call", id: `call-${record.step_index ?? index}-${index}`, name: String(call?.name ?? "tool"), arguments: call?.args ?? {} });
    }
  }
  return blocks;
}

function roleForRecord(record: Json): IREntry["role"] {
  if (record.type === "USER_INPUT" || record.source === "USER_EXPLICIT") return "user";
  if (record.type === "SYSTEM_MESSAGE" || record.source === "SYSTEM") return "system";
  return "assistant";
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
      else if (block.type === "image" || block.type === "artifact") lines.push(`[${block.type}:${block.assetId}]`, "");
    }
  }
  return lines.join("\n");
}

function summarySchemaInfo(db: any): { userVersion: number; columns: string[] } {
  const userVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  const columns = db.prepare("PRAGMA table_info(conversation_summaries)").all().map((row: any) => String(row.name));
  return { userVersion, columns };
}

function assertSummarySchema(db: any): { userVersion: number; columns: string[] } {
  const info = summarySchemaInfo(db);
  const required = ["conversation_id", "workspace_uris", "project_id", "last_modified_time"];
  const missing = required.filter((column) => !info.columns.includes(column));
  if (missing.length) {
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Antigravity summary schema is missing required columns", {
      userVersion: info.userVersion,
      missing,
    });
  }
  return info;
}

async function findProjectIdsForPath(base: string, targetPath: string, signal?: AbortSignal): Promise<string[]> {
  const dbPath = path.join(base, "conversation_summaries.db");
  if (!(await pathExists(dbPath))) return [];
  const db = openDb(dbPath);
  try {
    assertSummarySchema(db);
    const rows = db.prepare("SELECT project_id, workspace_uris FROM conversation_summaries WHERE project_id <> ''").all();
    const matches = new Set<string>();
    for (const row of rows) {
      throwIfAborted(signal);
      const projectId = String(row.project_id ?? "").trim();
      if (!projectId || projectId === ANTIGRAVITY_OUTSIDE_PROJECT) continue;
      if (workspacePaths(row.workspace_uris).some((workspace) => comparablePath(workspace) === comparablePath(targetPath))) {
        matches.add(projectId);
      }
    }
    return [...matches];
  } finally {
    db.close();
  }
}

async function projectIdExists(base: string, projectId: string, signal?: AbortSignal): Promise<boolean> {
  throwIfAborted(signal);
  if (!projectId || projectId === ANTIGRAVITY_OUTSIDE_PROJECT) return false;
  const dbPath = path.join(base, "conversation_summaries.db");
  if (!(await pathExists(dbPath))) return false;
  const db = openDb(dbPath);
  try {
    assertSummarySchema(db);
    return Boolean(db.prepare("SELECT 1 FROM conversation_summaries WHERE project_id = ? LIMIT 1").get(projectId));
  } finally {
    db.close();
  }
}

async function findProjectWorkspaces(base: string, projectId: string, signal?: AbortSignal): Promise<string[]> {
  const dbPath = path.join(base, "conversation_summaries.db");
  if (!(await pathExists(dbPath))) return [];
  const db = openDb(dbPath);
  try {
    assertSummarySchema(db);
    const rows = db.prepare("SELECT workspace_uris FROM conversation_summaries WHERE project_id = ? AND workspace_uris <> ''").all(projectId);
    const workspaces = new Map<string, string>();
    for (const row of rows) {
      throwIfAborted(signal);
      for (const workspace of workspacePaths(row.workspace_uris)) {
        workspaces.set(comparablePath(workspace), workspace);
      }
    }
    return [...workspaces.values()];
  } finally {
    db.close();
  }
}

async function resolveTarget(ctx: PluginContext, input: PlanWriteInput): Promise<{
  targetPath: string;
  workspaceUri: string;
  projectId: string;
  requestedProjectId?: string;
  projectMappingOutcome: AntigravityProjectMappingOutcome;
  model: string;
  mappingEvidence: string[];
  mappingDegradations: Degradation[];
}> {
  const signal = operationSignal(ctx);
  const ir = input.ir as IR;
  const options = input.options ?? {};
  const targetMode = options.targetMode ?? "reuse-source-project";
  const explicitPath = options.targetPath ?? input.target.metadata?.targetPath ?? input.target.path?.absolutePath;
  const targetPath = pathRefToNative(
    String(explicitPath ?? ir.session.cwd?.absolutePath ?? ir.session.projectRef?.rootPath?.absolutePath ?? process.cwd()),
    ctx,
  );
  const requestedProjectId = options.targetProjectId ?? input.target.projectId ?? (input.target.metadata?.targetProjectId as string | undefined);
  const base = root(ctx);
  const pathProjectIds = await findProjectIdsForPath(base, targetPath, signal);
  if (pathProjectIds.length > 1) {
    throw new AdapterError("TARGET_WRITE_CONFLICT", "Multiple Antigravity projects resolve to the target workspace path; choose an existing project or use custom-path", {
      selectedPath: targetPath,
      projectIds: pathProjectIds,
    });
  }
  const pathProjectId = pathProjectIds[0];
  const mappingEvidence: string[] = [];
  const mappingDegradations: Degradation[] = [];
  let projectId = ANTIGRAVITY_OUTSIDE_PROJECT;
  let projectMappingOutcome: AntigravityProjectMappingOutcome = "outside-of-project";

  const degradeOutsideProject = (reason: string, message: string, details?: Record<string, unknown>): void => {
    projectId = ANTIGRAVITY_OUTSIDE_PROJECT;
    projectMappingOutcome = "outside-of-project";
    mappingEvidence.push(reason, ANTIGRAVITY_OUTSIDE_PROJECT);
    mappingDegradations.push(makeDegradation(
      "project.mapping",
      message,
      1,
      "text-fallback",
      "warning",
      "project.mapping",
      { reason, targetPath, ...(details ?? {}) },
    ));
  };

  if (targetMode === "choose-existing") {
    if (!requestedProjectId) {
      throw new AdapterError("TARGET_NOT_FOUND", "Antigravity choose-existing requires targetProjectId", { targetPath });
    }
    if (!(await projectIdExists(base, requestedProjectId, signal))) {
      throw new AdapterError("TARGET_NOT_FOUND", `Antigravity project not found: ${requestedProjectId}`, {
        projectId: requestedProjectId,
        targetPath,
      });
    }
    const existingWorkspaces = await findProjectWorkspaces(base, requestedProjectId, signal);
    if (!existingWorkspaces.some((workspace) => comparablePath(workspace) === comparablePath(targetPath))) {
      throw new AdapterError("TARGET_WRITE_CONFLICT", "Antigravity targetProjectId resolves to a different workspace path; use custom-path to import outside that project", {
        projectId: requestedProjectId,
        selectedPath: targetPath,
        existingPaths: existingWorkspaces,
      });
    }
    projectId = requestedProjectId;
    projectMappingOutcome = "reused";
    mappingEvidence.push("targetProjectId", "project.workspace-match");
  } else if (targetMode === "custom-path") {
    if (requestedProjectId && await projectIdExists(base, requestedProjectId, signal)) {
      const existingWorkspaces = await findProjectWorkspaces(base, requestedProjectId, signal);
      if (existingWorkspaces.some((workspace) => comparablePath(workspace) === comparablePath(targetPath))) {
        projectId = requestedProjectId;
        projectMappingOutcome = "reused";
        mappingEvidence.push("targetProjectId", "project.workspace-match");
      } else {
        degradeOutsideProject("requested-project.path-mismatch", "Antigravity targetProjectId is bound to another workspace; custom-path import will use outside-of-project", {
          projectId: requestedProjectId,
          existingPaths: existingWorkspaces,
        });
      }
    } else if (pathProjectId) {
      projectId = pathProjectId;
      projectMappingOutcome = "reused";
      mappingEvidence.push("workspace-path");
    } else if (requestedProjectId && requestedProjectId !== ANTIGRAVITY_OUTSIDE_PROJECT) {
      projectId = requestedProjectId;
      projectMappingOutcome = "created";
      mappingEvidence.push("custom-path.targetProjectId");
    } else {
      degradeOutsideProject("custom-path.no-project", "No Antigravity project is bound to the custom target path; import will use outside-of-project");
    }
  } else {
    if (requestedProjectId) mappingEvidence.push("source-project-id-ignored");
    if (pathProjectId) {
      projectId = pathProjectId;
      projectMappingOutcome = "reused";
      mappingEvidence.push("workspace-path");
    } else {
      degradeOutsideProject("workspace-path-miss", "No Antigravity project is bound to the target workspace; source project reuse will import outside-of-project");
    }
  }

  const model = String(input.target.metadata?.model ?? (options.policy?.model as string | undefined) ?? ir.session.model ?? "flash");
  return {
    targetPath,
    workspaceUri: pathToFileURL(targetPath).href,
    projectId,
    requestedProjectId,
    projectMappingOutcome,
    model,
    mappingEvidence,
    mappingDegradations,
  };
}

function nativeManifestPath(base: string, operationId: string): string {
  return path.join(base, ".harnessbridge", "manifests", `${safeId(operationId)}.json`);
}

async function findManifestForConversation(base: string, conversationId: string, signal?: AbortSignal): Promise<Json | undefined> {
  const dir = path.join(base, ".harnessbridge", "manifests");
  const names = await fs.readdir(dir).catch(() => []);
  for (const name of names) {
    throwIfAborted(signal);
    if (!name.endsWith(".json")) continue;
    const value = await readJsonFile<Json>(path.join(dir, name), signal).catch((error) => {
      if (signal?.aborted) throw error;
      return undefined;
    });
    if (value?.conversationId === conversationId) return value;
  }
  return undefined;
}

async function readSummary(base: string, nativeId: string): Promise<{ row?: any; schema?: { userVersion: number; columns: string[] } }> {
  const dbPath = path.join(base, "conversation_summaries.db");
  if (!(await pathExists(dbPath))) return {};
  const db = openDb(dbPath);
  try {
    const schema = assertSummarySchema(db);
    const row = db.prepare("SELECT * FROM conversation_summaries WHERE conversation_id = ?").get(nativeId);
    return { row, schema };
  } finally {
    db.close();
  }
}

async function verifyTarget(
  ctx: PluginContext,
  ref: SessionRef,
  expected?: { planHash?: string; sourceRevisionHash?: string },
  signal?: AbortSignal,
): Promise<VerificationReport> {
  throwIfAborted(signal);
  const base = pathRefToNative((ref.metadata?.root ?? root(ctx)) as string | PathRef, ctx);
  const nativeId = ref.nativeId ?? (ref.metadata?.sessionId as string | undefined);
  const dbPath = path.join(base, "conversations", `${nativeId}.db`);
  const summaryResult = nativeId ? await readSummary(base, nativeId) : {};
  const summary = summaryResult.row;
  const schemaInfo = summaryResult.schema;
  let native: ReturnType<typeof readNativeConversation> | undefined;
  let readError: string | undefined;
  if (nativeId && await pathExists(dbPath)) {
    try {
      native = readNativeConversation(dbPath);
    } catch (error) {
      readError = String(error);
    }
  }
  const manifestPath = typeof ref.metadata?.manifestPath === "string" ? ref.metadata.manifestPath : undefined;
  const stored = manifestPath && await pathExists(manifestPath)
    ? await readJsonFile<Json>(manifestPath, signal)
    : nativeId ? await findManifestForConversation(base, nativeId, signal) : undefined;
  const targetPath = typeof ref.metadata?.targetPath === "string" ? ref.metadata.targetPath : undefined;
  const workspace = targetPath ? workspacePath(summary?.workspace_uris) : undefined;
  const expectedProjectId = ref.projectId ?? (typeof ref.metadata?.targetProjectId === "string" ? ref.metadata.targetProjectId : undefined);
  const expectedProjection = typeof stored?.projectionSha256 === "string"
    ? stored.projectionSha256
    : typeof ref.metadata?.projectionSha256 === "string" ? ref.metadata.projectionSha256 : undefined;
  const expectedOperation = typeof stored?.operationId === "string"
    ? stored.operationId
    : typeof ref.metadata?.operationId === "string" ? ref.metadata.operationId : undefined;
  const storedProjectMapping = stored?.projectMapping as Json | undefined;
  const expectedMappingOutcome = expectedProjectId === ANTIGRAVITY_OUTSIDE_PROJECT ? "outside-of-project" : undefined;
  let listed = false;
  if (nativeId && summary) {
    const page = await adapter.listSessions(ctx, { search: nativeId, limit: 1000, filters: { root: toPathRef(base) } });
    listed = page.sessions.some((session) => session.nativeId === nativeId);
  }
  const checks = [
    { name: "summary.exists", ok: Boolean(summary), actual: summary?.conversation_id },
    { name: "session.listed", ok: listed, expected: nativeId, actual: listed },
    { name: "conversation-db.exists", ok: Boolean(nativeId && await pathExists(dbPath)), actual: dbPath },
    { name: "sqlite.integrity", ok: Boolean(native?.integrityOk), actual: native?.integrityOk, message: readError },
    { name: "sqlite.trajectory", ok: Boolean(native && native.trajectoryType === 4 && native.source === 1), expected: { trajectoryType: 4, source: 1 }, actual: native ? { trajectoryType: native.trajectoryType, source: native.source } : undefined },
    { name: "steps.readable", ok: Boolean(native && native.stepCount > 0), actual: native?.stepCount, message: readError },
    { name: "content.projection", ok: !expectedProjection || native?.projectionSha256 === expectedProjection, expected: expectedProjection, actual: native?.projectionSha256 },
    { name: "operation.manifest", ok: !expectedOperation || stored?.operationId === expectedOperation, expected: expectedOperation, actual: stored?.operationId },
    { name: "workspace.bound", ok: !targetPath || Boolean(workspace && comparablePath(workspace) === comparablePath(targetPath)), expected: targetPath, actual: workspace },
    { name: "workspace.native", ok: !targetPath || Boolean(native?.cwd && comparablePath(native.cwd) === comparablePath(targetPath)), expected: targetPath, actual: native?.cwd },
    { name: "project-id", ok: !expectedProjectId || String(summary?.project_id ?? "") === expectedProjectId, expected: expectedProjectId, actual: summary?.project_id },
    { name: "project-id.native", ok: !expectedProjectId || native?.projectId === expectedProjectId, expected: expectedProjectId, actual: native?.projectId },
    { name: "project-mapping", ok: !storedProjectMapping || (String(storedProjectMapping.targetProjectId ?? "") === String(summary?.project_id ?? "") && (!expectedMappingOutcome || storedProjectMapping.outcome === expectedMappingOutcome)), expected: expectedMappingOutcome ?? storedProjectMapping?.targetProjectId, actual: storedProjectMapping },
    { name: "semantic-degradation", ok: !stored || (stored.writeStrategy === "native-sqlite" && stored.contentFormat === "ir" && stored.nativeFormat === "antigravity-sqlite" && stored.migrationLevel === "native"), expected: { writeStrategy: "native-sqlite", contentFormat: "ir", nativeFormat: "antigravity-sqlite", migrationLevel: "native" }, actual: stored },
    { name: "private-schema", ok: Boolean(schemaInfo), expected: "required-columns", actual: schemaInfo },
    { name: "plan-hash", ok: !expected?.planHash || stored?.planHash === expected.planHash, expected: expected?.planHash ?? stored?.planHash, actual: stored?.planHash },
    { name: "source-revision", ok: !expected?.sourceRevisionHash || stored?.sourceRevisionHash === expected.sourceRevisionHash, expected: expected?.sourceRevisionHash ?? stored?.sourceRevisionHash, actual: stored?.sourceRevisionHash },
  ];
  return {
    ok: checks.every((check) => check.ok),
    checks,
    degradations: Array.isArray(stored?.degradations) ? stored.degradations as Degradation[] : [],
    verifiedAt: new Date().toISOString(),
    target: ref,
    extensions: {
      actualStepCount: native?.stepCount,
      manifestPath: stored ? manifestPath ?? "discovered" : undefined,
      nativeSchemaUserVersion: schemaInfo?.userVersion,
      projectionSha256: native?.projectionSha256,
    },
  };
}

function targetForJournal(journal: NativeJournal): SessionRef {
  return {
    ...journal.plan.target,
    nativeId: journal.conversationId,
    projectId: journal.projectId,
    path: toPathRef(path.join(journal.targetRoot, "conversations", `${journal.conversationId}.db`)),
    metadata: {
      ...(journal.plan.target.metadata ?? {}),
      root: toPathRef(journal.targetRoot),
      targetPath: journal.targetPath,
      targetProjectId: journal.projectId,
      requestedProjectId: journal.plan.extensions?.requestedProjectId,
      projectMapping: {
        ...((journal.plan.target.metadata?.projectMapping as Json | undefined) ?? {}),
        targetProjectId: journal.projectId,
        outcome: journal.projectMappingOutcome,
        degradedToOutsideOfProject: journal.projectMappingOutcome === "outside-of-project",
      },
      workspaceUri: journal.workspaceUri,
      conversationId: journal.conversationId,
      operationId: journal.operationId,
      manifestPath: journal.manifestPath,
      projectionSha256: journal.projectionSha256,
      writeStrategy: journal.writeStrategy,
      contentFormat: journal.contentFormat,
      nativeFormat: "antigravity-sqlite",
      semanticDegradation: journal.semanticDegradation,
      migrationLevel: journal.migrationLevel,
    },
  };
}

async function finalizeJournal(ctx: PluginContext, journal: NativeJournal, signal?: AbortSignal): Promise<WriteResult> {
  const target = targetForJournal(journal);
  const committedAt = new Date().toISOString();
  const manifestValue = {
    schemaVersion: 1,
    id: `manifest-${journal.operationId}`,
    operationId: journal.operationId,
    adapter: { id: PLUGIN_ID, version: manifest.version },
    state: "COMMITTED",
    source: journal.plan.source,
    target,
    planHash: journal.planHash,
    sourceRevisionHash: journal.plan.extensions?.sourceRevisionHash,
    conversationId: journal.conversationId,
    trajectoryId: journal.trajectoryId,
    projectId: journal.projectId,
    requestedProjectId: journal.plan.extensions?.requestedProjectId,
    projectMappingOutcome: journal.projectMappingOutcome,
    projectMapping: target.metadata?.projectMapping,
    targetPath: toPathRef(journal.targetPath),
    workspaceUri: journal.workspaceUri,
    writeStrategy: journal.writeStrategy,
    contentFormat: journal.contentFormat,
    nativeFormat: "antigravity-sqlite",
    semanticDegradation: journal.semanticDegradation,
    migrationLevel: journal.migrationLevel,
    projectionSha256: journal.projectionSha256,
    stepCount: journal.stepCount,
    lastUserInputIndex: journal.lastUserInputIndex,
    degradations: [...journal.mappingDegradations, ...journal.nativeDegradations],
    createdAt: committedAt,
  };
  await writeJsonAtomic(journal.manifestPath, manifestValue, true, signal);
  const verification = await verifyTarget(ctx, target, {
    planHash: journal.planHash,
    sourceRevisionHash: typeof journal.plan.extensions?.sourceRevisionHash === "string" ? journal.plan.extensions.sourceRevisionHash : undefined,
  }, signal);
  if (!verification.ok) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, "Antigravity native SQLite verification failed", {
      details: { checks: verification.checks },
    });
  }
  const result: WriteResult = {
    operationId: journal.operationId,
    state: "COMMITTED",
    target,
    manifestId: manifestValue.id,
    committedAt,
    verification,
  };
  journal.state = "COMMITTED";
  journal.result = result;
  journal.reconciliationError = undefined;
  journal.updatedAt = committedAt;
  await writeJsonAtomic(journalPathFor(journal.targetRoot, journal.operationId), journal, true, signal);
  return result;
}

async function reconcileJournal(ctx: PluginContext, journal: NativeJournal, signal?: AbortSignal): Promise<WriteResult | undefined> {
  if (journal.state !== "COMMIT_UNKNOWN") return undefined;
  const dbPath = path.join(journal.targetRoot, "conversations", `${journal.conversationId}.db`);
  if (!(await pathExists(dbPath))) return undefined;
  try {
    const native = readNativeConversation(dbPath);
    if (native.projectionSha256 !== journal.projectionSha256) return undefined;
    const summary = await readSummary(journal.targetRoot, journal.conversationId);
    if (!summary.row) return undefined;
    return await finalizeJournal(ctx, journal, signal);
  } catch (error) {
    if (signal?.aborted) throwIfAborted(signal);
    journal.reconciliationError = error instanceof Error ? error.message : String(error);
    journal.updatedAt = new Date().toISOString();
    await writeJsonAtomic(journalPathFor(journal.targetRoot, journal.operationId), journal, true, signal).catch(() => undefined);
    return undefined;
  }
}

async function rollbackJournal(journal: NativeJournal, signal?: AbortSignal): Promise<void> {
  if (journal.state === "ROLLED_BACK") return;
  const cleanupErrors: string[] = [];
  try {
    if (journal.conversationId) await removeNativeConversation(journal.targetRoot, journal.conversationId);
  } catch (error) {
    cleanupErrors.push(`conversation: ${String(error)}`);
  }
  for (const filePath of [journal.manifestPath, journal.stagedDbPath]) {
    if (!filePath) continue;
    try {
      throwIfAborted(signal);
      await fs.rm(filePath, { force: true });
    } catch (error) {
      cleanupErrors.push(`${filePath}: ${String(error)}`);
    }
  }
  journal.cleanupErrors = cleanupErrors;
  journal.state = cleanupErrors.length ? "FAILED" : "ROLLED_BACK";
  journal.updatedAt = new Date().toISOString();
  await writeJsonAtomic(journalPathFor(journal.targetRoot, journal.operationId), journal, true, signal);
  if (cleanupErrors.length) {
    throw new AdapterError("ROLLBACK_FAILED", "Antigravity rollback completed with cleanup errors", { cleanupErrors });
  }
}

function entriesFromNativeEvents(events: NativeProjectionEvent[], createdAt: string): IREntry[] {
  return events.map((event, index) => {
    const role: IREntry["role"] = event.type === "system" ? "system" : event.type === "user" || event.type === "tool_result" ? "user" : "assistant";
    let blocks: Block[];
    if (event.type === "user" || event.type === "assistant" || event.type === "system") blocks = [{ type: "text", text: event.text }];
    else if (event.type === "tool_call") blocks = [{ type: "tool_call", id: event.id, name: event.name, arguments: event.input }];
    else blocks = [{ type: "tool_result", toolCallId: event.id, content: event.text ? [{ type: "text", text: event.text }] : [], isError: event.isError }];
    return {
      id: `entry-${index}`,
      seq: index,
      role,
      blocks,
      createdAt,
      visibility: role === "user" ? "user" : "model",
      source: { eventId: `step-${index}`, nativeType: `antigravity:${event.type}` },
    };
  });
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const signal = operationSignal(ctx);
    const base = root(ctx);
    const runtime = await detectAntigravityRuntime(ctx, base, signal);
    return {
      installed: runtime.installed,
      healthy: runtime.healthy,
      harnessId: "antigravity",
      executable: runtime.appExecutable,
      storageRoots: [toPathRef(base, ctx)],
      limitations: runtime.limitations.filter((item) => !item.includes("L3")),
      metadata: {
        nativeWrite: "native-sqlite",
        running: runtime.running,
        healthy: runtime.healthy,
        installed: runtime.installed,
        antigravityRunning: runtime.antigravityProcesses.length > 0,
        languageServerRunning: runtime.languageServerProcesses.length > 0 || Boolean(runtime.hub?.pidAlive),
        appExecutable: runtime.appExecutable,
        languageServerExecutable: runtime.languageServerExecutable,
        executableCandidates: runtime.executableCandidates,
        languageServerExecutableCandidates: runtime.languageServerExecutableCandidates,
        processProbeAvailable: runtime.processProbeAvailable,
        processProbeError: runtime.processProbeError,
        processes: runtime.processes,
        hub: runtime.hub ? { ...runtime.hub, csrfToken: undefined, hasCsrfToken: Boolean(runtime.hub.csrfToken) } : undefined,
        hubs: runtime.hubs.map((hub) => ({ ...hub, csrfToken: undefined, hasCsrfToken: Boolean(hub.csrfToken) })),
        writeStrategy: "native-sqlite",
        contentFormat: "ir",
        nativeFormat: "antigravity-sqlite",
        semanticDegradation: true,
        migrationLevel: "native",
      },
    };
  },

  async listSessions(ctx: PluginContext, query: SessionQuery = {}): Promise<SessionPage> {
    const signal = operationSignal(ctx);
    throwIfAborted(signal);
    const base = root(ctx, query);
    const dbPath = path.join(base, "conversation_summaries.db");
    if (!(await pathExists(dbPath))) return { sessions: [], nextCursor: null, total: 0 };
    const db = openDb(dbPath);
    let rows: any[];
    let schemaInfo: { userVersion: number; columns: string[] };
    try {
      schemaInfo = assertSummarySchema(db);
      rows = db.prepare("SELECT * FROM conversation_summaries ORDER BY last_modified_time DESC").all();
    } finally {
      db.close();
    }
    let items = rows.map((row) => {
      throwIfAborted(signal);
      const id = String(row.conversation_id);
      const cwd = workspacePath(row.workspace_uris);
      return {
        id,
        nativeId: id,
        title: normalizeTitle(String(row.title ?? ""), id),
        projectRef: { stableProjectKey: `antigravity:${cwd ?? row.project_id ?? id}`, name: projectName(cwd) ?? String(row.project_id ?? "未分组") },
        createdAt: isoFromUnknown(row.last_user_input_time ?? row.last_modified_time, new Date(0).toISOString()),
        updatedAt: isoFromUnknown(row.last_modified_time ?? row.last_user_input_time, new Date(0).toISOString()),
        messageCount: Number(row.step_count ?? 0),
        lifecycle: row.status === "archived" ? "archived" as const : "active" as const,
        sourcePresence: "present" as const,
        sessionKind: Number(row.nesting_depth ?? 0) > 0 ? "subagent" as const : "main" as const,
        path: toPathRef(path.join(base, "conversations", `${id}.db`), ctx),
        metadata: {
          root: base,
          projectId: row.project_id,
          workspace: cwd,
          nativeSchemaUserVersion: schemaInfo.userVersion,
          ...(schemaInfo.userVersion && schemaInfo.userVersion !== 3 ? { degradation: `Unknown Antigravity private schema user_version ${schemaInfo.userVersion}; using required-column compatibility mapping` } : {}),
        },
      };
    });
    if (query.search) {
      const search = query.search.toLowerCase();
      items = items.filter((item) => `${item.title} ${item.nativeId} ${item.projectRef.name}`.toLowerCase().includes(search));
    }
    if (query.projectId) items = items.filter((item) => item.projectRef.stableProjectKey === query.projectId || item.metadata.projectId === query.projectId);
    if (query.includeSubagents === false) items = items.filter((item) => item.sessionKind !== "subagent");
    items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const offset = query.cursor ? Number(query.cursor) : 0;
    const limit = query.limit ?? 100;
    return { sessions: items.slice(offset, offset + limit), nextCursor: offset + limit < items.length ? String(offset + limit) : null, total: items.length, snapshotId: contentHash(items.map((item) => item.id)) };
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    const signal = operationSignal(ctx);
    throwIfAborted(signal);
    const base = pathRefToNative((ref.metadata?.root ?? root(ctx)) as string | PathRef, ctx);
    const nativeId = safeId(ref.nativeId ?? ref.metadata?.sessionId, path.basename(ref.path?.absolutePath ?? ""));
    const summaryResult = await readSummary(base, nativeId);
    const summary = summaryResult.row ?? {};
    const schemaInfo = summaryResult.schema;
    const degradations: Degradation[] = [];
    if (schemaInfo && schemaInfo.userVersion !== 0 && schemaInfo.userVersion !== 3) {
      degradations.push(makeDegradation(
        `${path.join(base, "conversation_summaries.db")}:schema-version`,
        `Unknown Antigravity private schema user_version ${schemaInfo.userVersion}; using required-column compatibility mapping`,
        1,
        "text-fallback",
        "warning",
        "native_version_pinning",
        { userVersion: schemaInfo.userVersion, columns: schemaInfo.columns },
      ));
    }
    const dbPath = path.join(base, "conversations", `${nativeId}.db`);
    if (await pathExists(dbPath)) {
      const native = readNativeConversation(dbPath);
      const bytes = await fs.readFile(dbPath);
      throwIfAborted(signal);
      const cwd = native.cwd ?? workspacePath(summary.workspace_uris);
      const createdAt = native.startedAt ?? isoFromUnknown(summary.last_user_input_time ?? summary.last_modified_time, new Date(0).toISOString());
      const entries = entriesFromNativeEvents(native.events, createdAt);
      const ir: IR = IRSchema.parse({
        irVersion: "1.0",
        session: {
          id: nativeId,
          source: {
            sourceInstanceId: "local",
            pluginId: PLUGIN_ID,
            pluginVersion: manifest.version,
            harnessId: "antigravity",
            nativeId,
            locator: { filePath: dbPath, root: base, sessionId: nativeId },
            sourceRoot: toPathRef(base, ctx),
            pathNamespace: toPathRef(base, ctx).namespace,
            sourceRevision: { algorithm: "sha256", value: sha256(bytes), strategy: "sqlite-content-snapshot", size: bytes.length, mtime: 0, eventCount: native.stepCount, computedAt: new Date().toISOString() },
            fingerprint: { algorithm: "sha256", value: sha256(bytes), strategy: "sqlite-content-snapshot" },
          },
          title: normalizeTitle(String(summary.title ?? ""), nativeId),
          createdAt,
          updatedAt: isoFromUnknown(summary.last_modified_time, createdAt),
          sessionKind: Number(summary.nesting_depth ?? 0) > 0 ? "subagent" : "main",
          lifecycle: summary.status === "archived" ? "archived" : "active",
          sourcePresence: "present",
          cwd: cwd ? toPathRef(cwd, ctx) : undefined,
          cwdHistory: cwd ? [toPathRef(cwd, ctx)] : [],
          projectRef: {
            stableProjectKey: `antigravity:${cwd ?? summary.project_id ?? nativeId}`,
            sourceInstanceId: "local",
            name: projectName(cwd) ?? String(summary.project_id ?? "未分组"),
            rootPath: cwd ? toPathRef(cwd, ctx) : undefined,
            observedPaths: cwd ? [toPathRef(cwd, ctx)] : [],
          },
        },
        handoff: { mode: "markdown", content: "" },
        entries,
        assets: [],
        checkpoints: [],
        degradations,
        extensions: { nativeFormat: "antigravity-sqlite", conversationDbPath: dbPath, conversationId: nativeId, stepCount: native.stepCount, projectionSha256: native.projectionSha256, nativeSchemaUserVersion: schemaInfo?.userVersion ?? 0 },
      });
      ir.handoff = { mode: "markdown", content: markdownFor(ir) };
      return { ir, degradations, extensions: { filePath: toPathRef(dbPath, ctx), conversationId: nativeId, nativeFormat: "antigravity-sqlite", nativeSchemaUserVersion: schemaInfo?.userVersion ?? 0, stepCount: native.stepCount, projectionSha256: native.projectionSha256 } };
    }

    const transcript = await transcriptBytes(base, nativeId, signal);
    if (!transcript) throw new AdapterError("SOURCE_NOT_FOUND", `Antigravity conversation database and transcript were not found: ${nativeId}`);
    const parsed = parseJsonLines(transcript.bytes.toString("utf8"), transcript.filePath);
    degradations.push(...parsed.degradations);
    const cwd = workspacePath(summary.workspace_uris);
    const entries: IREntry[] = [];
    let model: string | undefined;
    for (const record of parsed.records) {
      const blocks = blocksForRecord(record);
      if (!blocks.length) continue;
      if (typeof record.model === "string") model = record.model;
      entries.push({
        id: `entry-${record.step_index ?? entries.length}`,
        seq: entries.length,
        role: roleForRecord(record),
        blocks,
        createdAt: isoFromUnknown(record.created_at),
        model: typeof record.model === "string" ? record.model : undefined,
        source: { eventId: String(record.step_index ?? entries.length), nativeType: String(record.type ?? "unknown") },
        visibility: roleForRecord(record) === "system" ? "internal" : "model",
      });
    }
    const ir: IR = IRSchema.parse({
      irVersion: "1.0",
      session: {
        id: nativeId,
        source: {
          sourceInstanceId: "local",
          pluginId: PLUGIN_ID,
          pluginVersion: manifest.version,
          harnessId: "antigravity",
          nativeId,
          locator: { filePath: transcript.filePath, root: base, sessionId: nativeId },
          sourceRoot: toPathRef(base, ctx),
          pathNamespace: toPathRef(base, ctx).namespace,
          sourceRevision: { algorithm: "sha256", value: sha256(transcript.bytes), strategy: "transcript-chunk-set", size: transcript.bytes.length, mtime: 0, eventCount: parsed.records.length, computedAt: new Date().toISOString() },
          fingerprint: { algorithm: "sha256", value: sha256(transcript.bytes), strategy: "transcript-chunk-set" },
        },
        title: normalizeTitle(String(summary.title ?? ""), nativeId),
        createdAt: isoFromUnknown(summary.last_user_input_time ?? summary.last_modified_time ?? parsed.records[0]?.created_at),
        updatedAt: isoFromUnknown(summary.last_modified_time ?? parsed.records.at(-1)?.created_at),
        sessionKind: Number(summary.nesting_depth ?? 0) > 0 ? "subagent" : "main",
        lifecycle: summary.status === "archived" ? "archived" : "active",
        sourcePresence: "present",
        cwd: cwd ? toPathRef(cwd, ctx) : undefined,
        cwdHistory: cwd ? [toPathRef(cwd, ctx)] : [],
        projectRef: {
          stableProjectKey: `antigravity:${cwd ?? summary.project_id ?? nativeId}`,
          sourceInstanceId: "local",
          name: projectName(cwd) ?? String(summary.project_id ?? "未分组"),
          rootPath: cwd ? toPathRef(cwd, ctx) : undefined,
          observedPaths: cwd ? [toPathRef(cwd, ctx)] : [],
        },
        model,
      },
      handoff: { mode: "markdown", content: "" },
      entries,
      assets: [],
      checkpoints: [],
      degradations,
      extensions: { nativeFormat: "antigravity-transcript-jsonl", transcriptPath: transcript.filePath, conversationId: nativeId, nativeSchemaUserVersion: schemaInfo?.userVersion ?? 0 },
    });
    ir.handoff = { mode: "markdown", content: markdownFor(ir) };
    return { ir, degradations, extensions: { filePath: toPathRef(transcript.filePath, ctx), conversationId: nativeId, nativeSchemaUserVersion: schemaInfo?.userVersion ?? 0 } };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    const signal = operationSignal(ctx);
    throwIfAborted(signal);
    const ir = IRSchema.parse(input.ir);
    const analysis = analyzeNativeConversation(ir);
    const layout = await resolveTarget(ctx, input);
    const degradations = [...analysis.degradations, ...layout.mappingDegradations];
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
      projectId: layout.projectId,
      path: toPathRef(layout.targetPath),
      metadata: {
        ...(input.target.metadata ?? {}),
        root: toPathRef(root(ctx)),
        targetPath: layout.targetPath,
        targetPathExplicit: Boolean(input.options?.targetPath?.trim()),
        ...(layout.projectId ? { targetProjectId: layout.projectId } : {}),
        requestedProjectId: layout.requestedProjectId,
        projectMapping: {
          strategy: input.options?.targetMode ?? "reuse-source-project",
          targetProjectId: layout.projectId,
          workspacePath: layout.targetPath,
          outcome: layout.projectMappingOutcome,
          degradedToOutsideOfProject: layout.projectMappingOutcome === "outside-of-project",
          evidence: layout.mappingEvidence,
        },
        writeStrategy: "native-sqlite",
        contentFormat: "ir",
        nativeFormat: "antigravity-sqlite",
        semanticDegradation: analysis.degradations.length > 0,
        migrationLevel: "native",
        model: layout.model,
      },
    };
    const plan: WritePlan = {
      id: `plan-${randomUUID()}`,
      mode: "native",
      source,
      target,
      losses: degradations.map((degradation) => ({
        path: degradation.path,
        field: String(degradation.details?.reason ?? degradation.capability ?? "native-step"),
        status: "degraded",
        reason: degradation.message,
      })),
      degradations,
      requiredCapabilities: ["write", "verify", "atomic_write", "source_fingerprint"],
      assetRequirements: ir.assets.map((asset) => ({ assetId: asset.id, sha256: asset.sha256, size: asset.size })),
      estimatedBytes: Buffer.byteLength(JSON.stringify(analysis.events), "utf8") + 8_192,
      dryRun: input.options?.dryRun ?? false,
      extensions: {
        adapterId: PLUGIN_ID,
        ir,
        targetRoot: root(ctx),
        targetPath: layout.targetPath,
        workspaceUri: layout.workspaceUri,
        targetProjectId: layout.projectId,
        requestedProjectId: layout.requestedProjectId,
        projectMappingOutcome: layout.projectMappingOutcome,
        projectMappingEvidence: layout.mappingEvidence,
        mappingDegradations: layout.mappingDegradations,
        targetPathExplicit: Boolean(input.options?.targetPath?.trim()),
        nativeFormat: "antigravity-sqlite",
        writeStrategy: "native-sqlite",
        contentFormat: "ir",
        semanticDegradation: analysis.degradations.length > 0,
        migrationLevel: "native",
        projectionSha256: analysis.projectionSha256,
        nativeDegradations: analysis.degradations,
        model: layout.model,
        options: input.options ?? {},
        sourceRevisionHash: input.sourceRevisionHash ?? ir.session.source.fingerprint?.value,
        transformerVersion: input.options?.transformerVersion ?? manifest.version,
      },
    };
    plan.extensions = { ...(plan.extensions ?? {}), planHash: contentHash(plan) };
    return plan;
  },

  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    const signal = operationSignal(ctx, options.signal);
    throwIfAborted(signal);
    await assertSourceUnchanged(plan, signal);
    const base = pathRefToNative((plan.extensions?.targetRoot ?? root(ctx)) as string | PathRef, ctx);
    const journalPath = journalPathFor(base, options.operationId);
    if (await pathExists(journalPath)) {
      const existing = await readJsonFile<NativeJournal>(journalPath, signal);
      if (existing.idempotencyKey !== options.idempotencyKey) {
        throw new AdapterError("TARGET_WRITE_CONFLICT", "Operation id already exists with a different idempotency key");
      }
      if (existing.planHash !== options.planHash) {
        throw new AdapterError("SOURCE_CHANGED", "Idempotency key reused with a different plan hash");
      }
      return {
        operationId: existing.operationId,
        journalToken: journalPath,
        state: existing.state === "COMMITTED" ? "READY" : existing.state === "STAGED" ? "STAGED" : "COMMIT_UNKNOWN",
        target: existing.result?.target ?? existing.plan.target,
        createdAt: existing.createdAt,
      };
    }

    const ir = IRSchema.parse(plan.extensions?.ir);
    const targetPath = String(plan.extensions?.targetPath ?? "");
    const workspaceUri = String(plan.extensions?.workspaceUri ?? "");
    const model = String(plan.extensions?.model ?? "flash");
    if (!targetPath || !workspaceUri) throw new AdapterError("INVALID_PLAN", "Antigravity native write plan is missing targetPath or workspaceUri");
    const title = normalizeTitle(String(ir.session.title ?? ir.session.source.nativeId ?? "Imported conversation"), "Imported conversation");
    const stagingRoot = path.join(base, ".harnessbridge", "staging");
    await fs.mkdir(stagingRoot, { recursive: true });
    const build = buildNativeConversation(ir, {
      title,
      targetPath,
      projectId: typeof plan.extensions?.targetProjectId === "string" ? plan.extensions.targetProjectId : undefined,
      timestamp: new Date().toISOString(),
      stagingRoot,
    });
    const expectedProjection = typeof plan.extensions?.projectionSha256 === "string" ? plan.extensions.projectionSha256 : undefined;
    if (expectedProjection && expectedProjection !== build.projectionSha256) {
      throw new AdapterError("SOURCE_CHANGED", "Antigravity IR projection changed after planning");
    }
    const mappingDegradations = Array.isArray(plan.extensions?.mappingDegradations)
      ? plan.extensions.mappingDegradations as Degradation[]
      : [];
    const projectMappingOutcome: AntigravityProjectMappingOutcome =
      plan.extensions?.projectMappingOutcome === "reused" || plan.extensions?.projectMappingOutcome === "created"
        ? plan.extensions.projectMappingOutcome
        : "outside-of-project";
    const stagedDbPath = path.join(base, ".harnessbridge", "staging", `${safeId(options.operationId)}.db`);
    const stored = await atomicWriteFile(stagedDbPath, build.database, false, signal);
    const now = new Date().toISOString();
    const journal: NativeJournal = {
      version: 1,
      operationId: options.operationId,
      idempotencyKey: options.idempotencyKey,
      planHash: options.planHash,
      state: "STAGED",
      createdAt: now,
      updatedAt: now,
      plan,
      projectionSha256: build.projectionSha256,
      nativeDegradations: build.degradations,
      mappingDegradations,
      projectMappingOutcome,
      writeStrategy: "native-sqlite",
      contentFormat: "ir",
      semanticDegradation: build.degradations.length > 0,
      migrationLevel: "native",
      targetRoot: base,
      targetPath,
      workspaceUri,
      targetProjectId: typeof plan.extensions?.targetProjectId === "string" ? plan.extensions.targetProjectId : undefined,
      model,
      stagedDbPath,
      stagedDbSha256: stored.sha256,
      summaryProtoBase64: build.summaryProto.toString("base64"),
      conversationId: build.conversationId,
      trajectoryId: build.trajectoryId,
      projectId: build.projectId,
      stepCount: build.stepCount,
      lastUserInputIndex: build.lastUserInputIndex,
      preview: build.preview,
      manifestPath: nativeManifestPath(base, options.operationId),
    };
    try {
      await writeJsonAtomic(journalPath, journal, false, signal);
    } catch (error) {
      await fs.rm(stagedDbPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { operationId: options.operationId, journalToken: journalPath, state: "STAGED", target: plan.target, createdAt: now };
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    const signal = operationSignal(ctx, options?.signal);
    throwIfAborted(signal);
    const journal = await readJsonFile<NativeJournal>(operation.journalToken, signal);
    if (options?.planHash && options.planHash !== journal.planHash) {
      throw new AdapterError("SOURCE_CHANGED", "planHash does not match staged Antigravity write", {
        expected: journal.planHash,
        actual: options.planHash,
      });
    }
    if (journal.state === "COMMITTED" && journal.result) return journal.result;
    if (journal.state === "FAILED" || journal.state === "ROLLED_BACK") {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Antigravity operation is not writable: ${journal.state}`, {
        details: { state: journal.state },
      });
    }
    const reconciled = await reconcileJournal(ctx, journal, signal);
    if (reconciled) return reconciled;

    let installed = false;
    try {
      const database = await fs.readFile(journal.stagedDbPath);
      throwIfAborted(signal);
      if (sha256(database) !== journal.stagedDbSha256) {
        throw new AdapterError("SOURCE_CHANGED", "Staged Antigravity database hash changed");
      }
      const ir = IRSchema.parse(journal.plan.extensions?.ir);
      const analysis = analyzeNativeConversation(ir);
      const rawTitle = String(ir.session.title ?? "").trim();
      const title = (!rawTitle || rawTitle.startsWith("<") || rawTitle.includes("\n") || rawTitle.length > 200)
        ? analysis.preview.slice(0, 120)
        : rawTitle.slice(0, 4_096);
      const build: NativeConversationBuild = {
        ...analysis,
        database,
        conversationId: journal.conversationId,
        trajectoryId: journal.trajectoryId,
        projectId: journal.projectId,
        workspaceUri: journal.workspaceUri,
        timestamp: new Date().toISOString(),
        title,
        summaryProto: Buffer.from(journal.summaryProtoBase64, "base64"),
      };
      journal.state = "COMMIT_UNKNOWN";
      journal.mutationStartedAt = new Date().toISOString();
      journal.updatedAt = journal.mutationStartedAt;
      await writeJsonAtomic(operation.journalToken, journal, true, signal);
      await installNativeConversation(journal.targetRoot, build, {
        conversationId: journal.conversationId,
        trajectoryId: journal.trajectoryId,
        title: normalizeTitle(String(ir.session.title ?? "Imported conversation"), "Imported conversation"),
        targetPath: journal.targetPath,
        projectId: journal.projectId,
        timestamp: new Date().toISOString(),
      });
      installed = true;
      return await finalizeJournal(ctx, journal, signal);
    } catch (error) {
      if (signal?.aborted) throwIfAborted(signal);
      journal.error = error instanceof Error ? error.message : String(error);
      journal.updatedAt = new Date().toISOString();
      if (installed) {
        journal.state = "COMMIT_UNKNOWN";
      } else {
        journal.state = "FAILED";
        await removeNativeConversation(journal.targetRoot, journal.conversationId).catch(() => undefined);
      }
      await writeJsonAtomic(operation.journalToken, journal, true).catch(() => undefined);
      throw error;
    }
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    return verifyTarget(ctx, ref, expected, operationSignal(ctx));
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    const signal = operationSignal(ctx);
    const journal = await readJsonFile<NativeJournal>(operation.journalToken, signal);
    await rollbackJournal(journal, signal);
    return { ok: true, operationId: operation.operationId };
  },

  async operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    const signal = operationSignal(ctx);
    const journalPath = journalPathFor(root(ctx), operationId);
    const journal = await readJsonFile<NativeJournal>(journalPath, signal).catch((error) => {
      if ((error as { code?: string })?.code === "ENOENT") {
        throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `Antigravity operation was not found: ${operationId}`, {
          details: { operationId, journalPath },
        });
      }
      throw error;
    });
    if (journal.state === "COMMIT_UNKNOWN") await reconcileJournal(ctx, journal, signal);
    const state: OperationStatus["state"] = journal.state === "COMMITTED"
      ? "COMMITTED"
      : journal.state === "FAILED"
        ? "FAILED"
        : journal.state === "ROLLED_BACK"
          ? "ROLLED_BACK"
          : journal.state === "COMMIT_UNKNOWN"
            ? "COMMIT_UNKNOWN"
            : "STAGED";
    const message = journal.state === "COMMIT_UNKNOWN"
      ? journal.reconciliationError
        ? `Antigravity commit is unknown; reconciliation evidence is incomplete: ${journal.reconciliationError}`
        : "Antigravity commit is unknown; waiting for complete native SQLite evidence"
      : journal.error;
    return {
      operationId,
      state,
      progress: state === "COMMITTED" || state === "FAILED" || state === "ROLLED_BACK" ? 1 : state === "COMMIT_UNKNOWN" ? 0.75 : 0.55,
      message,
      updatedAt: journal.updatedAt,
      result: journal.result,
    };
  },

  async resumePlan(ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
    const nativeId = ref.nativeId ?? (ref.metadata?.sessionId as string | undefined);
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
        conversationId: nativeId,
        resumeHint: nativeId ? "在 Antigravity 会话列表中选择该原生会话即可继续。" : "提供 Antigravity nativeId 后可定位原生会话。",
      },
    };
  },
});

export default adapter;
