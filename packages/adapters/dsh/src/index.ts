import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream, promises as fs } from "node:fs";
import * as zlib from "node:zlib";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { defineAdapter } from "@harnessbridge/plugin-sdk";
import type { BeginWriteOptions, CommitWriteOptions, PluginContext } from "@harnessbridge/plugin-sdk";
import { IRSchema } from "@harnessbridge/protocol";
import type {
  AdapterManifest,
  Asset,
  Block,
  Checkpoint,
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
  assertSourceUnchanged,
  assertWithinRoot,
  atomicStage,
  atomicWriteFile,
  backupFile,
  contentHash,
  defaultRoot,
  expandHome,
  extractText,
  getEnv,
  isoFromUnknown,
  journalPathFor,
  makeDegradation,
  manifestPathFor,
  mapConcurrent,
  normalizeTitle,
  operationSignal,
  parseArguments,
  parseJsonLines,
  pathExists,
  pathRefToNative,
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
  id: "com.harnessbridge.adapter.dsh",
  version: "0.1.1",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "DeepSeek Harness", en: "DeepSeek Harness" },
  description: {
    "zh-CN": "读取和写入 DSH V4 原生 JSONL/Zstd 会话",
    en: "Read and write DSH V4 native JSONL/Zstd sessions",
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
    harnessVersions: [">=0.1.0"],
    testedHarnessVersions: ["0.19.0"],
  },
  handoff: { markdown: true, prompt: true, referenceFile: true, maxInlineBytes: 32_768 },
  extensions: { storageRoots: ["~/.dsh/sessions"], format: "session.v4.jsonl", compression: ["none", "zstd"] },
};

const ROOT_SUBDIR = path.join(".dsh", "sessions");
const PLUGIN_ID = manifest.id;
const SESSION_FILE_RE = /^session\.v(\d+)\.jsonl(?:\.zstd)?$/i;
const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_STREAM_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_STREAM_LINE_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_RECORDS = 100_000;
const UNTITLED_SESSION = "未命名会话";

type ZstdDecompress = (input: Buffer, options?: { info?: boolean }) => { buffer: Buffer; engine: { bytesWritten: number } };
type ZstdCompress = (input: string | Buffer) => Buffer;

function zstdDecompress(): ZstdDecompress | undefined {
  return (zlib as unknown as { zstdDecompressSync?: ZstdDecompress }).zstdDecompressSync;
}

function zstdCompress(): ZstdCompress | undefined {
  return (zlib as unknown as { zstdCompressSync?: ZstdCompress }).zstdCompressSync;
}

function* decodeZstdFrames(bytes: Buffer): Generator<Buffer> {
  const decompress = zstdDecompress();
  if (!decompress) throw new AdapterError("UNSUPPORTED_FEATURE", "This Node runtime has no zstd decoder", { capability: "compression.zstd" });
  let offset = 0;
  let total = 0;
  let frames = 0;
  while (offset < bytes.length) {
    let result: ReturnType<ZstdDecompress>;
    try {
      result = decompress(bytes.subarray(offset), { info: true });
    } catch (error) {
      throw new AdapterError("INVALID_NATIVE_FORMAT", "Invalid or truncated zstd frame", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const consumed = result.engine.bytesWritten;
    if (!Number.isSafeInteger(consumed) || consumed <= 0) throw new AdapterError("INVALID_NATIVE_FORMAT", "Invalid zstd frame: decoder made no progress");
    if (result.buffer.length === 0) throw new AdapterError("INVALID_NATIVE_FORMAT", "Truncated or empty zstd frame");
    total += result.buffer.length;
    if (total > MAX_DECOMPRESSED_BYTES) throw new AdapterError("QUOTA_EXCEEDED", "Decompressed DSH session exceeds adapter limit");
    offset += consumed;
    frames += 1;
    if (frames > 100_000) throw new AdapterError("INVALID_NATIVE_FORMAT", "Too many zstd frames");
    yield result.buffer;
  }
}

function decodeZstd(bytes: Buffer): Buffer {
  const output = Buffer.concat([...decodeZstdFrames(bytes)]);
  if (output.length > 0 && output[output.length - 1] !== 0x0a) {
    throw new AdapterError("INVALID_NATIVE_FORMAT", "Truncated DSH JSONL record");
  }
  return output;
}

interface DshRecordStreamStats {
  sourceBytes: number;
  decompressedBytes: number;
  fingerprint?: string;
}

interface DshRecordStreamOptions {
  stats?: DshRecordStreamStats;
  onMalformed?: (lineNumber: number, error: unknown) => void;
  maxRecords?: number;
  signal?: AbortSignal;
}

function parseDshRecordLine(line: Buffer): Json | undefined {
  const text = line.toString("utf8");
  if (!text.trim()) return undefined;
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AdapterError("INVALID_NATIVE_FORMAT", "JSONL record is not an object");
  }
  return value as Json;
}

async function* iterateDshRecords(
  filePath: string,
  options: DshRecordStreamOptions = {},
): AsyncGenerator<Json> {
  const compressed = /\.zstd$/i.test(filePath);
  const hash = createHash("sha256");
  const stats = options.stats ?? { sourceBytes: 0, decompressedBytes: 0 };
  let sourceBytes = 0;
  let decompressedBytes = 0;
  let raw: Readable | undefined;
  let tap: Transform | undefined;
  let input: AsyncIterable<Buffer>;
  const createTap = () => new Transform({
    transform(chunk, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sourceBytes += buffer.length;
      if (sourceBytes > manifest.limits.maxSessionBytes) {
        callback(new AdapterError("QUOTA_EXCEEDED", "DSH session exceeds adapter source-size limit"));
        return;
      }
      hash.update(buffer);
      callback(null, buffer);
    },
  });
  if (compressed) {
    const bytes = await fs.readFile(filePath);
    sourceBytes = bytes.length;
    if (sourceBytes > manifest.limits.maxSessionBytes) {
      throw new AdapterError("QUOTA_EXCEEDED", "DSH session exceeds adapter source-size limit");
    }
    hash.update(bytes);
    input = {
      async *[Symbol.asyncIterator]() {
        for (const frame of decodeZstdFrames(bytes)) yield frame;
      },
    };
  } else {
    raw = createReadStream(filePath);
    tap = createTap();
    raw.on("error", (error) => tap?.destroy(error));
    input = raw.pipe(tap);
  }

  const fragments: Buffer[] = [];
  let fragmentLength = 0;
  let lineNumber = 0;
  let recordCount = 0;

  const consumeLine = (line: Buffer): Json | undefined => {
    lineNumber += 1;
    if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
    try {
      return parseDshRecordLine(line);
    } catch (error) {
      options.onMalformed?.(lineNumber, error);
      return undefined;
    }
  };

  try {
    for await (const chunk of input) {
      throwIfAborted(options.signal);
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      decompressedBytes += buffer.length;
      if (decompressedBytes > MAX_STREAM_DECOMPRESSED_BYTES) {
        throw new AdapterError("QUOTA_EXCEEDED", "Streamed DSH session exceeds 64 MiB decompressed limit");
      }
      let start = 0;
      while (start < buffer.length) {
        const newline = buffer.indexOf(0x0a, start);
        if (newline === -1) {
          const fragment = buffer.subarray(start);
          fragments.push(fragment);
          fragmentLength += fragment.length;
          if (fragmentLength > MAX_STREAM_LINE_BYTES) {
            throw new AdapterError("QUOTA_EXCEEDED", "DSH JSONL record exceeds 16 MiB line limit");
          }
          break;
        }
        const fragment = buffer.subarray(start, newline);
        fragments.push(fragment);
        fragmentLength += fragment.length;
        if (fragmentLength > MAX_STREAM_LINE_BYTES) {
          throw new AdapterError("QUOTA_EXCEEDED", "DSH JSONL record exceeds 16 MiB line limit");
        }
        const line = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, fragmentLength);
        fragments.length = 0;
        fragmentLength = 0;
        start = newline + 1;
        const value = consumeLine(line);
        if (!value) continue;
        recordCount += 1;
        if (recordCount > MAX_STREAM_RECORDS) {
          throw new AdapterError("QUOTA_EXCEEDED", "DSH session exceeds 100000 record limit");
        }
        if (options.maxRecords && recordCount > options.maxRecords) return;
        throwIfAborted(options.signal);
        yield value;
      }
    }
    if (fragmentLength > 0) {
      if (compressed) {
        throw new AdapterError("INVALID_NATIVE_FORMAT", "Truncated DSH JSONL record");
      }
      const line = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, fragmentLength);
      const value = consumeLine(line);
      if (value) {
        recordCount += 1;
        if (recordCount > MAX_STREAM_RECORDS) {
          throw new AdapterError("QUOTA_EXCEEDED", "DSH session exceeds 100000 record limit");
        }
        if (!options.maxRecords || recordCount <= options.maxRecords) {
          throwIfAborted(options.signal);
          yield value;
        }
      }
    }
    if (recordCount > MAX_STREAM_RECORDS) {
      throw new AdapterError("QUOTA_EXCEEDED", "DSH session exceeds 100000 record limit");
    }
  } finally {
    raw?.destroy();
    tap?.destroy();
    stats.sourceBytes = sourceBytes;
    stats.decompressedBytes = decompressedBytes;
    stats.fingerprint = hash.digest("hex");
  }
}

