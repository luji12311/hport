import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import { hashCanonical } from "@harnessbridge/protocol";
import type {
  Degradation,
  IREntry,
  IR,
  PathRef,
  PlanWriteInput,
  SessionRef,
  WritePlan,
} from "@harnessbridge/protocol";
import {
  getEnv,
  getHome,
  isPathInside,
  makeDegradation,
  normalizeTitle,
  pathRefToNative,
  readSourceFile,
  sha256Bytes,
  throwIfAborted,
  timestampMs,
  toPathRef,
  type Json,
} from "./common.js";
import { discoverPiRoot } from "./discovery.js";
import { parsePiSession, type ParsedPiSession } from "./parser.js";

export interface PiWriteLayout {
  root: string;
  targetDir: string;
  targetPath: string;
  manifestPath: string;
  nativeId: string;
  cwd: string;
  title: string;
  sourceFilePath: string;
}

export interface SerializedPiSession {
  text: string;
  targetRecordCount: number;
  targetEntryCount: number;
  messageCount: number;
  degradations: Degradation[];
  parsed: ParsedPiSession;
}

export interface PiWriteCounts {
  sourceEntryCount: number;
  targetRecordCount: number;
  targetEntryCount: number;
  parsedEntryCount: number;
}

const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function nativePathValue(value: unknown, ctx?: any): string | undefined {
  if (typeof value === "string" && value.trim()) return pathRefToNative(value, ctx);
  if (value && typeof value === "object" && typeof (value as PathRef).absolutePath === "string") {
    return pathRefToNative(value as PathRef, ctx);
  }
  return undefined;
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function encodePiCwd(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function assertPiSessionId(value: string): void {
  if (!SESSION_ID_RE.test(value)) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Pi target session id is invalid", {
      details: {
        nativeId: value,
        rule: "non-empty; alphanumeric, '-', '_' or '.'; starts and ends with an alphanumeric character",
      },
    });
  }
}

export async function resolvePiWriteLayout(
  ctx: any,
  ir: IR,
  target: SessionRef,
  options?: PlanWriteInput["options"],
): Promise<PiWriteLayout> {
  const policy = (target.metadata?.policy ?? {}) as Json;
  const rootOverride = nativePathValue(policy.root ?? target.metadata?.root, ctx);
  const root = await discoverPiRoot(ctx, rootOverride);
  const cwd =
    options?.targetPath?.trim() ||
    nativePathValue(target.metadata?.cwd, ctx) ||
    ir.session.cwd?.absolutePath ||
    ir.session.projectRef?.rootPath?.absolutePath ||
    process.cwd();
  const nativeId = target.nativeId?.trim() || randomUUID();
  assertPiSessionId(nativeId);
  const title = normalizeTitle(ir.session.title ?? nativeId);
  const sourceFilePath =
    (typeof ir.session.source.locator.filePath === "string" ? ir.session.source.locator.filePath : undefined) ||
    (typeof ir.session.source.locator.path === "string" ? ir.session.source.locator.path : undefined);
  if (!sourceFilePath) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Pi write source has no readable session file path", {
      details: { nativeId: ir.session.source.nativeId },
    });
  }

  const env = getEnv(ctx);
  const agentDir = path.resolve(env.PI_CODING_AGENT_DIR?.trim() || path.join(getHome(ctx), ".pi", "agent"));
  const defaultSessionRoot = path.join(agentDir, "sessions");
  const targetDir = samePath(root.root, defaultSessionRoot)
    ? path.join(root.root, encodePiCwd(cwd))
    : root.root;
  const fileTimestamp = ir.session.createdAt.replace(/[:.]/g, "-");
  const targetPath = path.join(targetDir, `${fileTimestamp}_${nativeId}.jsonl`);
  const manifestPath = `${targetPath}.harnessbridge.manifest.json`;
  if (!isPathInside(root.root, targetPath) || !isPathInside(root.root, manifestPath)) {
    throw new PluginError(DomainCode.PERMISSION_DENIED, "Pi write path escapes the resolved session root", {
      details: { root: root.root, targetPath, manifestPath },
    });
  }
  return {
    root: root.root,
    targetDir,
    targetPath,
    manifestPath,
    nativeId,
    cwd,
    title,
    sourceFilePath: path.resolve(sourceFilePath),
  };
}

