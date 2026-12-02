import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { defineAdapter } from "@harnessbridge/plugin-sdk";
import type { PluginContext, BeginWriteOptions, CommitWriteOptions } from "@harnessbridge/plugin-sdk";
import { IRSchema } from "@harnessbridge/protocol";
import type {
  AdapterManifest,
  Asset,
  Block,
  ContentBlock,
  Degradation,
  DiscoveryResult,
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
  assertSourceUnchanged,
  assertWithinRoot,
  atomicStage,
  atomicWriteFile,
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
  sourceRefFromPath,
  throwIfAborted,
  toPathRef,
  walkFiles,
  writeJsonAtomic,
  type FileBackup,
  type Json,
} from "./common.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.claude-code",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Claude Code", en: "Claude Code" },
  description: {
    "zh-CN": "读取和写入 Claude Code 原生 JSONL 会话",
    en: "Read and write Claude Code native JSONL sessions",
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
    "images.reference",
    "artifacts",
    "compaction",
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
    harnessVersions: [">=1.0.0"],
    testedHarnessVersions: ["2.1.275"],
  },
  handoff: { markdown: true, prompt: true, referenceFile: true, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: ["~/.claude/projects"],
    format: "jsonl",
    runtime: {
      fs: {
        read: ["~/.claude", "~/AppData/Local/Claude-3p/claude-code-sessions"],
        write: ["~/.claude", "~/AppData/Local/Claude-3p/claude-code-sessions"],
      },
    },
  },
};

const ROOT_SUBDIR = path.join(".claude", "projects");
const PLUGIN_ID = manifest.id;

type ClaudeBlock = Block;

function claudeRoot(ctx: PluginContext, query?: SessionQuery): string {
  const explicit = query?.filters?.root ?? (query as { root?: unknown } | undefined)?.root ?? query?.filters?.storageRoot;
  if (explicit) return queryRoot(query, ctx, ROOT_SUBDIR);
  const env = getEnv(ctx);
  if (env.CLAUDE_CONFIG_DIR?.trim()) return path.join(env.CLAUDE_CONFIG_DIR.trim(), "projects");
  if (env.XDG_CONFIG_HOME?.trim()) return path.join(env.XDG_CONFIG_HOME.trim(), "claude", "projects");
  return defaultRoot(ctx, ROOT_SUBDIR);
}

interface ClaudeSessionIndexEntry {
  sessionId: string;
  fullPath?: string;
  fileMtime?: number;
  firstPrompt?: string;
  summary?: string;
  messageCount?: number;
  created?: string | number;
  modified?: string | number;
  gitBranch?: string;
  projectPath?: string;
  isSidechain?: boolean;
  sessionCwd?: string;
  parentSessionId?: string;
}

async function readClaudeSessionIndex(ctx: PluginContext, root: string, signal?: AbortSignal): Promise<Map<string, ClaudeSessionIndexEntry>> {
  const result = new Map<string, ClaudeSessionIndexEntry>();
  const files = await walkFiles(root, (name) => name === "sessions-index.json", signal);
  for (const filePath of files) {
    try {
      const value = await readJsonFile<Json>(filePath, signal);
      const entries = Array.isArray(value) ? value : Array.isArray(value.entries) ? value.entries : [];
      for (const raw of entries) {
        if (!raw || typeof raw !== "object" || typeof raw.sessionId !== "string") continue;
        const entry = raw as ClaudeSessionIndexEntry;
        if (entry.fullPath && !path.isAbsolute(entry.fullPath)) entry.fullPath = path.resolve(path.dirname(filePath), entry.fullPath);
        result.set(entry.sessionId, entry);
      }
    } catch (error) {
      if (error instanceof AdapterError && error.code === "OPERATION_CANCELLED") throw error;
      ctx.log?.warn("Failed to read Claude session index", { filePath, error: String(error) });
    }
  }
  return result;
}

function applyClaudeIndexSummary(summary: SessionPage["sessions"][number], entry: ClaudeSessionIndexEntry): void {
  const title = normalizeTitle(entry.summary ?? entry.firstPrompt ?? "", "");
  if (title) summary.title = title;
  const created = isoFromUnknown(entry.created);
  const modified = isoFromUnknown(entry.modified);
  if (created) summary.createdAt = created;
  if (modified) summary.updatedAt = modified;
  if (typeof entry.messageCount === "number") summary.messageCount = entry.messageCount;
  if (entry.isSidechain !== undefined) summary.sessionKind = entry.isSidechain ? "subagent" : "main";
  const cwd = entry.sessionCwd ?? entry.projectPath;
  if (cwd) {
    const rootPath = toPathRef(cwd);
    summary.projectRef = { stableProjectKey: `claude:${rootPath.absolutePath}`, name: path.basename(rootPath.absolutePath) };
    summary.metadata = { ...(summary.metadata ?? {}), projectId: `claude:${rootPath.absolutePath}`, cwd: rootPath.absolutePath };
  }
  if (entry.parentSessionId) summary.metadata = { ...(summary.metadata ?? {}), parentSessionId: entry.parentSessionId };
  if (entry.fullPath) summary.path = { ...toPathRef(entry.fullPath), exists: summary.sourcePresence === "present", resolution: summary.sourcePresence === "present" ? "realpath" : "missing" };
}