interface DshWorkspaceRecord {
  id: string;
  path: string;
  title?: string;
}

interface DshWorkspaceState {
  archivedSessionIds: Set<string>;
  workspacesByPath: Map<string, DshWorkspaceRecord>;
}

function usableUserText(content: unknown): string {
  return normalizeTitle(extractText(content), "");
}

function resolveDshTitle(records: Json[], nativeId: string): string {
  let explicitTitle: string | undefined;
  for (const record of records) {
    if (record.type !== "session/title" || typeof record.data?.title !== "string") continue;
    const candidate = normalizeTitle(record.data.title, "");
    if (candidate && candidate !== nativeId) explicitTitle = candidate;
  }
  if (explicitTitle) return explicitTitle;
  for (const record of records) {
    if (record.type !== "user/message") continue;
    const candidate = usableUserText(record.data?.content ?? record.data?.message?.content);
    if (candidate) return candidate;
  }
  return UNTITLED_SESSION;
}

function hasDshBlocks(content: unknown): boolean {
  return typeof content === "string" ? content.length > 0 : Array.isArray(content) && content.length > 0;
}

function collectContentToolCallIds(content: unknown, seen: Set<string>): void {
  if (!Array.isArray(content)) return;
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as Json;
    if (block.type !== "tool-call") continue;
    const id = String(block.id ?? block.callId ?? "");
    if (id) seen.add(id);
  }
}

function acceptDshEntryCount(record: Json, seenToolCalls: Set<string>): boolean {
  const type = String(record.type ?? "");
  const data = (record.data ?? {}) as Json;
  if (type === "user/message") {
    const content = data.content ?? data.message?.content;
    if (!hasDshBlocks(content)) return false;
    collectContentToolCallIds(content, seenToolCalls);
    return true;
  }
  if (type === "assistant/message") {
    const message = (data.message ?? {}) as Json;
    const content = message.content ?? data.content;
    if (!hasDshBlocks(content)) return false;
    collectContentToolCallIds(content, seenToolCalls);
    return true;
  }
  if (type === "system/message") {
    const content = data.message?.content ?? data.content;
    if (!hasDshBlocks(content)) return false;
    collectContentToolCallIds(content, seenToolCalls);
    return true;
  }
  if (type === "tool/call") {
    const id = String(data.callId ?? data.id ?? "");
    if (seenToolCalls.has(id)) return false;
    seenToolCalls.add(id);
    return true;
  }
  return type === "tool/result";
}

function countDshEntries(records: Json[]): number {
  const seenToolCalls = new Set<string>();
  let count = 0;
  for (const record of records) if (acceptDshEntryCount(record, seenToolCalls)) count += 1;
  return count;
}

function pathBasename(value: string): string {
  const ref = toPathRef(value);
  return ref.namespace === "windows" || ref.namespace === "unc" ? path.win32.basename(ref.absolutePath) : path.posix.basename(ref.absolutePath);
}

function decodeDshProjectKey(name: string): string | undefined {
  if (!name || name === "_no-cwd" || !(name.startsWith("--") && name.endsWith("--"))) return undefined;
  const body = name.slice(2, -2).replace(/~([0-9a-f]{4})/gi, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
  if (/^[a-z]-/i.test(body)) {
    const drive = body[0];
    const rest = body.slice(2).replace(/-/g, "\\");
    return path.win32.normalize(`${drive}:\\${rest}`).replace(/\\+$/, "");
  }
  if (/^[a-z]$/i.test(body)) return `${body}:\\`;
  return `/${body.replace(/-/g, "/")}`;
}

function workspacePathKey(value: string): string {
  const ref = toPathRef(value);
  const normalized = ref.absolutePath.replace(/[\\/]+$/, "");
  return ref.namespace === "windows" || ref.namespace === "unc" ? normalized.toLowerCase() : normalized;
}

async function loadDshWorkspaceState(root: string): Promise<DshWorkspaceState> {
  const state: DshWorkspaceState = { archivedSessionIds: new Set(), workspacesByPath: new Map() };
  const registryPath = path.join(path.dirname(root), "storages", "workspace.json");
  try {
    const registry = await readJsonFile<Json>(registryPath);
    const archived = registry.global?.archivedSessionIds;
    if (Array.isArray(archived)) for (const id of archived) if (typeof id === "string" && id) state.archivedSessionIds.add(id);
    const workspaces = registry.tables?.workspaces;
    if (workspaces && typeof workspaces === "object" && !Array.isArray(workspaces)) {
      for (const [id, raw] of Object.entries(workspaces)) {
        if (!raw || typeof raw !== "object") continue;
        const record = raw as Json;
        if (typeof record.path !== "string" || !record.path) continue;
        const workspace: DshWorkspaceRecord = { id, path: record.path, ...(typeof record.title === "string" && record.title.trim() ? { title: record.title.trim() } : {}) };
        state.workspacesByPath.set(workspacePathKey(record.path), workspace);
      }
    }
  } catch {
    // The session store remains readable without the optional workspace registry.
  }
  return state;
}

function projectRefFromRecord(
  sessionRecord: Json,
  root: string,
  filePath: string,
  workspaceState?: DshWorkspaceState,
): NonNullable<IR["session"]["projectRef"]> {
  const cwdValue = typeof sessionRecord.cwd === "string" && sessionRecord.cwd.trim() ? sessionRecord.cwd : undefined;
  if (cwdValue) {
    const cwd = toPathRef(cwdValue);
    const workspace = workspaceState?.workspacesByPath.get(workspacePathKey(cwdValue));
    const name = workspace?.title || pathBasename(cwd.absolutePath) || cwd.absolutePath;
    return {
      stableProjectKey: `dsh:${cwd.absolutePath}`,
      sourceInstanceId: "local",
      ...(workspace ? { projectId: workspace.id } : {}),
      name,
      rootPath: cwd,
      observedPaths: [cwd],
      confidence: 1,
      matchEvidence: ["session.cwd", ...(workspace ? ["workspace.registry"] : [])],
    };
  }
  const inferredCwd = decodeDshProjectKey(path.basename(path.dirname(path.dirname(filePath))));
  if (inferredCwd) {
    const cwd = toPathRef(inferredCwd);
    const workspace = workspaceState?.workspacesByPath.get(workspacePathKey(inferredCwd));
    return {
      stableProjectKey: `dsh:${cwd.absolutePath}`,
      sourceInstanceId: "local",
      ...(workspace ? { projectId: workspace.id } : {}),
      name: workspace?.title || pathBasename(cwd.absolutePath) || cwd.absolutePath,
      rootPath: cwd,
      observedPaths: [cwd],
      confidence: 0.6,
      matchEvidence: ["storage.project-directory"],
    };
  }
  return {
    stableProjectKey: "dsh:_no-cwd",
    sourceInstanceId: "local",
    name: "未分组",
    observedPaths: [],
    confidence: 0,
    matchEvidence: ["storage._no-cwd"],
  };
}

function sessionKindFromRecord(sessionRecord: Json): NonNullable<IR["session"]["sessionKind"]> {
  if (sessionRecord.origin === "subagent" || Number(sessionRecord.delegationDepth ?? 0) > 0) return "subagent";
  if (typeof sessionRecord.parentSession === "string" && sessionRecord.parentSession) return "fork";
  return "main";
}

function lineageFromRecord(sessionRecord: Json): IR["session"]["lineage"] {
  if (typeof sessionRecord.parentSession !== "string" || !sessionRecord.parentSession) return undefined;
  return { parentSessionId: sessionRecord.parentSession, relation: sessionKindFromRecord(sessionRecord) === "subagent" ? "spawn" : "fork" };
}

function dshRoot(ctx: PluginContext, query?: SessionQuery): string {
  const queryValue = query as (SessionQuery & { root?: string | PathRef }) | undefined;
  const candidate = (queryValue?.filters?.root ?? queryValue?.root ?? queryValue?.filters?.storageRoot) as string | PathRef | undefined;
  if (candidate) return pathRefToNative(candidate, ctx);
  const contextHome = (ctx as PluginContext & { homeDir?: string; paths?: { home?: string } }).homeDir
    ?? (ctx as PluginContext & { paths?: { home?: string } }).paths?.home;
  if (contextHome) return path.join(contextHome, ROOT_SUBDIR);
  const configuredHome = getEnv(ctx).DSH_HOME?.trim();
  if (configuredHome) return path.join(path.resolve(expandHome(configuredHome, ctx)), "sessions");
  return defaultRoot(ctx, ROOT_SUBDIR);
}

async function detectDshVersion(ctx: PluginContext): Promise<string | undefined> {
  const env = getEnv(ctx);
  const envVersions = [env.DSH_VERSION, env.DEEPSEEK_HARNESS_VERSION].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  for (const version of envVersions) {
    const value = version.trim();
    if (/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value)) return value;
  }
  const executableName = path.basename(process.execPath);
  if (!/deepseek.*harness|(?:^|[\\/])dsh(?:\.exe)?$/i.test(executableName)) return undefined;
  const executableDir = path.dirname(process.execPath);
  const candidates = [
    path.join(executableDir, "version"),
    path.join(executableDir, "resources", "version"),
    path.join(executableDir, "..", "Resources", "version"),
  ];
  for (const candidate of candidates) {
    try {
      const value = (await fs.readFile(candidate, "utf8")).trim();
      if (/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value)) return value;
    } catch {
      // Try the next native installation location.
    }
  }
  return undefined;
}