function usageForPi(entry: IREntry): Json {
  const usage = entry.usage;
  const extensions = (usage?.extensions ?? {}) as Json;
  const cost = (extensions.cost ?? {}) as Json;
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const cacheRead = usage?.cachedInputTokens ?? 0;
  const cacheWrite = typeof extensions.cacheWrite === "number" ? extensions.cacheWrite : 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(typeof usage?.reasoningTokens === "number" ? { reasoning: usage.reasoningTokens } : {}),
    totalTokens: usage?.totalTokens ?? input + output + cacheRead + cacheWrite,
    cost: {
      input: typeof cost.input === "number" ? cost.input : 0,
      output: typeof cost.output === "number" ? cost.output : 0,
      cacheRead: typeof cost.cacheRead === "number" ? cost.cacheRead : 0,
      cacheWrite: typeof cost.cacheWrite === "number" ? cost.cacheWrite : 0,
      total: typeof cost.total === "number" ? cost.total : 0,
    },
  };
}

function stopReasonForPi(entry: IREntry, hasToolCall: boolean): string {
  const value = entry.stopReason?.trim();
  if (value && ["stop", "length", "toolUse", "error", "aborted", "deferred"].includes(value)) return value;
  if (value === "pending") return "stop";
  return hasToolCall ? "toolUse" : "stop";
}

export function serializePiSession(ir: IR, layout: PiWriteLayout): SerializedPiSession {
  const records: Json[] = [];
  const degradations: Degradation[] = [];
  const assets = new Map(ir.assets.map((asset) => [asset.id, asset]));
  const toolNames = new Map<string, string>();
  const usedIds = new Set<string>();
  const idSeed = hashCanonical({
    nativeId: layout.nativeId,
    sourceNativeId: ir.session.source.nativeId,
    entryIds: ir.entries.map((entry) => entry.id),
  });
  const baseMs = timestampMs(ir.session.createdAt) ?? Date.now();
  let parentId: string | null = null;
  let messageCount = 0;

  function nextId(index: number): string {
    const base = createHash("sha256").update(`${idSeed}:${index}`).digest("hex").slice(0, 8);
    let id = base;
    let suffix = 1;
    while (usedIds.has(id)) {
      id = `${base}${suffix.toString(16).padStart(2, "0")}`.slice(0, 8);
      suffix += 1;
    }
    usedIds.add(id);
    return id;
  }

  function appendEntry(entry: Json, timestamp: number): string {
    const id = nextId(records.length);
    records.push({ ...entry, id, parentId, timestamp: new Date(timestamp).toISOString() });
    parentId = id;
    return id;
  }

  function unknownText(block: Json, entryId: string): string {
    const originalType = typeof block.originalType === "string" ? block.originalType : "unknown";
    const data = block.data;
    const detail = typeof data === "string" ? data : data === undefined ? "" : JSON.stringify(data);
    degradations.push(makeDegradation(
      `write:${entryId}:${originalType}`,
      `Pi native write preserved unsupported block as text: ${originalType}`,
      1,
      "text-fallback",
      "warning",
      "write",
    ));
    return detail ? `[${originalType}] ${detail}` : `[${originalType}]`;
  }

  function contentForPi(blocks: IREntry["blocks"], role: IREntry["role"], entryId: string): Json[] {
    const content: Json[] = [];
    for (const block of blocks) {
      if (block.type === "text") {
        content.push({ type: "text", text: block.text });
      } else if (block.type === "reasoning") {
        content.push({
          type: "thinking",
          thinking: block.text ?? "",
          ...(block.signature || block.encrypted ? { thinkingSignature: block.signature ?? block.encrypted } : {}),
          ...(block.visibility === "redacted" ? { redacted: true } : {}),
        });
      } else if (block.type === "tool_call") {
        toolNames.set(block.id, block.name);
        content.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.arguments ?? {} });
      } else if (block.type === "image") {
        const asset = assets.get(block.assetId);
        if (asset?.storage.mode === "inline") {
          content.push({ type: "image", data: asset.storage.inlineBase64, mimeType: asset.mediaType });
        } else {
          content.push({ type: "text", text: `[image: ${block.assetId}]` });
          degradations.push(makeDegradation(
            `write:${entryId}:${block.assetId}`,
            "Pi native write preserved a missing image as a text placeholder.",
            1,
            "placeholder",
            "warning",
            "images.inline",
          ));
        }
      } else if (block.type === "artifact") {
        content.push({ type: "text", text: `[artifact: ${block.assetId}]` });
        degradations.push(makeDegradation(
          `write:${entryId}:${block.assetId}`,
          "Pi native write preserved an artifact as a text reference.",
          1,
          "placeholder",
          "warning",
          "artifacts",
        ));
      } else {
        content.push({ type: "text", text: unknownText(block as Json, entryId) });
      }
    }
    if (role === "assistant") {
      return content.filter((block) => block.type === "text" || block.type === "thinking" || block.type === "toolCall");
    }
    if (role === "system") {
      return content.filter((block) => block.type === "text");
    }
    return content.filter((block) => block.type === "text" || block.type === "image");
  }

  function textOrBlocks(content: Json[]): string | Json[] {
    if (content.length > 0 && content.every((block) => block.type === "text")) {
      return content.map((block) => String(block.text)).join("\n");
    }
    return content;
  }

  function appendMessageEntry(entry: IREntry, timestamp: number, blocks: IREntry["blocks"], index: number): void {
    const content = contentForPi(blocks, entry.role, entry.id);
    if (entry.role === "assistant") {
      const hasToolCall = content.some((block) => block.type === "toolCall");
      appendEntry({
        type: "message",
        message: {
          role: "assistant",
          content,
          api: typeof ir.extensions?.piApi === "string" ? ir.extensions.piApi : "openai-completions",
          provider: typeof ir.extensions?.piProvider === "string" ? ir.extensions.piProvider : "harnessbridge",
          model: entry.model ?? ir.session.model ?? "migrated",
          usage: usageForPi(entry),
          stopReason: stopReasonForPi(entry, hasToolCall),
          timestamp,
        },
      }, timestamp);
      messageCount += 1;
      return;
    }
    if (entry.role === "system") {
      appendEntry({
        type: "message",
        message: { role: "system", content: textOrBlocks(content), timestamp },
      }, timestamp);
      messageCount += 1;
      return;
    }
    appendEntry({
      type: "message",
      message: { role: "user", content: textOrBlocks(content), timestamp },
    }, timestamp);
    messageCount += 1;
    void index;
  }

  records.push({
    type: "session",
    version: 3,
    id: layout.nativeId,
    timestamp: new Date(baseMs).toISOString(),
    cwd: layout.cwd,
  });

  ir.entries.forEach((entry, index) => {
    const timestamp = timestampMs(entry.createdAt) ?? baseMs + index;
    const toolResults = entry.blocks.filter((block) => block.type === "tool_result");
    if (toolResults.length > 0) {
      for (const block of toolResults) {
        if (block.type !== "tool_result") continue;
        const content = contentForPi(block.content as IREntry["blocks"], "user", entry.id);
        appendEntry({
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: block.toolCallId,
            toolName: toolNames.get(block.toolCallId) ?? "tool",
            content,
            isError: block.isError,
            timestamp,
          },
        }, timestamp);
        messageCount += 1;
      }
      const remaining = entry.blocks.filter((block) => block.type !== "tool_result");
      if (remaining.length > 0) appendMessageEntry(entry, timestamp, remaining, index);
      return;
    }
    appendMessageEntry(entry, timestamp, entry.blocks, index);
  });

  appendEntry({
    type: "session_info",
    name: layout.title,
  }, baseMs + ir.entries.length + 1);

  const text = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const parsed = parsePiSession(layout.targetPath, Buffer.from(text, "utf8"));
  if (parsed.summary.nativeId !== layout.nativeId || parsed.summary.title !== layout.title) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Serialized Pi session failed schema/title readback", {
      details: { expectedId: layout.nativeId, actualId: parsed.summary.nativeId, expectedTitle: layout.title, actualTitle: parsed.summary.title },
    });
  }
  if (parsed.entries.length !== records.length - 1) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Serialized Pi session entry count changed during readback", {
      details: { expected: records.length - 1, actual: parsed.entries.length },
    });
  }
  return {
    text,
    targetRecordCount: records.length,
    targetEntryCount: records.length - 1,
    messageCount,
    degradations,
    parsed,
  };
}