function summaryFromClaudeIndex(entry: ClaudeSessionIndexEntry, root: string): SessionPage["sessions"][number] {
  const created = isoFromUnknown(entry.created) ?? new Date(0).toISOString();
  const modified = isoFromUnknown(entry.modified) ?? created;
  const cwd = entry.sessionCwd ?? entry.projectPath;
  const rootPath = cwd ? toPathRef(cwd) : toPathRef(root);
  return {
    id: entry.sessionId,
    nativeId: entry.sessionId,
    title: normalizeTitle(entry.summary ?? entry.firstPrompt ?? "", entry.sessionId),
    projectRef: { stableProjectKey: `claude:${rootPath.absolutePath}`, name: path.basename(rootPath.absolutePath) },
    createdAt: created,
    updatedAt: modified,
    messageCount: entry.messageCount,
    lifecycle: "active",
    sourcePresence: "missing",
    sessionKind: entry.isSidechain ? "subagent" : "main",
    path: entry.fullPath ? { ...toPathRef(entry.fullPath), exists: false, resolution: "missing" } : undefined,
    metadata: { root, projectId: `claude:${rootPath.absolutePath}`, ...(entry.parentSessionId ? { parentSessionId: entry.parentSessionId } : {}) },
  };
}

function recordTimestamp(record: Json): string | undefined {
  return typeof record.timestamp === "string" ? isoFromUnknown(record.timestamp) : undefined;
}

function collectToolCallIds(records: Json[]): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    const content = record?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === "tool_use" && block.id != null) ids.add(String(block.id));
    }
  }
  return ids;
}

function mapContentBlocks(
  content: unknown,
  sessionId: string,
  sourcePath: string,
  assets: Asset[],
  degradations: Degradation[],
  seenToolCalls?: Set<string>,
): ContentBlock[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: ContentBlock[] = [];
  content.forEach((raw, index) => {
    if (typeof raw === "string") {
      out.push({ type: "text", text: raw });
      return;
    }
    if (!raw || typeof raw !== "object") {
      out.push({ type: "unknown", originalType: "claude:null-content", data: raw });
      return;
    }
    const block = raw as Json;
    if (block.type === "text" && typeof block.text === "string") {
      out.push({ type: "text", text: block.text });
      return;
    }
    if (block.type === "image") {
      const assetId = `claude-image:${sessionId}:${sha256(JSON.stringify(block)).slice(0, 24)}`;
      const reference = block.source ?? block;
      const mediaType = typeof reference.media_type === "string" ? reference.media_type : typeof block.media_type === "string" ? block.media_type : "application/octet-stream";
      const dataUrl = typeof reference.data === "string" ? /^data:([^;]+);base64,([\s\S]+)$/i.exec(reference.data) : undefined;
      const base64 = dataUrl?.[2] ?? (typeof reference.data === "string" ? reference.data : undefined);
      if (base64) {
        const bytes = Buffer.from(base64, "base64");
        assets.push({
          id: assetId,
          kind: "image",
          name: typeof block.name === "string" ? block.name : `image-${index + 1}`,
          mediaType: dataUrl?.[1] ?? mediaType,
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
          sha256: sha256(JSON.stringify(reference)),
          storage: { mode: "reference", reference: { assetId } },
        });
        degradations.push(makeDegradation(`${sourcePath}:image:${index}`, "Image bytes remain an external reference; AssetGateway transfer is required", 1, "placeholder", "info", "images.reference"));
      }
      out.push({ type: "image", assetId, altText: typeof block.alt === "string" ? block.alt : undefined });
      return;
    }
    out.push({ type: "unknown", originalType: `claude:${String(block.type ?? "unknown")}`, data: block });
    degradations.push(
      makeDegradation(`${sourcePath}:content:${index}`, `Unsupported Claude content block: ${String(block.type ?? "unknown")}`),
    );
  });
  return out;
}

function mapClaudeBlocks(
  content: unknown,
  sessionId: string,
  sourcePath: string,
  assets: Asset[],
  degradations: Degradation[],
  seenToolCalls: Set<string>,
): ClaudeBlock[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: ClaudeBlock[] = [];
  content.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") {
      out.push({ type: "unknown", originalType: "claude:invalid-block", data: raw });
      degradations.push(makeDegradation(`${sourcePath}:block:${index}`, "Invalid Claude content block"));
      return;
    }
    const block = raw as Json;
    if (block.type === "text" && typeof block.text === "string") {
      out.push({ type: "text", text: block.text });
    } else if (block.type === "thinking") {
      out.push({
        type: "reasoning",
        text: typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : undefined,
        signature: typeof block.signature === "string" ? block.signature : undefined,
        visibility: typeof block.thinking === "string" || typeof block.text === "string" ? "plaintext" : "opaque",
      });
    } else if (block.type === "tool_use") {
      const id = String(block.id ?? randomUUID());
      seenToolCalls.add(id);
      out.push({ type: "tool_call", id, name: String(block.name ?? "tool"), arguments: block.input ?? {} });
    } else if (block.type === "tool_result") {
      const toolCallId = String(block.tool_use_id ?? block.toolUseId ?? "");
      if (!toolCallId || !seenToolCalls.has(toolCallId)) {
        out.push({ type: "unknown", originalType: "claude:orphan-tool-result", data: block });
        degradations.push(
          makeDegradation(`${sourcePath}:block:${index}`, "Tool result has no preceding tool call", 1, "skip", "warning", "tool.results"),
        );
      } else {
        out.push({
          type: "tool_result",
          toolCallId,
          content: mapContentBlocks(block.content, sessionId, sourcePath, assets, degradations),
          isError: Boolean(block.is_error ?? block.isError),
        });
      }
    } else if (block.type === "image") {
      const mapped = mapContentBlocks([block], sessionId, sourcePath, assets, degradations);
      out.push(...(mapped as ClaudeBlock[]));
    } else {
      out.push({ type: "unknown", originalType: `claude:${String(block.type ?? "unknown")}`, data: block });
      degradations.push(
        makeDegradation(`${sourcePath}:block:${index}`, `Unsupported Claude block: ${String(block.type ?? "unknown")}`),
      );
    }
  });
  return out;
}