function sessionIdFromPath(filePath: string): string {
  return path.basename(path.dirname(filePath));
}

function dshContent(content: unknown, sessionId: string, sourcePath: string, assets: Asset[], degradations: Degradation[]): ContentBlock[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: ContentBlock[] = [];
  content.forEach((raw, index) => {
    if (typeof raw === "string") {
      out.push({ type: "text", text: raw });
      return;
    }
    if (!raw || typeof raw !== "object") {
      out.push({ type: "unknown", originalType: "dsh:invalid-content", data: raw });
      return;
    }
    const block = raw as Json;
    if (block.type === "text" && typeof block.text === "string") out.push({ type: "text", text: block.text });
    else if (block.type === "image") {
      const attachment = (block.attachment ?? {}) as Json;
      const reference = String(attachment.attachmentId ?? block.assetId ?? block.id ?? `${index}`);
      const assetId = reference.startsWith("sha256:") ? reference.slice(7) : `dsh-image:${sessionId}:${sha256(reference).slice(0, 24)}`;
      const digest = /^[a-f0-9]{64}$/i.test(reference) ? reference : sha256(reference);
      assets.push({
        id: assetId,
        kind: "image",
        name: typeof block.name === "string" ? block.name : `image-${index + 1}`,
        mediaType: typeof attachment.mediaType === "string" ? attachment.mediaType : "application/octet-stream",
        size: Number(attachment.bytes ?? block.size ?? 0),
        sha256: digest,
        storage: { mode: "reference", reference: { assetId } },
      });
      out.push({ type: "image", assetId });
      degradations.push(makeDegradation(`${sourcePath}:image:${index}`, "DSH image preserved as attachment reference", 1, "placeholder", "info", "images.reference"));
    } else {
      out.push({ type: "unknown", originalType: `dsh:${String(block.type ?? "unknown")}`, data: block });
      degradations.push(makeDegradation(`${sourcePath}:content:${index}`, `Unsupported DSH content block: ${String(block.type ?? "unknown")}`));
    }
  });
  return out;
}

function dshBlocks(content: unknown, sessionId: string, sourcePath: string, assets: Asset[], degradations: Degradation[], seenToolCalls: Set<string>): Block[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: Block[] = [];
  content.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") {
      out.push({ type: "unknown", originalType: "dsh:invalid-block", data: raw });
      return;
    }
    const block = raw as Json;
    if (block.type === "text" && typeof block.text === "string") out.push({ type: "text", text: block.text });
    else if (block.type === "reasoning") out.push({ type: "reasoning", text: typeof block.text === "string" ? block.text : undefined, visibility: typeof block.text === "string" ? "plaintext" : "opaque" });
    else if (block.type === "tool-call") {
      const id = String(block.id ?? block.callId ?? randomUUID());
      seenToolCalls.add(id);
      out.push({ type: "tool_call", id, name: String(block.name ?? "tool"), arguments: parseArguments(block.arguments ?? {}) });
    } else if (block.type === "tool-result") {
      const toolCallId = String(block.toolCallId ?? block.callId ?? "");
      if (!toolCallId || !seenToolCalls.has(toolCallId)) {
        out.push({ type: "unknown", originalType: "dsh:orphan-tool-result", data: block });
        degradations.push(makeDegradation(`${sourcePath}:block:${index}`, "DSH tool result has no preceding tool call", 1, "skip", "warning", "tool.results"));
      } else {
        out.push({ type: "tool_result", toolCallId, content: dshContent(block.content, sessionId, sourcePath, assets, degradations), isError: block.isError === true });
      }
    } else if (block.type === "image") out.push(...(dshContent([block], sessionId, sourcePath, assets, degradations) as Block[]));
    else {
      out.push({ type: "unknown", originalType: `dsh:${String(block.type ?? "unknown")}`, data: block });
      degradations.push(makeDegradation(`${sourcePath}:block:${index}`, `Unsupported DSH block: ${String(block.type ?? "unknown")}`));
    }
  });
  return out;
}

function placeholderIr(filePath: string, root: string, degradation: Degradation, workspaceState?: DshWorkspaceState): IR {
  const nativeId = safeId(sessionIdFromPath(filePath));
  const created = new Date(0).toISOString();
  const projectRef = projectRefFromRecord({}, root, filePath, workspaceState);
  return {
    irVersion: "1.0",
    session: {
      id: nativeId,
      source: {
        sourceInstanceId: "local",
        pluginId: PLUGIN_ID,
        pluginVersion: manifest.version,
        harnessId: "dsh",
        nativeId,
        locator: { filePath, root },
        sourceRoot: toPathRef(root),
        pathNamespace: toPathRef(root).namespace,
      },
      title: UNTITLED_SESSION,
      createdAt: created,
      updatedAt: created,
      sessionKind: "main",
      lifecycle: workspaceState?.archivedSessionIds.has(nativeId) ? "archived" : "active",
      sourcePresence: "present",
      projectRef,
      metadata: { placeholder: true, degraded: true, migratable: false },
    },
    entries: [],
    assets: [],
    degradations: [degradation],
    extensions: { degraded: true, migratable: false, degradationCode: degradation.details?.code },
  };
}

function assertDshMigratable(ir: IR): void {
  const blocking = ir.degradations.find((degradation) => degradation.severity === "error" || degradation.strategy === "error");
  const metadata = ir.session.metadata ?? {};
  if (blocking || metadata.placeholder === true || metadata.migratable === false || ir.extensions?.migratable === false) {
    throw new AdapterError("SOURCE_DEGRADED", "DSH source is degraded and cannot be migrated as an empty session", {
      code: blocking?.details?.code ?? "SOURCE_DEGRADED",
      degradations: blocking ? [blocking] : ir.degradations,
    });
  }
}