export function computePiPlanHash(plan: WritePlan): string {
  const extensions = { ...(plan.extensions ?? {}) };
  delete extensions.planHash;
  return hashCanonical({ ...plan, extensions });
}

export function assertPiPlanHash(plan: WritePlan, expected: string): void {
  const adapterHash = plan.extensions?.adapterPlanHash;
  if (typeof adapterHash === "string" && expected === plan.extensions?.planHash) return;
  const actual = computePiPlanHash(plan);
  if (actual !== expected) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "Pi write plan hash mismatch", {
      details: { expected, actual },
    });
  }
}

export async function assertPiSourceUnchanged(plan: WritePlan, maxBytes: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const sourceFilePath = String(plan.extensions?.sourceFilePath ?? "");
  const expected = String(plan.extensions?.sourceRevisionHash ?? "");
  if (!sourceFilePath || !expected) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Pi write plan is missing source path or fingerprint");
  }
  const source = await readSourceFile(sourceFilePath, maxBytes, signal);
  const actual = sha256Bytes(source.bytes);
  if (actual !== expected) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "Pi source session changed after planning", {
      details: { sourceFilePath, expected, actual },
    });
  }
}

export async function atomicStage(
  finalPath: string,
  data: string | Buffer,
  signal?: AbortSignal,
): Promise<{ tempPath: string; sha256: string; size: number }> {
  throwIfAborted(signal);
  await fs.mkdir(path.dirname(finalPath), { recursive: true });
  const tempPath = path.join(path.dirname(finalPath), `.${path.basename(finalPath)}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await fs.open(tempPath, "wx");
  try {
    await handle.writeFile(data);
    await handle.sync().catch((error) => { if ((error as NodeJS.ErrnoException).code !== "ERR_ACCESS_DENIED" && !/fsync API is disabled/i.test(String(error))) throw error; });
    throwIfAborted(signal);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  return { tempPath, sha256: sha256Bytes(bytes), size: bytes.length };
}

export async function assertFileHash(
  filePath: string,
  expectedHash: string,
  expectedSize: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Pi staged artifact is not a file: ${filePath}`);
  }
  if (expectedSize !== undefined && stat.size !== expectedSize) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Pi staged artifact size changed: ${filePath}`, {
      details: { expected: expectedSize, actual: stat.size },
    });
  }
  const bytes = await fs.readFile(filePath);
  throwIfAborted(signal);
  const actual = sha256Bytes(bytes);
  if (actual !== expectedHash) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Pi staged artifact hash changed: ${filePath}`, {
      details: { expected: expectedHash, actual },
    });
  }
}