function parseClaudeFile(filePath: string, root: string, bytes: Buffer): { ir: IR; summary: SessionPage["sessions"][number] } {
  const text = bytes.toString("utf8");
  const { records, degradations } = parseJsonLines(text, filePath);
  const schemaVersions = [...new Set(records.flatMap((record) => [record.schemaVersion, record.schema_version]).filter((value) => value !== undefined).map(String))];
  for (const schemaVersion of schemaVersions) {
    if (schemaVersion !== "1") {
      degradations.push(makeDegradation(
        `${filePath}:schema-version`,
        `Unknown Claude private schema version ${schemaVersion}; using compatible JSONL event mapping`,
        1,
        "text-fallback",
        "warning",
        "native_version_pinning",
        { schemaVersion, supportedSchemaVersion: 1 },
      ));
    }
  }
  const nativeSchemaVersion = schemaVersions[0];
  const sessionIds = records.map((record) => record.sessionId).filter((value): value is string => typeof value === "string" && value.length > 0);
  const nativeId = safeId(sessionIds.at(-1) ?? path.basename(filePath, ".jsonl"));
  const parentSessionId = records.map((record) => record.parentSessionId).find((value): value is string => typeof value === "string" && value.length > 0);
  const customTitle = records.filter((record) => record.type === "custom-title").at(-1);
  const summaryTitle = records.filter((record) => record.type === "summary").at(-1);
  const aiTitle = records.find((record) => record.type === "ai-title");
  const preferredTitle = normalizeTitle(
    customTitle?.customTitle ?? customTitle?.title ?? summaryTitle?.summary ?? summaryTitle?.title ?? aiTitle?.aiTitle ?? aiTitle?.title ?? "",
    "",
  );
  const cwdValue = records.find((record) => typeof record.cwd === "string")?.cwd;
  const cwd = typeof cwdValue === "string" ? toPathRef(cwdValue) : undefined;
  const assets: Asset[] = [];
  const entries: IREntry[] = [];
  const knownToolCalls = collectToolCallIds(records);
  const seenToolCalls = new Set<string>();
  let title = preferredTitle || nativeId;
  let model: string | undefined;
  let nativeVersion: string | undefined;
  let createdAt: string | undefined;
  let updatedAt: string | undefined;
  let sessionKind: "main" | "subagent" = "main";

  for (const record of records) {
    const timestamp = recordTimestamp(record);
    if (timestamp) {
      createdAt ??= timestamp;
      updatedAt = timestamp;
    }
    if (typeof record.version === "string") nativeVersion = record.version;
    if (record.isSidechain === true) sessionKind = "subagent";
    const type = String(record.type ?? "");
    if (type === "queue-operation") continue;
    if (type === "attachment") {
      entries.push({
        id: `entry-${randomUUID()}`,
        seq: entries.length,
        role: "system",
        blocks: [{ type: "unknown", originalType: `claude:attachment:${String(record.attachment?.type ?? "unknown")}`, data: record.attachment ?? record }],
        createdAt: timestamp,
        source: { eventId: record.uuid, nativeType: type },
        visibility: "internal",
      });
      degradations.push(makeDegradation(`${filePath}:${record.uuid ?? entries.length}`, "Claude attachment preserved as unknown block", 1, "placeholder", "info"));
      continue;
    }
    if (!["user", "assistant", "system"].includes(type)) {
      degradations.push(makeDegradation(`${filePath}:${record.uuid ?? entries.length}`, `Skipped Claude record type: ${type}`, 1, "skip", "info"));
      continue;
    }
    const message = (record.message ?? {}) as Json;
    const content = message.content ?? record.content;
    const blocks = mapClaudeBlocks(content, nativeId, filePath, assets, degradations, seenToolCalls);
    if (!blocks.length) continue;
    if (typeof message.model === "string") model = message.model;
    if (type === "user" && title === nativeId) {
      const candidate = normalizeTitle(extractText(content), "");
      if (candidate) title = candidate;
    }
    entries.push({
      id: `entry-${randomUUID()}`,
      seq: entries.length,
      role: type as "user" | "assistant" | "system",
      blocks,
      createdAt: timestamp,
      model: typeof message.model === "string" ? message.model : undefined,
      source: {
        eventId: typeof record.uuid === "string" ? record.uuid : undefined,
        sequence: typeof record.ordinal === "number" ? record.ordinal : entries.length,
        nativeType: type,
      },
      visibility: type === "system" ? "internal" : "model",
    });
  }

  const created = createdAt ?? new Date(0).toISOString();
  const fingerprint = sha256(bytes);
  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: nativeId,
      source: {
        sourceInstanceId: "local",
        pluginId: PLUGIN_ID,
        pluginVersion: manifest.version,
        harnessId: "claude-code",
        nativeId,
        nativeVersion,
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
      ...(parentSessionId ? { lineage: { parentSessionId, relation: "fork" as const } } : {}),
      lifecycle: "active",
      sourcePresence: "present",
      cwd,
      cwdHistory: cwd ? [cwd] : [],
      projectRef: {
        stableProjectKey: `claude:${cwd?.absolutePath ?? root}`,
        sourceInstanceId: "local",
        name: cwd ? path.basename(cwd.absolutePath) : path.basename(root),
        rootPath: cwd,
        observedPaths: cwd ? [cwd] : [],
      },
      model,
      metadata: { knownToolCalls: [...knownToolCalls], recordCount: records.length },
    },
    entries,
    assets,
    degradations,
    extensions: { nativeFormat: "claude-code-jsonl", ...(nativeSchemaVersion ? { nativeSchemaVersion } : {}) },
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
      path: { ...toPathRef(filePath), exists: true, resolution: "realpath" },
      metadata: { root, projectId: ir.session.projectRef?.projectId ?? ir.session.projectRef?.stableProjectKey },
    },
  };
}