function parseDshRecords(
  filePath: string,
  root: string,
  records: Json[],
  source: { fingerprint: string; size: number; degradations: Degradation[] },
  workspaceState?: DshWorkspaceState,
): { ir: IR; summary: SessionPage["sessions"][number] } {
  const degradations = source.degradations;
  const sessionRecord = records.find((record) => record.type === "session") ?? {};
  const fileSchemaVersion = Number(/^session\.v(\d+)\.jsonl(?:\.zstd)?$/i.exec(path.basename(filePath))?.[1] ?? 4);
  const nativeSchemaVersion = Number(sessionRecord.version ?? fileSchemaVersion);
  if (Number.isFinite(nativeSchemaVersion) && nativeSchemaVersion !== 4) {
    source.degradations.push(makeDegradation(
      `${filePath}:schema-version`,
      `Unknown DSH native schema version ${nativeSchemaVersion}; using V4-compatible event mapping`,
      1,
      "text-fallback",
      "warning",
      "native_version_pinning",
      { nativeSchemaVersion, supportedSchemaVersion: 4 },
    ));
  }
  const nativeId = safeId(sessionRecord.id, sessionIdFromPath(filePath));
  const cwd = typeof sessionRecord.cwd === "string" ? toPathRef(sessionRecord.cwd) : undefined;
  const projectRef = projectRefFromRecord(sessionRecord, root, filePath, workspaceState);
  const sessionKind = sessionKindFromRecord(sessionRecord);
  const lifecycle = workspaceState?.archivedSessionIds.has(nativeId) ? "archived" : "active";
  const lineage = lineageFromRecord(sessionRecord);
  const assets: Asset[] = [];
  const entries: IREntry[] = [];
  const checkpoints: Checkpoint[] = [];
  const seenToolCalls = new Set<string>();
  const seqToEntryId = new Map<number, string>();
  const title = resolveDshTitle(records, nativeId);
  let model: string | undefined;
  let createdAt = isoFromUnknown(sessionRecord.createdAt, new Date(0).toISOString());
  let updatedAt: string | undefined;

  for (const record of records) {
    if (typeof record.time === "number") {
      const timestamp = isoFromUnknown(record.time);
      createdAt = createdAt.startsWith("1970-") ? timestamp : createdAt;
      updatedAt = timestamp;
    }
    const type = String(record.type ?? "");
    const data = (record.data ?? {}) as Json;
    if (type === "session") continue;
    if (type === "request/header") {
      const config = data.header?.config ?? {};
      if (typeof config.model === "string") model = config.model;
      continue;
    }
    if (type === "compaction/summary") {
      const checkpointId = `checkpoint-${randomUUID()}`;
      const shadowed = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : [];
      const covered: string[] = [];
      for (const seq of shadowed) {
        const entryId = seqToEntryId.get(Number(seq));
        if (!entryId) continue;
        covered.push(entryId);
        const entry = entries.find((candidate) => candidate.id === entryId);
        if (entry) entry.shadowedByCheckpointId = checkpointId;
      }
      checkpoints.push({
        id: checkpointId,
        summary: typeof data.summary === "string" ? data.summary : extractText(data.content ?? data.message?.content),
        coversEntryIds: covered,
        createdAt: isoFromUnknown(record.time),
        model,
      });
      continue;
    }
    if (["turn/start", "step/start", "step/end", "turn/end", "compaction/start", "compaction/end"].includes(type)) continue;

    let role: IREntry["role"] | undefined;
    let blocks: Block[] = [];
    let nativeType = type;
    if (type === "user/message") {
      role = "user";
      blocks = dshBlocks(data.content ?? data.message?.content, nativeId, filePath, assets, degradations, seenToolCalls);
    } else if (type === "assistant/message") {
      role = "assistant";
      const message = (data.message ?? {}) as Json;
      blocks = dshBlocks(message.content ?? data.content, nativeId, filePath, assets, degradations, seenToolCalls);
      if (typeof message.source?.model === "string") model = message.source.model;
    } else if (type === "system/message") {
      role = "system";
      blocks = dshBlocks(data.message?.content ?? data.content, nativeId, filePath, assets, degradations, seenToolCalls);
    } else if (type === "tool/call") {
      role = "assistant";
      const callId = String(data.callId ?? data.id ?? randomUUID());
      if (seenToolCalls.has(callId)) continue;
      seenToolCalls.add(callId);
      blocks = [{ type: "tool_call", id: callId, name: String(data.name ?? "tool"), arguments: parseArguments(data.arguments ?? {}) }];
    } else if (type === "tool/result") {
      role = "user";
      const message = (data.message ?? {}) as Json;
      const first = Array.isArray(message.content) ? message.content[0] : undefined;
      const callId = String(first?.toolCallId ?? message.toolCallId ?? message.source?.callId ?? data.callId ?? "");
      if (!callId || !seenToolCalls.has(callId)) {
        blocks = [{ type: "unknown", originalType: "dsh:orphan-tool-result", data }];
        degradations.push(makeDegradation(`${filePath}:${record.seq ?? entries.length}`, "DSH tool result has no preceding tool call", 1, "skip", "warning", "tool.results"));
      } else {
        const result = (first ?? {}) as Json;
        blocks = [{ type: "tool_result", toolCallId: callId, content: dshContent(result.content ?? message.content, nativeId, filePath, assets, degradations), isError: result.isError === true }];
      }
    } else {
      degradations.push(makeDegradation(`${filePath}:${record.seq ?? entries.length}`, `Skipped DSH event type: ${type}`, 1, "skip", "info"));
      continue;
    }

    if (!blocks.length) continue;
    const entry: IREntry = {
      id: `entry-${randomUUID()}`,
      seq: entries.length,
      role,
      blocks,
      createdAt: isoFromUnknown(record.time),
      model,
      usage: data.usage
        ? {
            inputTokens: Number(data.usage.inputTokens ?? 0),
            outputTokens: Number(data.usage.outputTokens ?? 0),
            totalTokens: Number(data.usage.totalTokens ?? 0),
            cachedInputTokens: Number(data.usage.cacheReadTokens ?? 0),
          }
        : undefined,
      source: { eventId: typeof record.id === "string" ? record.id : undefined, sequence: typeof record.seq === "number" ? record.seq : entries.length, nativeType },
      visibility: role === "system" ? "internal" : "model",
    };
    entries.push(entry);
    if (typeof record.seq === "number") seqToEntryId.set(record.seq, entry.id);
  }

  const fingerprint = source.fingerprint;
  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: nativeId,
      source: {
        sourceInstanceId: "local",
        pluginId: PLUGIN_ID,
        pluginVersion: manifest.version,
        harnessId: "dsh",
        nativeId,
        nativeVersion: typeof sessionRecord.version === "number" ? String(sessionRecord.version) : undefined,
        locator: { filePath, root, sessionId: nativeId },
        sourceRoot: toPathRef(root),
        pathNamespace: toPathRef(root).namespace,
        sourceRevision: { algorithm: "sha256", value: fingerprint, strategy: "content", size: source.size, mtime: 0, eventCount: records.length, computedAt: new Date().toISOString() },
        fingerprint: { algorithm: "sha256", value: fingerprint },
      },
      title,
      createdAt,
      updatedAt: updatedAt ?? createdAt,
      sessionKind,
      lifecycle,
      sourcePresence: "present",
      cwd,
      cwdHistory: cwd ? [cwd] : [],
      projectRef,
      model,
      lineage,
      metadata: { origin: sessionRecord.origin, agentPreset: sessionRecord.agentPreset, delegationDepth: sessionRecord.delegationDepth },
    },
    entries,
    assets,
    checkpoints,
    degradations,
    extensions: { nativeFormat: "dsh-v4-jsonl", nativeSchemaVersion, compression: /\.zstd$/i.test(filePath) ? "zstd" : "none" },
  };
  return {
    ir,
    summary: {
      id: nativeId,
      nativeId,
      title,
      projectRef: ir.session.projectRef ? { stableProjectKey: ir.session.projectRef.stableProjectKey, name: ir.session.projectRef.name } : undefined,
      createdAt,
      updatedAt: updatedAt ?? createdAt,
      messageCount: entries.length,
      model,
      lifecycle,
      sourcePresence: "present",
      sessionKind: ir.session.sessionKind,
      path: { ...toPathRef(filePath), exists: true, resolution: "realpath" },
      metadata: { root },
    },
  };
}

function parseDshFile(
  filePath: string,
  root: string,
  bytes: Buffer,
  workspaceState?: DshWorkspaceState,
): { ir: IR; summary: SessionPage["sessions"][number] } {
  const text = (/\.zstd$/i.test(filePath) ? decodeZstd(bytes) : bytes).toString("utf8");
  const { records, degradations } = parseJsonLines(text, filePath);
  return parseDshRecords(filePath, root, records, { fingerprint: sha256(bytes), size: bytes.length, degradations }, workspaceState);
}

interface DshSummaryScan {
  sessionRecord?: Json;
  titleCandidates: string[];
  fallbackTitle?: string;
  model?: string;
  firstTimestamp?: string;
  updatedAt?: string;
  messageCount: number;
  eventCount: number;
  seenToolCalls: Set<string>;
}

function createDshSummaryScan(): DshSummaryScan {
  return { titleCandidates: [], messageCount: 0, eventCount: 0, seenToolCalls: new Set() };
}

function acceptDshSummaryRecord(scan: DshSummaryScan, record: Json): void {
  scan.eventCount += 1;
  const type = String(record.type ?? "");
  const data = (record.data ?? {}) as Json;
  if (!scan.sessionRecord && type === "session") scan.sessionRecord = record;
  if (typeof record.time === "number") {
    const timestamp = isoFromUnknown(record.time);
    scan.firstTimestamp ??= timestamp;
    scan.updatedAt = timestamp;
  }
  if (type === "session/title" && typeof data.title === "string") {
    const candidate = normalizeTitle(data.title, "");
    if (candidate) scan.titleCandidates.push(candidate);
  } else if (type === "user/message" && !scan.fallbackTitle) {
    const candidate = usableUserText(data.content ?? data.message?.content);
    if (candidate) scan.fallbackTitle = candidate;
  } else if (type === "request/header") {
    const config = data.header?.config ?? {};
    if (typeof config.model === "string") scan.model = config.model;
  } else if (type === "assistant/message") {
    const message = (data.message ?? {}) as Json;
    if (typeof message.source?.model === "string") scan.model = message.source.model;
  }
  if (acceptDshEntryCount(record, scan.seenToolCalls)) scan.messageCount += 1;
}