export async function readJsonFile<T = Json>(filePath: string, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  const text = await fs.readFile(filePath, "utf8");
  throwIfAborted(signal);
  return JSON.parse(text) as T;
}

export async function writeJsonAtomic(filePath: string, value: unknown, signal?: AbortSignal): Promise<void> {
  const staged = await atomicStage(filePath, `${JSON.stringify(value, null, 2)}\n`, signal);
  try {
    throwIfAborted(signal);
    await fs.rename(staged.tempPath, filePath);
  } catch (error) {
    await fs.rm(staged.tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function removeFileIfExists(filePath: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await fs.rm(filePath, { force: true });
}

export function buildPiManifest(input: {
  operationId: string;
  plan: WritePlan;
  layout: PiWriteLayout;
  sha256: string;
  size: number;
  state: "STAGED" | "COMMITTED";
  counts: PiWriteCounts;
  degradations: Degradation[];
  createdAt: string;
}): Json {
  return {
    schemaVersion: 1,
    id: `manifest-${input.operationId}`,
    operationId: input.operationId,
    pluginId: input.plan.target.pluginId,
    state: input.state,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    planHash: input.plan.extensions?.planHash,
    source: {
      nativeId: input.plan.source.nativeId,
      path: input.plan.source.path,
      sha256: input.plan.extensions?.sourceRevisionHash,
    },
    target: {
      nativeId: input.layout.nativeId,
      path: toPathRef(input.layout.targetPath),
      root: toPathRef(input.layout.root),
      cwd: toPathRef(input.layout.cwd),
      title: input.layout.title,
    },
    artifact: {
      path: toPathRef(input.layout.targetPath),
      sha256: input.sha256,
      size: input.size,
      format: "pi-session-jsonl-v3",
    },
    counts: input.counts,
    degradations: input.degradations,
    atomicPublish: {
      strategy: "same-directory-temp-fsync-rename",
      rollback: "delete-new-session-and-manifest",
    },
  };
}

export async function rollbackPiJournal(journalPath: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const journal = await readJsonFile<Json>(journalPath, signal);
  if (journal.state === "ROLLED_BACK") return;
  if (journal.state === "COMMITTED" && journal.targetExisted === true) {
    throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "Pi rollback refuses to remove a pre-existing target without a backup");
  }
  if (journal.targetExisted === false || journal.state === "COMMIT_UNKNOWN" || journal.state === "COMMITTED") {
    await removeFileIfExists(String(journal.targetPath), signal);
  }
  if (journal.manifestExisted === false || journal.state === "COMMIT_UNKNOWN" || journal.state === "COMMITTED") {
    await removeFileIfExists(String(journal.manifestPath), signal);
  }
  for (const key of ["stagedPath", "stagedManifestPath", "finalManifestPath"]) {
    if (typeof journal[key] === "string" && journal[key]) await removeFileIfExists(String(journal[key]), signal);
  }
  journal.state = "ROLLED_BACK";
  journal.rolledBackAt = new Date().toISOString();
  journal.updatedAt = journal.rolledBackAt;
  await writeJsonAtomic(journalPath, journal, signal);
}

export function piCounts(ir: IR, serialized: SerializedPiSession): PiWriteCounts {
  return {
    sourceEntryCount: ir.entries.length,
    targetRecordCount: serialized.targetRecordCount,
    targetEntryCount: serialized.targetEntryCount,
    parsedEntryCount: serialized.parsed.entries.length,
  };
}