async function resolveClaudeFile(ctx: PluginContext, ref: SessionRef, root = claudeRoot(ctx), signal?: AbortSignal): Promise<{ filePath: string; root: string }> {
  if (ref.path) {
    const filePath = await assertWithinRoot(root, ref.path, ctx);
    if (!(await pathExists(filePath))) throw new AdapterError("SOURCE_NOT_FOUND", `Claude session not found: ${filePath}`);
    return { filePath, root };
  }
  const nativeId = ref.nativeId ?? ref.metadata?.sessionId;
  if (!nativeId) throw new AdapterError("SOURCE_NOT_FOUND", "Claude session reference has no nativeId or path");
  const files = await walkFiles(root, (name) => name.endsWith(".jsonl"), signal);
  for (const filePath of files) {
    if (path.basename(filePath, ".jsonl") === String(nativeId)) return { filePath, root };
    try {
      const { bytes } = await readSourceFile(filePath, signal);
      const first = bytes.toString("utf8").split(/\r?\n/).find((line) => line.includes('"sessionId"'));
      if (first && JSON.parse(first).sessionId === nativeId) return { filePath, root };
    } catch (error) {
      if (signal?.aborted) throwIfAborted(signal);
      // Continue scanning; readSession performs the authoritative parse.
    }
  }
  throw new AdapterError("SOURCE_NOT_FOUND", `Claude session not found: ${String(nativeId)}`);
}