async function summarizeDshFile(
  filePath: string,
  root: string,
  workspaceState?: DshWorkspaceState,
  signal?: AbortSignal,
): Promise<SessionPage["sessions"][number]> {
  const scan = createDshSummaryScan();
  for await (const record of iterateDshRecords(filePath, { signal })) acceptDshSummaryRecord(scan, record);
  const sessionRecord = scan.sessionRecord ?? {};
  const nativeId = safeId(sessionRecord.id, sessionIdFromPath(filePath));
  const projectRef = projectRefFromRecord(sessionRecord, root, filePath, workspaceState);
  const sessionKind = sessionKindFromRecord(sessionRecord);
  const lifecycle = workspaceState?.archivedSessionIds.has(nativeId) ? "archived" : "active";
  const explicitTitle = [...scan.titleCandidates].reverse().find((candidate) => candidate !== nativeId);
  const fallbackTitle = scan.fallbackTitle;
  const nativeSchemaVersion = Number(sessionRecord.version ?? /^session\.v(\d+)\.jsonl(?:\.zstd)?$/i.exec(path.basename(filePath))?.[1] ?? 4);
  let createdAt = isoFromUnknown(sessionRecord.createdAt, scan.firstTimestamp ?? new Date(0).toISOString());
  if (createdAt.startsWith("1970-") && scan.firstTimestamp) createdAt = scan.firstTimestamp;
  return {
    id: nativeId,
    nativeId,
    title: explicitTitle ?? fallbackTitle ?? UNTITLED_SESSION,
    projectRef: { stableProjectKey: projectRef.stableProjectKey, name: projectRef.name },
    createdAt,
    updatedAt: scan.updatedAt ?? createdAt,
    messageCount: scan.messageCount,
    model: scan.model,
    lifecycle,
    sourcePresence: "present",
    sessionKind,
    path: { ...toPathRef(filePath), exists: true, resolution: "realpath" },
    metadata: {
      root,
      discovery: "frame-stream",
      eventCount: scan.eventCount,
      projectId: projectRef.projectId ?? projectRef.stableProjectKey,
      nativeSchemaVersion,
      ...(nativeSchemaVersion !== 4 ? { degradation: `Unknown DSH native schema version ${nativeSchemaVersion}; using V4-compatible event mapping` } : {}),
    },
  };
}

async function resolveDshFile(ctx: PluginContext, ref: SessionRef, root = dshRoot(ctx), signal?: AbortSignal): Promise<{ filePath: string; root: string }> {
  if (ref.path) {
    const filePath = await assertWithinRoot(root, ref.path, ctx);
    if (!(await pathExists(filePath))) throw new AdapterError("SOURCE_NOT_FOUND", `DSH session not found: ${filePath}`);
    return { filePath, root };
  }
  const nativeId = ref.nativeId ?? ref.metadata?.sessionId;
  if (!nativeId) throw new AdapterError("SOURCE_NOT_FOUND", "DSH session reference has no nativeId or path");
  const files = await walkFiles(root, (name) => SESSION_FILE_RE.test(name), signal);
  const wanted = String(nativeId);

  for (const filePath of files) {
    const directoryId = sessionIdFromPath(filePath);
    if (directoryId === wanted || directoryId.endsWith(`__${wanted}`) || directoryId.includes(wanted)) {
      return { filePath, root };
    }
  }

  for (const filePath of files) {
    try {
      let inspected = 0;
      for await (const record of iterateDshRecords(filePath, { maxRecords: 64, signal })) {
        inspected += 1;
        if (record.type === "session") {
          if (record.id === wanted) return { filePath, root };
          break;
        }
        if (inspected >= 64) break;
      }
    } catch (error) {
      if (signal?.aborted) throwIfAborted(signal);
      // Legacy layouts fall back to a bounded streaming header scan.
    }
  }
  throw new AdapterError("SOURCE_NOT_FOUND", `DSH session not found: ${wanted}`);
}

function encodeDshProjectKey(cwd: string): string {
  if (cwd.length === 0) throw new AdapterError("INVALID_NATIVE_FORMAT", "Cannot encode an empty project path");
  let readable = "";
  let separatorRun = false;
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index);
    const char = String.fromCharCode(code);
    if (char === "/" || char === "\\" || char === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (char !== "~" && /^[A-Za-z0-9._-]$/.test(char)) {
      readable += char;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

function encodeZstd(text: string): Buffer | undefined {
  const compress = zstdCompress();
  return compress ? compress(Buffer.from(text, "utf8")) : undefined;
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
    if (!existing) throw new AdapterError("TARGET_NOT_FOUND", `DSH project not found: ${targetProjectId}`);
    const read = await adapter.readSession(ctx, {
      pluginId: PLUGIN_ID,
      nativeId: existing.nativeId,
      path: existing.path,
      metadata: { ...(existing.metadata ?? {}), root },
    });
    const cwd = read.ir.session.cwd?.absolutePath ?? read.ir.session.projectRef?.rootPath?.absolutePath;
    if (!cwd) throw new AdapterError("TARGET_NOT_FOUND", `DSH project has no workspace path: ${targetProjectId}`);
    if (explicitPath && path.resolve(pathRefToNative(explicitPath, ctx)) !== path.resolve(cwd)) {
      throw new AdapterError("TARGET_WRITE_CONFLICT", "DSH targetProjectId resolves to a different workspace path", {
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
  const root = pathRefToNative((policy.root ?? target.metadata?.root ?? dshRoot(ctx)) as string | PathRef, ctx);
  const requestedId = String(target.nativeId ?? ir.session.source.nativeId ?? "");
  const nativeId = safeId(requestedId, `session-${randomUUID()}`);
  const compression = policy.compression ?? target.metadata?.compression;
  const useZstd = compression === "zstd" && Boolean(zstdCompress());
  const targetPath = path.join(root, encodeDshProjectKey(cwd), nativeId, useZstd ? "session.v4.jsonl.zstd" : "session.v4.jsonl");
  return { root, cwd, nativeId, targetPath, manifestPath: manifestPathFor(targetPath), useZstd };
}

function nativeDshContent(blocks: Block[], degradations: Degradation[]): Json[] {
  const content: Json[] = [];
  for (const block of blocks) {
    if (block.type === "text") content.push({ type: "text", text: block.text });
    else if (block.type === "reasoning") content.push({ type: "reasoning", ...(block.text ? { text: block.text } : {}) });
    else if (block.type === "tool_call") content.push({ type: "tool-call", id: block.id, name: block.name, arguments: typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {}) });
    else if (block.type === "image") {
      content.push({ type: "image", attachment: { attachmentId: block.assetId, mediaType: "application/octet-stream", bytes: 0 } });
      degradations.push(makeDegradation(`write:${block.assetId}`, "Image written as attachment reference", 1, "placeholder", "info", "images.reference"));
    } else if (block.type === "artifact") {
      content.push({ type: "text", text: `[artifact:${block.assetId}]` });
      degradations.push(makeDegradation(`write:${block.assetId}`, "Artifact written as text placeholder", 1, "text-fallback", "warning"));
    } else if (block.type === "unknown") {
      content.push({ type: "text", text: `[unknown:${block.originalType}]` });
      degradations.push(makeDegradation(`write:${block.originalType}`, "Unknown block written as text placeholder", 1, "text-fallback", "warning"));
    }
  }
  return content;
}

function serializeDsh(ir: IR, layout: ReturnType<typeof targetLayout>): { bytes: Buffer; degradations: Degradation[] } {
  const events: Json[] = [];
  const degradations: Degradation[] = [];
  const createdAt = Date.parse(ir.session.createdAt) || Date.now();
  let seq = 0;
  let turn = 1;
  let step = 0;
  let stepOpen = false;
  let firstUserSeq: number | undefined;
  const callSeq = new Map<string, number>();
  const emit = (event: Json) => {
    events.push({ ...event, seq: seq++, time: event.time ?? createdAt });
  };
  events.push({ type: "session", version: 4, id: layout.nativeId, createdAt, cwd: layout.cwd, isSeeded: true, origin: "harnessbridge", delegationDepth: 0 });
  emit({ type: "turn/start", data: { turn } });
  const openStep = () => {
    if (stepOpen) return;
    step += 1;
    emit({ type: "step/start", data: { turn, step } });
    stepOpen = true;
  };
  const closeStep = () => {
    if (!stepOpen) return;
    emit({ type: "step/end", data: { turn, step } });
    stepOpen = false;
  };
  openStep();
  emit({
    type: "system/message",
    surfaceOp: "append",
    data: { turn, step, message: { id: randomUUID(), role: "system", content: [], source: { kind: "system-prompt" } } },
  });

  for (const entry of ir.entries) {
    if (entry.role === "user" && entry.blocks.every((block) => block.type === "tool_result")) {
      for (const block of entry.blocks) {
        if (block.type !== "tool_result") continue;
        const sourceSeq = callSeq.get(block.toolCallId);
        const resultContent = block.content.map((item) => (item.type === "text" ? { type: "text", text: item.text } : { type: "text", text: `[${item.type}]` }));
        emit({
          type: "tool/result",
          surfaceOp: "append",
          ...(sourceSeq !== undefined ? { sourceEventSeqs: [sourceSeq] } : {}),
          data: {
            turn,
            step,
            message: {
              id: randomUUID(),
              role: "tool",
              source: { kind: "tool", callId: block.toolCallId },
              toolCallId: block.toolCallId,
              content: [{ type: "tool-result", toolCallId: block.toolCallId, content: resultContent, isError: block.isError }],
            },
          },
        });
      }
      continue;
    }
    if (entry.role === "user") {
      firstUserSeq ??= seq;
      emit({
        type: "user/message",
        surfaceOp: "append",
        data: { id: randomUUID(), role: "user", content: nativeDshContent(entry.blocks, degradations), source: { kind: "user" } },
      });
      continue;
    }
    if (entry.role === "system") {
      emit({
        type: "system/message",
        surfaceOp: "append",
        data: { turn, step, message: { id: randomUUID(), role: "system", content: nativeDshContent(entry.blocks, degradations), source: { kind: "system-prompt" } } },
      });
      continue;
    }
    closeStep();
    openStep();
    const assistantContent = nativeDshContent(entry.blocks.filter((block) => block.type !== "tool_result"), degradations);
    emit({
      type: "assistant/message",
      surfaceOp: "append",
      data: {
        turn,
        step,
        message: { id: randomUUID(), role: "assistant", content: assistantContent, source: { kind: "model", provider: "harnessbridge", model: entry.model ?? ir.session.model ?? "migrated" } },
        ...(entry.usage
          ? {
              usage: {
                inputTokens: entry.usage.inputTokens ?? 0,
                outputTokens: entry.usage.outputTokens ?? 0,
                totalTokens: entry.usage.totalTokens ?? 0,
                cacheReadTokens: entry.usage.cachedInputTokens ?? 0,
              },
            }
          : {}),
        stream: [],
      },
    });
    for (const block of entry.blocks) {
      if (block.type !== "tool_call") continue;
      const eventSeq = seq;
      emit({ type: "tool/call", data: { turn, step, callId: block.id, name: block.name, arguments: typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {}) } });
      callSeq.set(block.id, eventSeq);
    }
  }
  closeStep();
  emit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  if (ir.session.title) {
    emit({ type: "session/title", data: { title: ir.session.title, messageSeqs: firstUserSeq !== undefined ? [firstUserSeq] : [], source: { kind: "fallback" } } });
  }
  for (const checkpoint of ir.checkpoints ?? []) {
    degradations.push(makeDegradation(`checkpoint:${checkpoint.id}`, "Checkpoint recorded in manifest; native replace range requires host-specific mapping", 1, "text-fallback", "warning", "compaction"));
  }
  const text = events.map((event) => JSON.stringify(event)).join("\n") + "\n";
  const compressed = layout.useZstd ? encodeZstd(text) : undefined;
  return { bytes: compressed ?? Buffer.from(text, "utf8"), degradations };
}

function buildManifest(plan: WritePlan, operationId: string, targetPath: string, hash: string, size: number, state: string, extra: Degradation[] = []) {
  const ir = plan.extensions?.ir as IR;
  return {
    schemaVersion: 1,
    id: `manifest-${operationId}`,
    operationId,
    adapter: { id: PLUGIN_ID, version: manifest.version },
    state,
    source: plan.source,
    target: plan.target,
    planHash: String(plan.extensions?.planHash ?? ""),
    sourceRevisionHash: plan.extensions?.sourceRevisionHash,
    targetPath: toPathRef(targetPath),
    content: { algorithm: "sha256", value: hash, size },
    entryCount: ir?.entries?.length ?? 0,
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
  const root = pathRefToNative((ref.metadata?.root ?? dshRoot(ctx)) as string | PathRef, ctx);
  const { filePath } = await resolveDshFile(ctx, ref, root, signal);
  const { bytes } = await readSourceFile(filePath, signal);
  const actualHash = sha256(bytes);
  const manifestFile = manifestPathFor(filePath);
  const stored = (await pathExists(manifestFile)) ? await readJsonFile<Json>(manifestFile, signal) : undefined;
  const parsed = parseDshFile(filePath, root, bytes);
  const expectedCwd = typeof ref.metadata?.cwd === "string" ? ref.metadata.cwd : ref.metadata?.cwd && typeof ref.metadata.cwd === "object" ? String((ref.metadata.cwd as PathRef).absolutePath ?? "") : undefined;
  const actualCwd = parsed.ir.session.cwd?.absolutePath;
  const expectedProjectId = ref.projectId ?? (typeof ref.metadata?.targetProjectId === "string" ? ref.metadata.targetProjectId : undefined);
  const storedProjectId = stored?.target?.projectId;
  const schemaVersion = Number(parsed.ir.extensions?.nativeSchemaVersion ?? 4);
  const checks = [
    { name: "readable-v4", ok: parsed.ir.entries.length >= 0, actual: parsed.ir.entries.length },
    { name: "content-sha256", ok: !stored?.content || stored.content.value === actualHash, expected: stored?.content?.value, actual: actualHash },
    { name: "entry-count", ok: !stored || stored.entryCount === parsed.ir.entries.length, expected: stored?.entryCount, actual: parsed.ir.entries.length },
    { name: "plan-hash", ok: !expected?.planHash || stored?.planHash === expected.planHash, expected: expected?.planHash ?? stored?.planHash, actual: stored?.planHash },
    { name: "source-revision", ok: !expected?.sourceRevisionHash || stored?.sourceRevisionHash === expected.sourceRevisionHash, expected: expected?.sourceRevisionHash ?? stored?.sourceRevisionHash, actual: stored?.sourceRevisionHash },
    { name: "workspace.bound", ok: !expectedCwd || Boolean(actualCwd && path.resolve(actualCwd) === path.resolve(expectedCwd)), expected: expectedCwd, actual: actualCwd },
    { name: "project-id", ok: !expectedProjectId || Boolean(storedProjectId && storedProjectId === expectedProjectId), expected: expectedProjectId, actual: storedProjectId },
    { name: "native-schema-version", ok: schemaVersion === 4, expected: 4, actual: schemaVersion },
  ];
  return { ok: checks.every((check) => check.ok), checks, degradations: parsed.ir.degradations, verifiedAt: new Date().toISOString(), target: ref, extensions: { actualHash, manifestPath: toPathRef(manifestFile) } };
}

interface DshSummaryCacheEntry {
  mtimeMs: number;
  size: number;
  summary: SessionPage["sessions"][number];
}

interface DshSummaryCache {
  version: 2;
  adapterVersion: string;
  root: string;
  workspaceFingerprint: string;
  entries: Record<string, DshSummaryCacheEntry>;
}

function summaryCachePath(root: string): string {
  return path.join(path.dirname(root), "cache", "harnessbridge-summary-cache.json");
}

async function loadSummaryCache(root: string): Promise<DshSummaryCache | undefined> {
  try {
    const value = await readJsonFile<DshSummaryCache>(summaryCachePath(root));
    if (
      value.version !== 2 ||
      value.adapterVersion !== manifest.version ||
      value.root !== root ||
      !value.entries ||
      typeof value.entries !== "object"
    ) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

async function saveSummaryCache(root: string, cache: DshSummaryCache): Promise<void> {
  try {
    await atomicWriteFile(summaryCachePath(root), JSON.stringify(cache), true);
  } catch {
    // Cache persistence is best-effort; a read-only DSH profile still works.
  }
}

async function workspaceFingerprint(root: string): Promise<string> {
  const registry = path.join(path.dirname(root), "storages", "workspace.json");
  const stat = await fs.stat(registry).catch(() => undefined);
  return stat ? `${stat.mtimeMs}:${stat.size}` : "missing";
}

async function loadNativeSessionTitles(root: string, nativeIds: Iterable<string>): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const requested = [...new Set([...nativeIds].filter((id) => typeof id === "string" && id.length > 0))];
  if (requested.length === 0) return titles;
  const directory = path.join(path.dirname(root), "storages", "session_projcache_archive_manager_v2", "sessions");
  const candidates = [...new Set(requested.flatMap((id) => {
    const normalized = id.replace(/^session-/, "");
    return [id, normalized, `session-${normalized}`].filter((value) => value.length > 0);
  }))];
  const records = await mapConcurrent(candidates, 8, async (sessionId) => {
    const fileName = `session_${createHash("sha256").update(sessionId, "utf8").digest("base64url")}.json`;
    try {
      const value = await readJsonFile<Json>(path.join(directory, fileName));
      const record = value.record as Json | undefined;
      const storedSessionId = String(record?.sessionId ?? "");
      const titleRow = (record?.rows as Json | undefined)?.title as Json | undefined;
      const title = String(titleRow?.val ?? "").trim();
      if (!storedSessionId || storedSessionId !== sessionId || !title || title === UNTITLED_SESSION) return undefined;
      return { sessionId, storedSessionId, title };
    } catch {
      return undefined;
    }
  });
  for (const record of records) {
    if (!record) continue;
    titles.set(record.sessionId, record.title);
    titles.set(record.storedSessionId, record.title);
    titles.set(record.storedSessionId.replace(/^session-/, ""), record.title);
  }
  return titles;
}

function applyNativeSessionTitle(summary: SessionPage["sessions"][number], titles: Map<string, string>): void {
  if (summary.title && summary.title !== UNTITLED_SESSION) return;
  const normalizedId = summary.nativeId.replace(/^session-/, "");
  const title = titles.get(normalizedId) ?? titles.get(summary.nativeId);
  if (title) summary.title = title;
}

function applyNativeSessionTitleToIr(ir: IR, titles: Map<string, string>): void {
  if (ir.session.title && ir.session.title !== UNTITLED_SESSION) return;
  const nativeId = ir.session.source.nativeId;
  const normalizedId = nativeId.replace(/^session-/, "");
  const title = titles.get(normalizedId) ?? titles.get(nativeId);
  if (title) ir.session.title = title;
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const root = dshRoot(ctx);
    const rootStat = await fs.stat(root).catch(() => undefined);
    const installed = Boolean(rootStat?.isDirectory());
    let readable = false;
    if (installed) {
      try {
        await fs.access(root, fsConstants.R_OK);
        readable = true;
      } catch {
        readable = false;
      }
    }
    const hasZstd = Boolean(zstdDecompress());
    let compressedSessions = false;
    if (installed && readable && !hasZstd) {
      const files = await walkFiles(root, (name) => SESSION_FILE_RE.test(name), operationSignal(ctx));
      compressedSessions = files.some((filePath) => /\.zstd$/i.test(filePath));
    }
    const healthy = installed && readable && (!compressedSessions || hasZstd);
    const limitations: string[] = [];
    if (!installed) limitations.push("DSH session storage root was not found");
    else if (!readable) limitations.push("DSH session storage root is not readable");
    if (!hasZstd) limitations.push(compressedSessions ? "zstd decoder unavailable; compressed sessions cannot be read" : "zstd decoder unavailable; compressed sessions will degrade to metadata-only");
    const version = await detectDshVersion(ctx);
    const executableName = path.basename(process.execPath);
    const executable = /deepseek.*harness|(?:^|[\\/])dsh(?:\.exe)?$/i.test(executableName) ? process.execPath : "dsh";
    return {
      installed,
      healthy,
      harnessId: "dsh",
      ...(version ? { version } : {}),
      executable,
      storageRoots: [toPathRef(root)],
      limitations,
      metadata: {
        name: "DeepSeek Harness",
        format: "session.v4.jsonl",
        compression: hasZstd ? ["none", "zstd"] : ["none"],
        sessionRoot: root,
        workspaceRegistry: path.join(path.dirname(root), "storages", "workspace.json"),
        ...(version ? { version } : {}),
      },
    };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    const root = dshRoot(ctx, query);
    const signal = operationSignal(ctx);
    const [workspaceState, files, cache, fingerprint] = await Promise.all([
      loadDshWorkspaceState(root),
      walkFiles(root, (name) => SESSION_FILE_RE.test(name), signal),
      loadSummaryCache(root),
      workspaceFingerprint(root),
    ]);
    const cacheValid = Boolean(cache && cache.workspaceFingerprint === fingerprint);
    const nextEntries: Record<string, DshSummaryCacheEntry> = {};
    const scanned = await mapConcurrent(files, 8, async (filePath) => {
      try {
        const stat = await fs.stat(filePath).catch(() => undefined);
        const cached = cacheValid ? cache?.entries[filePath] : undefined;
        const cacheHit = Boolean(cached && stat && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size);
        const summary = cacheHit && cached
          ? cached.summary
          : await summarizeDshFile(filePath, root, workspaceState, signal);
        const cacheEntry = stat
          ? cacheHit && cached
            ? cached
            : { mtimeMs: stat.mtimeMs, size: stat.size, summary }
          : undefined;
        return { filePath, summary, cacheEntry, cacheDirty: !cacheHit };
      } catch (error) {
        if (error instanceof AdapterError && error.code === "OPERATION_CANCELLED") throw error;
        const nativeId = safeId(sessionIdFromPath(filePath));
        const stat = await fs.stat(filePath).catch(() => undefined);
        const timestamp = isoFromUnknown(stat?.mtimeMs, new Date(0).toISOString());
        const projectRef = projectRefFromRecord({}, root, filePath, workspaceState);
        const fallbackSummary: SessionPage["sessions"][number] = {
          id: nativeId,
          nativeId,
          title: UNTITLED_SESSION,
          projectRef: { stableProjectKey: projectRef.stableProjectKey, name: projectRef.name },
          createdAt: timestamp,
          updatedAt: timestamp,
          lifecycle: workspaceState.archivedSessionIds.has(nativeId) ? "archived" : "active",
          sourcePresence: stat ? "present" : "missing",
          sessionKind: "main",
          path: { ...toPathRef(filePath), exists: Boolean(stat) },
          metadata: { root, projectId: projectRef.projectId ?? projectRef.stableProjectKey, degradation: String(error), degradationCode: error instanceof AdapterError ? error.code : undefined, migratable: false },
        };
        ctx.log?.warn("DSH session parsed with degradation", { filePath, error: String(error) });
        return {
          filePath,
          summary: fallbackSummary,
          cacheEntry: stat ? { mtimeMs: stat.mtimeMs, size: stat.size, summary: fallbackSummary } : undefined,
          cacheDirty: true,
        };
      }
    }, signal);
    const untitledIds = scanned
      .map((item) => item.summary)
      .filter((summary) => !summary.title || summary.title === UNTITLED_SESSION)
      .map((summary) => summary.nativeId);
    const nativeTitles = await loadNativeSessionTitles(root, untitledIds);
    let cacheDirty = !cacheValid;
    const summaries: SessionPage["sessions"] = [];
    for (const item of scanned) {
      const summary = item.summary;
      const previousTitle = summary.title;
      applyNativeSessionTitle(summary, nativeTitles);
      if (previousTitle !== summary.title) cacheDirty = true;
      if (item.cacheEntry) nextEntries[item.filePath] = item.cacheEntry;
      if (item.cacheDirty) cacheDirty = true;
      if (query?.search && !`${summary.title ?? ""} ${summary.nativeId} ${summary.projectRef?.name ?? ""} ${summary.model ?? ""}`.toLowerCase().includes(query.search.toLowerCase())) continue;
      if (query?.projectId && summary.projectRef?.stableProjectKey !== query.projectId && summary.metadata?.projectId !== query.projectId) continue;
      if (query?.since && Date.parse(summary.updatedAt ?? summary.createdAt) < Date.parse(query.since)) continue;
      if (query?.until && Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(query.until)) continue;
      if (query?.includeSubagents === false && summary.sessionKind === "subagent") continue;
      summaries.push(summary);
    }
    if (cacheValid && Object.keys(nextEntries).length !== Object.keys(cache?.entries ?? {}).length) cacheDirty = true;
    if (cacheDirty) {
      await saveSummaryCache(root, {
        version: 2,
        adapterVersion: manifest.version,
        root,
        workspaceFingerprint: fingerprint,
        entries: nextEntries,
      });
    }
    summaries.sort((a, b) => Date.parse(b.updatedAt ?? b.createdAt) - Date.parse(a.updatedAt ?? a.createdAt));
    const offset = query?.cursor ? Number(Buffer.from(query.cursor, "base64url").toString("utf8")) || 0 : 0;
    const limit = query?.limit ?? 100;
    return { sessions: summaries.slice(offset, offset + limit), nextCursor: offset + limit < summaries.length ? Buffer.from(String(offset + limit)).toString("base64url") : null, snapshotId: contentHash(summaries.map((summary) => summary.id)), total: summaries.length };
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    const signal = operationSignal(ctx);
    throwIfAborted(signal);
    const root = pathRefToNative((ref.metadata?.root ?? dshRoot(ctx)) as string | PathRef, ctx);
    const { filePath } = await resolveDshFile(ctx, ref, root, signal);
    const before = await fs.stat(filePath);
    const workspaceState = await loadDshWorkspaceState(root);
    try {
      throwIfAborted(signal);
      if (before.size > manifest.limits.maxSessionBytes) {
        throw new AdapterError("QUOTA_EXCEEDED", "DSH session exceeds adapter source-size limit");
      }
      const records: Json[] = [];
      const degradations: Degradation[] = [];
      const stats = { sourceBytes: 0, decompressedBytes: 0, fingerprint: undefined as string | undefined };
      for await (const record of iterateDshRecords(filePath, {
        stats,
        signal,
        onMalformed: (line, error) => {
          degradations.push(makeDegradation(`${filePath}:${line}`, "Malformed JSONL record", 1, "skip", "warning", undefined, {
            error: error instanceof Error ? error.message : String(error),
          }));
        },
      })) {
        records.push(record);
      }
      throwIfAborted(signal);
      const after = await fs.stat(filePath);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || stats.sourceBytes !== before.size) {
        throw new AdapterError("SOURCE_CHANGED", `Source changed while reading: ${filePath}`, {
          before: { size: before.size, mtime: before.mtimeMs },
          after: { size: after.size, mtime: after.mtimeMs },
        });
      }
      const { ir } = parseDshRecords(filePath, root, records, {
        fingerprint: stats.fingerprint ?? "",
        size: stats.sourceBytes,
        degradations,
      }, workspaceState);
      if (ir.session.title === UNTITLED_SESSION) {
        applyNativeSessionTitleToIr(ir, await loadNativeSessionTitles(root, [ir.session.source.nativeId]));
      }
      if (ir.session.source.sourceRevision) ir.session.source.sourceRevision.mtime = Number(after.mtimeMs);
      return { ir, degradations: ir.degradations, extensions: { filePath: toPathRef(filePath) } };
    } catch (error) {
      if (error instanceof AdapterError && ["UNSUPPORTED_FEATURE", "INVALID_NATIVE_FORMAT", "QUOTA_EXCEEDED"].includes(error.code)) {
        const degradation = makeDegradation(filePath, error.message, 1, "error", "error", error.code === "UNSUPPORTED_FEATURE" ? "compression.zstd" : "native_format", { code: error.code });
        const ir = placeholderIr(filePath, root, degradation, workspaceState);
        if (ir.session.title === UNTITLED_SESSION) {
          applyNativeSessionTitleToIr(ir, await loadNativeSessionTitles(root, [ir.session.source.nativeId]));
        }
        return { ir, degradations: [degradation], extensions: { filePath: toPathRef(filePath), degraded: true, migratable: false, degradationCode: error.code } };
      }
      throw error;
    }
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(operationSignal(ctx));
    IRSchema.parse(input.ir);
    assertDshMigratable(input.ir);
    const ir = input.ir;
    const options = input.options ?? {};
    const policy = (input.target.metadata?.policy ?? {}) as Json;
    const root = pathRefToNative((policy.root ?? input.target.metadata?.root ?? dshRoot(ctx)) as string | PathRef, ctx);
    const cwd = await resolveTargetCwd(ctx, ir, input.target, options, root);
    const layout = targetLayout(ctx, ir, input.target, cwd);
    const targetProjectId = options.targetProjectId ?? input.target.projectId;
    const extraDegradations: Degradation[] = [];
    if ((input.target.metadata?.policy as Json)?.compression === "zstd" && !layout.useZstd) {
      extraDegradations.push(makeDegradation("target:compression", "zstd encoder unavailable; writing plain V4 JSONL", 1, "text-fallback", "warning", "compression.zstd"));
    }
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
        compression: layout.useZstd ? "zstd" : "none",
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
      losses: [...ir.degradations, ...extraDegradations].map((degradation) => ({ path: degradation.path, field: degradation.capability ?? "native", status: degradation.severity === "error" ? "degraded" : "transformed", reason: degradation.message, sourceCapability: degradation.capability as any })),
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
        compression: layout.useZstd ? "zstd" : "none",
        targetProjectId,
        targetPathExplicit: Boolean(options.targetPath?.trim()),
        options,
        planDegradations: extraDegradations,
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
    await assertSourceUnchanged(plan, signal);
    const ext = plan.extensions ?? {};
    if (ext.ir) assertDshMigratable(ext.ir as IR);
    const targetPath = String(ext.targetPath ?? "");
    if (!targetPath) throw new AdapterError("INVALID_PLAN", "DSH write plan is missing targetPath");
    const manifestPath = String(ext.manifestPath ?? manifestPathFor(targetPath));
    const targetRoot = String(ext.targetRoot ?? dshRoot(ctx));
    const journalPath = journalPathFor(targetRoot, options.operationId);
    if (await pathExists(journalPath)) {
      const existing = await readJsonFile<Json>(journalPath, signal);
      if (existing.idempotencyKey === options.idempotencyKey) {
        if (existing.planHash !== options.planHash) throw new AdapterError("SOURCE_CHANGED", "Idempotency key reused with a different plan hash");
        return { operationId: options.operationId, journalToken: journalPath, state: existing.state, target: plan.target, createdAt: existing.createdAt };
      }
      throw new AdapterError("TARGET_WRITE_CONFLICT", "Operation id already exists with a different idempotency key");
    }
    if ((await pathExists(targetPath)) && (ext.options as Json)?.conflictPolicy !== "overwrite") throw new AdapterError("TARGET_WRITE_CONFLICT", `Target already exists: ${targetPath}`);
    await fs.mkdir(String(ext.cwd), { recursive: true });
    throwIfAborted(signal);
    const serialized = serializeDsh(ext.ir as IR, { cwd: String(ext.cwd), nativeId: String(ext.nativeId), useZstd: ext.compression === "zstd" } as ReturnType<typeof targetLayout>);
    const staged = await atomicStage(targetPath, serialized.bytes, signal);
    let stagedManifest: Awaited<ReturnType<typeof atomicStage>> | undefined;
    try {
      const allDegradations = [...((ext.planDegradations as Degradation[] | undefined) ?? []), ...serialized.degradations];
      const manifestValue = buildManifest(plan, options.operationId, targetPath, staged.sha256, staged.size, "STAGED", allDegradations);
      stagedManifest = await atomicStage(manifestPath, JSON.stringify(manifestValue, null, 2) + "\n", signal);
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
        writeDegradations: allDegradations,
      }, false, signal);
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
    if (options?.planHash && options.planHash !== journal.planHash) throw new AdapterError("SOURCE_CHANGED", "planHash does not match staged write", { expected: journal.planHash, actual: options.planHash });
    if (journal.state === "COMMITTED") return journal.result as WriteResult;
    if (journal.state !== "STAGED") throw new AdapterError("TARGET_WRITE_CONFLICT", `Operation is not staged: ${journal.state}`);
    const targetPath = String(journal.targetPath);
    const manifestPath = String(journal.manifestPath);
    const overwrite = (journal.plan.extensions?.options as Json)?.conflictPolicy === "overwrite";
    const targetExisted = await pathExists(targetPath);
    const manifestExisted = await pathExists(manifestPath);
    if (targetExisted && !overwrite) throw new AdapterError("TARGET_WRITE_CONFLICT", `Target already exists: ${targetPath}`);
    const committedAt = new Date().toISOString();
    const manifestValue = buildManifest(journal.plan, operation.operationId, targetPath, journal.stagedSha256, journal.stagedSize, "COMMITTED", journal.writeDegradations ?? []);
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
      const verification = await verifyTarget(ctx, journal.plan.target, { planHash: journal.planHash, sourceRevisionHash: journal.plan.extensions?.sourceRevisionHash }, signal);
      if (!verification.ok) throw new AdapterError("VERIFICATION_FAILED", "DSH target verification failed", { checks: verification.checks });
      const result: WriteResult = { operationId: operation.operationId, state: "COMMITTED", target: journal.plan.target, manifestId: `manifest-${operation.operationId}`, committedAt, verification };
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
      const root = pathRefToNative((ref.metadata?.root ?? dshRoot(ctx)) as string | PathRef, ctx);
      const { filePath } = await resolveDshFile(ctx, ref, root, operationSignal(ctx));
      const { bytes } = await readSourceFile(filePath, operationSignal(ctx));
      const { ir } = parseDshFile(filePath, root, bytes);
      const content = ir.entries.map((entry) => `## ${entry.role}\n${entry.blocks.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n")}`).join("\n\n");
      return { mode: "handoff", pluginId: PLUGIN_ID, nativeId, handoff: { content }, dryRun: options.dryRun };
    }
    const cwdValue = ref.metadata?.cwd;
    const cwd = typeof cwdValue === "string" ? toPathRef(cwdValue) : (cwdValue as PathRef | undefined);
    return { mode: "native", pluginId: PLUGIN_ID, nativeId, command: { executableId: "dsh", argv: ["resume", String(nativeId ?? "")], cwd, env: {} }, dryRun: options?.dryRun };
  },
});

export default adapter;