function encodeClaudeProject(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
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
    if (!existing) throw new AdapterError("TARGET_NOT_FOUND", `Claude project not found: ${targetProjectId}`);
    const read = await adapter.readSession(ctx, {
      pluginId: PLUGIN_ID,
      nativeId: existing.nativeId,
      path: existing.path,
      metadata: { ...(existing.metadata ?? {}), root },
    });
    const cwd = read.ir.session.cwd?.absolutePath ?? read.ir.session.projectRef?.rootPath?.absolutePath;
    if (!cwd) throw new AdapterError("TARGET_NOT_FOUND", `Claude project has no workspace path: ${targetProjectId}`);
    if (explicitPath && path.resolve(pathRefToNative(explicitPath, ctx)) !== path.resolve(cwd)) {
      throw new AdapterError("TARGET_WRITE_CONFLICT", "Claude targetProjectId resolves to a different workspace path", {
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
  const root = pathRefToNative(policy.root ?? target.metadata?.root ?? defaultRoot(ctx, ROOT_SUBDIR), ctx);
  const nativeId = safeId(target.nativeId ?? ir.session.source.nativeId);
  const targetPath = path.join(root, encodeClaudeProject(cwd), `${nativeId}.jsonl`);
  return { root, cwd, nativeId, targetPath, manifestPath: manifestPathFor(targetPath) };
}

async function resolveClaudeDesktopMetadataPath(ctx: PluginContext, nativeId: string, cwd: string, ir: IR, signal?: AbortSignal): Promise<string | undefined> {
  const testHome = (ctx as PluginContext & { homeDir?: string }).homeDir;
  const localAppData = testHome ? path.join(testHome, "AppData", "Local") : process.env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local");
  const base = path.join(localAppData, "Claude-3p", "claude-code-sessions");
  if (!(await pathExists(base))) return undefined;
  throwIfAborted(signal);
  const accounts = (await fs.readdir(base, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  let directory: string | undefined;
  for (const account of accounts) {
    const candidate = path.join(base, account.name, "00000000-0000-4000-8000-000000000001");
    if (await pathExists(candidate)) { directory = candidate; break; }
  }
  directory ??= path.join(base, accounts[0]?.name ?? "default", "00000000-0000-4000-8000-000000000001");
  await fs.mkdir(directory, { recursive: true });
  return path.join(directory, `local_${randomUUID()}.json`);
}

function buildClaudeDesktopMetadata(nativeId: string, cwd: string, ir: IR, metadataPath: string): Json {
  const now = Date.now();
  const created = Date.parse(ir.session.createdAt ?? ir.session.updatedAt ?? "");
  const updated = Date.parse(ir.session.updatedAt ?? ir.session.createdAt ?? "");
  return {
    sessionId: `local_${path.basename(metadataPath, ".json").slice("local_".length)}`,
    cliSessionId: nativeId,
    cwd,
    originCwd: cwd,
    lastFocusedAt: Number.isFinite(updated) ? updated : now,
    createdAt: Number.isFinite(created) ? created : now,
    lastActivityAt: Number.isFinite(updated) ? updated : now,
    model: ir.session.model ?? "claude-sonnet-4-6",
    effort: "medium",
    isArchived: false,
    title: normalizeTitle(ir.session.title ?? nativeId, nativeId),
    titleSource: "user",
    permissionMode: "acceptEdits",
    enabledMcpTools: {},
    remoteMcpServersConfig: [],
    alwaysAllowedReasons: [],
    sessionPermissionUpdates: [],
    classifierSummaryEnabled: false,
    reportFindingsCard: true,
    spawnSeed: {},
    remoteControlAutoEligible: false,
    lastSpawnRootDetected: false,
    cliBinaryPin: { version: ir.session.source.nativeVersion ?? "2.1.260", wrapper: "0.3.260", currentAsOfMs: now },
  };
}

function nativeContentFromBlocks(
  blocks: Block[],
  degradations: Degradation[],
): Json[] {
  const content: Json[] = [];
  for (const block of blocks) {
    if (block.type === "text") content.push({ type: "text", text: block.text });
    else if (block.type === "reasoning") content.push({ type: "thinking", thinking: block.text ?? "", signature: block.signature });
    else if (block.type === "tool_call") content.push({ type: "tool_use", id: block.id, name: block.name, input: block.arguments });
    else if (block.type === "tool_result") {
      content.push({
        type: "tool_result",
        tool_use_id: block.toolCallId,
        content: block.content.map((item) => (item.type === "text" ? { type: "text", text: item.text } : { type: "text", text: `[${item.type}]` })),
        is_error: block.isError,
      });
    } else if (block.type === "image" || block.type === "artifact") {
      content.push({ type: "text", text: `[${block.type}:${block.assetId}]` });
      degradations.push(makeDegradation(`write:${block.assetId}`, `${block.type} written as reference placeholder`, 1, "text-fallback", "warning"));
    } else {
      content.push({ type: "text", text: `[unknown:${block.originalType}]` });
      degradations.push(makeDegradation(`write:${block.originalType}`, "Unknown block written as text placeholder", 1, "text-fallback", "warning"));
    }
  }
  return content;
}

function serializeClaude(ir: IR, layout: ReturnType<typeof targetLayout>): { text: string; degradations: Degradation[]; targetEntryCount: number } {
  const lines: string[] = [];
  const degradations: Degradation[] = [];
  let parentUuid: string | null = null;
  const writeRecord = (record: Json) => {
    lines.push(JSON.stringify(record));
    parentUuid = String(record.uuid);
  };
  for (const entry of ir.entries) {
    const timestamp = entry.createdAt ?? ir.session.updatedAt ?? ir.session.createdAt;
    const uuid = randomUUID();
    const common = {
      parentUuid,
      isSidechain: ir.session.sessionKind === "subagent",
      uuid,
      timestamp,
      cwd: layout.cwd,
      sessionId: layout.nativeId,
      version: ir.session.source.nativeVersion ?? manifest.version,
      gitBranch: typeof ir.session.metadata?.gitBranch === "string" ? ir.session.metadata.gitBranch : null,
    };
    if (entry.role === "user") {
      writeRecord({
        ...common,
        promptId: `prompt_${uuid.replace(/-/g, "").slice(0, 16)}`,
        type: "user",
        message: { role: "user", content: nativeContentFromBlocks(entry.blocks, degradations) },
        userType: "external",
      });
      continue;
    }
    if (entry.role === "system") {
      writeRecord({ ...common, type: "system", message: { role: "system", content: nativeContentFromBlocks(entry.blocks, degradations) } });
      continue;
    }
    const assistantBlocks = entry.blocks.filter((block) => block.type !== "tool_result");
    const resultBlocks = entry.blocks.filter((block) => block.type === "tool_result");
    writeRecord({
      ...common,
      type: "assistant",
      message: {
        id: `msg_${uuid.replace(/-/g, "").slice(0, 24)}`,
        type: "message",
        role: "assistant",
        model: entry.model ?? ir.session.model ?? "migrated",
        content: nativeContentFromBlocks(assistantBlocks, degradations),
      },
    });
    if (resultBlocks.length) {
      const resultUuid = randomUUID();
      writeRecord({
        ...common,
        uuid: resultUuid,
        type: "user",
        message: { role: "user", content: nativeContentFromBlocks(resultBlocks, degradations) },
        userType: "external",
      });
    }
  }
  return { text: lines.length ? lines.join("\n") + "\n" : "", degradations, targetEntryCount: lines.length };
}

function buildManifest(plan: WritePlan, operationId: string, targetPath: string, hash: string, size: number, state: string, extra: Degradation[] = [], planHashOverride?: string, targetEntryCount?: number, desktopMetadataPath?: string) {
  const ir = plan.extensions?.ir as IR;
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
    targetPath: toPathRef(targetPath),
    content: { algorithm: "sha256", value: hash, size },
    entryCount: ir?.entries?.length ?? 0,
    targetEntryCount: targetEntryCount ?? ir?.entries?.length ?? 0,
    desktopMetadataPath,
    degradations: [...(ir?.degradations ?? []), ...((plan.extensions?.writeDegradations as Degradation[] | undefined) ?? []), ...extra],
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
  const root = pathRefToNative((ref.metadata?.root ?? defaultRoot(ctx, ROOT_SUBDIR)) as string | PathRef, ctx);
  const { filePath } = await resolveClaudeFile(ctx, ref, root, signal);
  const { bytes } = await readSourceFile(filePath, signal);
  const actualHash = sha256(bytes);
  const manifestFile = manifestPathFor(filePath);
  let stored: Json | undefined;
  if (await pathExists(manifestFile)) stored = await readJsonFile(manifestFile, signal);
  const parsed = parseClaudeFile(filePath, root, bytes);
  const expectedCwd = typeof ref.metadata?.cwd === "string" ? ref.metadata.cwd : ref.metadata?.cwd && typeof ref.metadata.cwd === "object" ? String((ref.metadata.cwd as PathRef).absolutePath ?? "") : undefined;
  const actualCwd = parsed.ir.session.cwd?.absolutePath;
  const expectedProjectId = ref.projectId ?? (typeof ref.metadata?.targetProjectId === "string" ? ref.metadata.targetProjectId : undefined);
  const storedProjectId = stored?.target?.projectId;
  const desktopMetadata = stored?.desktopMetadataPath
    ? await readJsonFile<Json>(String(stored.desktopMetadataPath), signal).catch(() => undefined)
    : undefined;
  const checks = [
    { name: "readable-jsonl", ok: parsed.ir.entries.length >= 0, actual: parsed.ir.entries.length },
    {
      name: "content-sha256",
      ok: !stored?.content || stored.content.value === actualHash,
      expected: stored?.content?.value,
      actual: actualHash,
    },
    {
      name: "entry-count",
      ok: !stored || (stored.targetEntryCount ?? stored.entryCount) === parsed.ir.entries.length,
      expected: stored?.targetEntryCount ?? stored?.entryCount,
      actual: parsed.ir.entries.length,
    },
    {
      name: "plan-hash",
      ok: !expected?.planHash || stored?.planHash === expected.planHash,
      expected: expected?.planHash ?? stored?.planHash,
      actual: stored?.planHash,
    },
    {
      name: "source-revision",
      ok: !expected?.sourceRevisionHash || stored?.sourceRevisionHash === expected.sourceRevisionHash,
      expected: expected?.sourceRevisionHash ?? stored?.sourceRevisionHash,
      actual: stored?.sourceRevisionHash,
    },
    {
      name: "workspace.bound",
      ok: !expectedCwd || Boolean(actualCwd && path.resolve(actualCwd) === path.resolve(expectedCwd)),
      expected: expectedCwd,
      actual: actualCwd,
    },
    {
      name: "project-id",
      ok: !expectedProjectId || Boolean(storedProjectId && storedProjectId === expectedProjectId),
      expected: expectedProjectId,
      actual: storedProjectId,
    },
    {
      name: "desktop-metadata",
      ok: !stored?.desktopMetadataPath || desktopMetadata?.cliSessionId === ref.nativeId,
      expected: stored?.desktopMetadataPath ? ref.nativeId : undefined,
      actual: desktopMetadata?.cliSessionId,
    },
  ];
  return {
    ok: checks.every((check) => check.ok),
    checks,
    degradations: parsed.ir.degradations,
    verifiedAt: new Date().toISOString(),
    target: ref,
    extensions: { actualHash, manifestPath: toPathRef(manifestFile) },
  };
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const root = claudeRoot(ctx);
    const installed = await pathExists(root);
    return {
      installed,
      healthy: installed,
      harnessId: "claude-code",
      executable: "claude",
      storageRoots: [toPathRef(root)],
      limitations: installed ? [] : ["Claude Code storage root was not found"],
    };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    const root = claudeRoot(ctx, query);
    const sessionIndex = await readClaudeSessionIndex(ctx, root, operationSignal(ctx));
    const files = await walkFiles(root, (name) => name.endsWith(".jsonl"), operationSignal(ctx));
    const summaries: SessionPage["sessions"] = [];
    const seen = new Set<string>();
    for (const filePath of files) {
      try {
        const { bytes } = await readSourceFile(filePath, operationSignal(ctx));
        const { summary } = parseClaudeFile(filePath, root, bytes);
        const indexed = sessionIndex.get(summary.nativeId);
        if (indexed) applyClaudeIndexSummary(summary, indexed);
        seen.add(summary.nativeId);
        if (query?.search && !`${summary.title ?? ""} ${summary.nativeId}`.toLowerCase().includes(query.search.toLowerCase())) continue;
        if (query?.since && Date.parse(summary.updatedAt ?? summary.createdAt) < Date.parse(query.since)) continue;
        if (query?.until && Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(query.until)) continue;
        if (query?.includeSubagents === false && summary.sessionKind === "subagent") continue;
        if (query?.projectId && summary.projectRef?.stableProjectKey !== query.projectId && summary.metadata?.projectId !== query.projectId) continue;
        summaries.push(summary);
      } catch (error) {
        if (error instanceof AdapterError && error.code === "OPERATION_CANCELLED") throw error;
        ctx.log?.warn("Failed to scan Claude Code session", { filePath, error: String(error) });
      }
    }
    for (const [nativeId, entry] of sessionIndex) {
      if (seen.has(nativeId)) continue;
      const summary = summaryFromClaudeIndex(entry, root);
      if (query?.search && !`${summary.title ?? ""} ${summary.nativeId}`.toLowerCase().includes(query.search.toLowerCase())) continue;
      if (query?.since && Date.parse(summary.updatedAt ?? summary.createdAt) < Date.parse(query.since)) continue;
      if (query?.until && Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(query.until)) continue;
      if (query?.includeSubagents === false && summary.sessionKind === "subagent") continue;
      if (query?.projectId && summary.projectRef?.stableProjectKey !== query.projectId && summary.metadata?.projectId !== query.projectId) continue;
      summaries.push(summary);
    }
    summaries.sort((a, b) => Date.parse(b.updatedAt ?? b.createdAt) - Date.parse(a.updatedAt ?? a.createdAt));
    const offset = query?.cursor ? Number(Buffer.from(query.cursor, "base64url").toString("utf8")) || 0 : 0;
    const limit = query?.limit ?? 100;
    const page = summaries.slice(offset, offset + limit);
    return {
      sessions: page,
      nextCursor: offset + limit < summaries.length ? Buffer.from(String(offset + limit)).toString("base64url") : null,
      snapshotId: contentHash(summaries.map((summary) => summary.id)),
      total: summaries.length,
    };
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    const root = pathRefToNative((ref.metadata?.root ?? claudeRoot(ctx)) as string | PathRef, ctx);
    const { filePath } = await resolveClaudeFile(ctx, ref, root, operationSignal(ctx));
    const { bytes, stat } = await readSourceFile(filePath, operationSignal(ctx));
    const { ir } = parseClaudeFile(filePath, root, bytes);
    const indexed = (await readClaudeSessionIndex(ctx, root, operationSignal(ctx))).get(ir.session.source.nativeId);
    if (indexed) {
      const title = normalizeTitle(indexed.summary ?? indexed.firstPrompt ?? "", "");
      if (title) ir.session.title = title;
      const cwd = indexed.sessionCwd ?? indexed.projectPath;
      if (cwd) {
        ir.session.cwd = toPathRef(cwd);
        ir.session.cwdHistory = [ir.session.cwd];
        if (ir.session.projectRef) {
          ir.session.projectRef.rootPath = ir.session.cwd;
          ir.session.projectRef.observedPaths = [ir.session.cwd];
          ir.session.projectRef.stableProjectKey = `claude:${ir.session.cwd.absolutePath}`;
        }
      }
      if (indexed.parentSessionId) ir.session.lineage = { parentSessionId: indexed.parentSessionId, relation: "fork" };
      if (indexed.isSidechain !== undefined) ir.session.sessionKind = indexed.isSidechain ? "subagent" : "main";
    }
    if (ir.session.source.sourceRevision) ir.session.source.sourceRevision.mtime = Number(stat.mtimeMs);
    return { ir, degradations: ir.degradations, extensions: { filePath: toPathRef(filePath) } };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(operationSignal(ctx));
    IRSchema.parse(input.ir);
    const ir = input.ir;
    const options = input.options ?? {};
    const policy = (input.target.metadata?.policy ?? {}) as Json;
    const root = pathRefToNative(policy.root ?? input.target.metadata?.root ?? defaultRoot(ctx, ROOT_SUBDIR), ctx);
    const cwd = await resolveTargetCwd(ctx, ir, input.target, options, root);
    const layout = targetLayout(ctx, ir, input.target, cwd);
    const degradations = [...ir.degradations];
    const losses = degradations.map((degradation) => ({
      path: degradation.path,
      field: degradation.capability ?? "native",
      status: degradation.severity === "error" ? ("degraded" as const) : ("transformed" as const),
      reason: degradation.message,
      sourceCapability: degradation.capability as any,
    }));
    const source: SessionRef = {
      pluginId: ir.session.source.pluginId,
      instanceId: ir.session.source.sourceInstanceId,
      nativeId: ir.session.source.nativeId,
      path: typeof ir.session.source.locator.filePath === "string" ? toPathRef(ir.session.source.locator.filePath) : ir.session.source.sourceRoot,
      metadata: { locator: ir.session.source.locator },
    };
    const targetProjectId = options.targetProjectId ?? input.target.projectId;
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
      losses,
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
        cwd: layout.cwd,
        nativeId: layout.nativeId,
        targetProjectId,
        targetPathExplicit: Boolean(options.targetPath?.trim()),
        options,
        sourceRevisionHash: input.sourceRevisionHash ?? ir.session.source.fingerprint?.value,
        transformerVersion: options.transformerVersion ?? manifest.version,
      },
    };
    const planHash = contentHash(plan);
    plan.extensions = { ...(plan.extensions ?? {}), planHash };
    return plan;
  },

  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    const signal = operationSignal(ctx, options.signal);
    throwIfAborted(signal);
    await assertSourceUnchanged(plan, signal);
    const ext = plan.extensions ?? {};
    const targetPath = String(ext.targetPath ?? "");
    if (!targetPath) throw new AdapterError("INVALID_PLAN", "Claude write plan is missing targetPath");
    const manifestPath = String(ext.manifestPath ?? manifestPathFor(targetPath));
    const targetRoot = String(ext.targetRoot ?? defaultRoot(ctx, ROOT_SUBDIR));
    const journalPath = journalPathFor(targetRoot, options.operationId);
    if (await pathExists(journalPath)) {
      const existing = await readJsonFile<Json>(journalPath, signal);
      if (existing.idempotencyKey === options.idempotencyKey) {
        if (existing.planHash !== options.planHash) throw new AdapterError("SOURCE_CHANGED", "Idempotency key reused with a different plan hash");
        return {
          operationId: options.operationId,
          journalToken: journalPath,
          state: existing.state,
          target: plan.target,
          createdAt: existing.createdAt,
        };
      }
      throw new AdapterError("TARGET_WRITE_CONFLICT", "Operation id already exists with a different idempotency key");
    }
    if ((await pathExists(targetPath)) && (plan.extensions?.options as Json)?.conflictPolicy !== "overwrite") {
      throw new AdapterError("TARGET_WRITE_CONFLICT", `Target already exists: ${targetPath}`, { targetPath });
    }
    throwIfAborted(signal);
    const ir = ext.ir as IR;
    const layout = { cwd: String(ext.cwd), nativeId: String(ext.nativeId) } as ReturnType<typeof targetLayout>;
    const serialized = serializeClaude(ir, layout);
    const desktopMetadataPath = await resolveClaudeDesktopMetadataPath(ctx, layout.nativeId, layout.cwd, ir, signal);
    const desktopMetadata = desktopMetadataPath ? buildClaudeDesktopMetadata(layout.nativeId, layout.cwd, ir, desktopMetadataPath) : undefined;
    const desktopMetadataExisted = desktopMetadataPath ? await pathExists(desktopMetadataPath) : false;
    const staged = await atomicStage(targetPath, serialized.text, signal);
    let stagedManifest: Awaited<ReturnType<typeof atomicStage>> | undefined;
    try {
      const manifestValue = buildManifest(plan, options.operationId, targetPath, staged.sha256, staged.size, "STAGED", serialized.degradations, options.planHash, serialized.targetEntryCount, desktopMetadataPath);
      stagedManifest = await atomicStage(manifestPath, JSON.stringify(manifestValue, null, 2) + "\n", signal);
      const createdAt = new Date().toISOString();
      const journal = {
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
        targetEntryCount: serialized.targetEntryCount,
        desktopMetadataPath,
        desktopMetadata,
        desktopMetadataExisted,
        writeDegradations: serialized.degradations,
      };
      await writeJsonAtomic(journalPath, journal, false, signal);
      return { operationId: options.operationId, journalToken: journalPath, state: "STAGED", target: plan.target, createdAt };
    } catch (error) {
      await fs.rm(staged.tempPath, { force: true }).catch(() => undefined);
      if (stagedManifest) await fs.rm(stagedManifest.tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    const signal = operationSignal(ctx, options?.signal);
    throwIfAborted(signal);
    const journalPath = operation.journalToken;
    const journal = await readJsonFile<Json>(journalPath, signal);
    if (options?.planHash && options.planHash !== journal.planHash) {
      throw new AdapterError("SOURCE_CHANGED", "planHash does not match staged write", { expected: journal.planHash, actual: options.planHash });
    }
    if (journal.state === "COMMITTED") return journal.result as WriteResult;
    if (journal.state !== "STAGED") throw new AdapterError("TARGET_WRITE_CONFLICT", `Operation is not staged: ${journal.state}`);
    const targetPath = String(journal.targetPath);
    const manifestPath = String(journal.manifestPath);
    const overwrite = (journal.plan.extensions?.options as Json)?.conflictPolicy === "overwrite";
    const targetExisted = await pathExists(targetPath);
    const manifestExisted = await pathExists(manifestPath);
    if (targetExisted && !overwrite) throw new AdapterError("TARGET_WRITE_CONFLICT", `Target already exists: ${targetPath}`);
    const committedAt = new Date().toISOString();
    const manifestValue = buildManifest(journal.plan, operation.operationId, targetPath, journal.stagedSha256, journal.stagedSize, "COMMITTED", journal.writeDegradations ?? [], journal.planHash, journal.targetEntryCount, journal.desktopMetadataPath);
    manifestValue.createdAt = committedAt;
    const finalManifest = await atomicStage(manifestPath, JSON.stringify(manifestValue, null, 2) + "\n", signal);
    const targetBackup = await backupFile(targetPath, path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${operation.operationId}.bak`), signal);
    const manifestBackup = await backupFile(manifestPath, path.join(path.dirname(manifestPath), `.${path.basename(manifestPath)}.${operation.operationId}.bak`), signal);
    journal.state = "COMMIT_UNKNOWN";
    journal.targetExisted = targetExisted;
    journal.manifestExisted = manifestExisted;
    journal.targetBackup = targetBackup;
    journal.manifestBackup = manifestBackup;
    journal.finalManifestPath = finalManifest.tempPath;
    journal.updatedAt = new Date().toISOString();
    await writeJsonAtomic(journalPath, journal, true, signal);
    try {
      throwIfAborted(signal);
      if (targetExisted) await fs.rm(targetPath, { force: true });
      await fs.rename(journal.stagedPath, targetPath);
      throwIfAborted(signal);
      if (manifestExisted) await fs.rm(manifestPath, { force: true });
      await fs.rename(finalManifest.tempPath, manifestPath);
      await fs.rm(journal.stagedManifestPath, { force: true }).catch(() => undefined);
      if (journal.desktopMetadataPath && journal.desktopMetadata) {
        journal.desktopMetadataBackup = await backupFile(String(journal.desktopMetadataPath), path.join(path.dirname(String(journal.desktopMetadataPath)), `.${path.basename(String(journal.desktopMetadataPath))}.${operation.operationId}.bak`), signal);
        journal.desktopMetadataExisted = await pathExists(String(journal.desktopMetadataPath));
        await writeJsonAtomic(journalPath, journal, true, signal);
        await atomicWriteFile(String(journal.desktopMetadataPath), JSON.stringify(journal.desktopMetadata, null, 2) + "\n", false, signal);
        journal.desktopMetadataWritten = true;
        await writeJsonAtomic(journalPath, journal, true, signal);
      }
      const verification = await verifyTarget(ctx, journal.plan.target, { planHash: journal.planHash, sourceRevisionHash: journal.plan.extensions?.sourceRevisionHash }, signal);
      if (!verification.ok) throw new AdapterError("VERIFICATION_FAILED", "Claude target verification failed", { checks: verification.checks });
      const result: WriteResult = {
        operationId: operation.operationId,
        state: "COMMITTED",
        target: journal.plan.target,
        manifestId: `manifest-${operation.operationId}`,
        committedAt,
        verification,
      };
      journal.state = "COMMITTED";
      journal.result = result;
      journal.backupDeleted = false;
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
    const cleanupErrors: string[] = [];
    for (const backup of [journal.targetBackup, journal.manifestBackup]) {
      if (!backup) continue;
      try { await fs.rm(backup.path, { force: true }); } catch (error) { cleanupErrors.push(String(error)); }
    }
    journal.backupDeleted = cleanupErrors.length === 0;
    journal.cleanupErrors = cleanupErrors;
    journal.updatedAt = new Date().toISOString();
    await writeJsonAtomic(journalPath, journal, true).catch(() => undefined);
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
    const nativeId = ref.nativeId ?? (typeof ref.metadata?.nativeId === "string" ? ref.metadata.nativeId : undefined);
    if (options?.mode === "handoff") {
      const root = pathRefToNative((ref.metadata?.root ?? claudeRoot(ctx)) as string | PathRef, ctx);
      const { filePath } = await resolveClaudeFile(ctx, ref, root, operationSignal(ctx));
      const { bytes } = await readSourceFile(filePath, operationSignal(ctx));
      const { ir } = parseClaudeFile(filePath, root, bytes);
      const content = ir.entries
        .map((entry) => `## ${entry.role}\n${entry.blocks.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n")}`)
        .join("\n\n");
      return { mode: "handoff", pluginId: PLUGIN_ID, nativeId, handoff: { content }, dryRun: options.dryRun };
    }
    const cwdValue = ref.metadata?.cwd;
    const cwd = typeof cwdValue === "string" ? toPathRef(cwdValue) : (cwdValue as PathRef | undefined);
    return {
      mode: "native",
      pluginId: PLUGIN_ID,
      nativeId,
      command: { executableId: "claude", argv: ["--resume", String(nativeId ?? "")], cwd, env: {} },
      dryRun: options?.dryRun,
    };
  },

  async operationStatus(ctx: PluginContext, operationId: string) {
    const root = defaultRoot(ctx, ROOT_SUBDIR);
    const journalPath = journalPathFor(root, operationId);
    const journal = await readJsonFile<Json>(journalPath);
    return {
      operationId,
      state: journal.state,
      progress: journal.state === "COMMITTED" ? 1 : 0.5,
      updatedAt: journal.updatedAt,
      result: journal.result,
    };
  },

  async cancelOperation(ctx: PluginContext, operationId: string) {
    const root = defaultRoot(ctx, ROOT_SUBDIR);
    const journalPath = journalPathFor(root, operationId);
    const journal = await readJsonFile<Json>(journalPath);
    if (journal.state === "STAGED") {
      await fs.rm(journal.stagedPath, { force: true }).catch(() => undefined);
      await fs.rm(journal.stagedManifestPath, { force: true }).catch(() => undefined);
    }
    journal.state = "CANCELLED";
    journal.updatedAt = new Date().toISOString();
    await writeJsonAtomic(journalPath, journal);
    return { ok: true, operationId };
  },
});

export default adapter;
