import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import { hashCanonical } from "@harnessbridge/protocol";
import type {
  Asset,
  Block,
  Degradation,
  IREntry,
  IR,
  PathRef,
  PlanWriteInput,
  SessionRef,
  WritePlan,
} from "@harnessbridge/protocol";
import {
  isPathInside,
  makeDegradation,
  nativePathValue,
  normalizeTitle,
  readSourceFile,
  sha256Bytes,
  throwIfAborted,
  toPathRef,
  type Json,
} from "./common.js";
import { discoverContinueRoot } from "./discovery.js";
import {
  buildContinueIR,
  parseContinueIndex,
  parseContinueSession,
  type ContinueHistoryItem,
  type ContinueIndexEntry,
  type ContinueSession,
} from "./parser.js";

export interface ContinueWriteLayout {
  globalDir: string;
  sessionRoot: string;
  targetPath: string;
  indexPath: string;
  manifestPath: string;
  nativeId: string;
  cwd: string;
  title: string;
  sourceFilePath: string;
  dateCreated: string;
}

export interface ContinueIndexBaseline {
  existed: boolean;
  sha256: string;
  size: number;
  bytes?: Buffer;
}

export interface ContinueWriteCounts {
  sourceEntryCount: number;
  targetRecordCount: number;
  targetEntryCount: number;
  parsedEntryCount: number;
  assistantMessageCount: number;
}

export interface SerializedContinueSession {
  session: ContinueSession;
  text: string;
  indexText: string;
  indexEntry: ContinueIndexEntry;
  targetRecordCount: number;
  targetEntryCount: number;
  assistantMessageCount: number;
  degradations: Degradation[];
  parsedEntryCount: number;
}

const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const ABSENT_HASH = sha256Bytes("continue-index-absent-v1");

export function assertContinueSessionId(value: string): void {
  if (!SESSION_ID_RE.test(value)) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Continue target session id is invalid", {
      details: { nativeId: value, rule: "non-empty; alphanumeric, '-', '_' or '.'; starts and ends with an alphanumeric character" },
    });
  }
}

export function assertOperationId(value: string): void {
  if (!SESSION_ID_RE.test(value)) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Continue operation id is invalid", { details: { operationId: value } });
  }
}

export async function resolveContinueWriteLayout(
  ctx: any,
  ir: IR,
  target: SessionRef,
  options?: PlanWriteInput["options"],
): Promise<ContinueWriteLayout> {
  if (options?.conflictPolicy && !["skip", "fork"].includes(options.conflictPolicy)) {
    throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Continue native write is create-only; overwrite and append policies are unavailable");
  }
  const policy = (target.metadata?.policy ?? {}) as Json;
  const rootOverride = nativePathValue(policy.root ?? policy.globalDir ?? target.metadata?.root, ctx);
  const root = await discoverContinueRoot(ctx, rootOverride);
  const sessionOverride = nativePathValue(target.metadata?.sessionRoot, ctx);
  const sessionRoot = sessionOverride ? path.resolve(sessionOverride) : root.sessionRoot;
  if (!isPathInside(root.globalDir, sessionRoot)) {
    throw new PluginError(DomainCode.PERMISSION_DENIED, "Continue session root escapes the resolved global root", {
      details: { globalDir: root.globalDir, sessionRoot },
    });
  }
  const nativeId = target.nativeId?.trim() || randomUUID();
  assertContinueSessionId(nativeId);
  const cwd =
    nativePathValue(target.metadata?.cwd, ctx) ||
    nativePathValue(target.metadata?.workspaceDirectory, ctx) ||
    ir.session.cwd?.absolutePath ||
    ir.session.projectRef?.rootPath?.absolutePath ||
    "";
  const title = normalizeTitle(ir.session.title ?? nativeId);
  const sourceFilePath =
    (typeof ir.session.source.locator.filePath === "string" ? ir.session.source.locator.filePath : undefined) ||
    (typeof ir.session.source.locator.path === "string" ? ir.session.source.locator.path : undefined);
  if (!sourceFilePath) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Continue write source has no readable session file path", {
      details: { nativeId: ir.session.source.nativeId },
    });
  }
  const targetPath = path.join(sessionRoot, `${nativeId}.json`);
  const indexPath = path.join(sessionRoot, "sessions.json");
  const manifestPath = path.join(root.globalDir, ".harnessbridge", "manifests", `${nativeId}.json`);
  for (const candidate of [targetPath, indexPath, manifestPath]) {
    if (!isPathInside(root.globalDir, candidate)) {
      throw new PluginError(DomainCode.PERMISSION_DENIED, "Continue write path escapes the resolved global root", {
        details: { globalDir: root.globalDir, candidate },
      });
    }
  }
  return {
    globalDir: root.globalDir,
    sessionRoot,
    targetPath,
    indexPath,
    manifestPath,
    nativeId,
    cwd,
    title,
    sourceFilePath: path.resolve(sourceFilePath),
    dateCreated: String(Date.now()),
  };
}

export async function readContinueIndexBaseline(indexPath: string, signal?: AbortSignal): Promise<{ baseline: ContinueIndexBaseline; entries: ContinueIndexEntry[] }> {
  throwIfAborted(signal);
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(indexPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { baseline: { existed: false, sha256: ABSENT_HASH, size: 0 }, entries: [] };
    }
    throw error;
  }
  throwIfAborted(signal);
  const entries = parseContinueIndex(bytes, indexPath);
  return {
    baseline: { existed: true, sha256: sha256Bytes(bytes), size: bytes.length, bytes },
    entries,
  };
}

function nativeExtras(item: unknown): Json {
  if (!item || typeof item !== "object" || Array.isArray(item)) return {};
  const source = item as Json;
  const extras: Json = {};
  for (const key of ["modifiers", "promptLogs", "isGatheringContext", "reasoning", "appliedRules", "conversationSummary"]) {
    if (source[key] !== undefined) extras[key] = JSON.parse(JSON.stringify(source[key]));
  }
  if (Array.isArray(source.contextItems)) extras.contextItems = JSON.parse(JSON.stringify(source.contextItems));
  return extras;
}

function assetForBlock(block: Extract<Block, { type: "image" }>, assets: Map<string, Asset>, degradations: Degradation[], entryId: string): Asset | undefined {
  const asset = assets.get(block.assetId);
  if (!asset) {
    degradations.push(makeDegradation(
      `write:${entryId}:${block.assetId}`,
      "Continue write preserved a missing image as a text placeholder.",
      1,
      "placeholder",
      "warning",
      "images.inline",
    ));
  }
  return asset;
}

function contentForBlocks(blocks: Block[], assets: Map<string, Asset>, degradations: Degradation[], entryId: string): string | Json[] {
  const parts: Json[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      const asset = assetForBlock(block, assets, degradations, entryId);
      if (asset?.storage.mode === "inline") {
        parts.push({ type: "imageUrl", imageUrl: { url: `data:${asset.mediaType};base64,${asset.storage.inlineBase64}` } });
      } else {
        parts.push({ type: "text", text: `[image: ${block.assetId}]` });
      }
    } else if (block.type === "artifact") {
      parts.push({ type: "text", text: `[artifact: ${block.assetId}]` });
      degradations.push(makeDegradation(
        `write:${entryId}:${block.assetId}`,
        "Continue write preserved an artifact as a text reference.",
        1,
        "placeholder",
        "warning",
        "artifacts",
      ));
    } else if (block.type === "unknown") {
      const detail = typeof block.data === "string" ? block.data : JSON.stringify(block.data);
      parts.push({ type: "text", text: `[${block.originalType}] ${detail ?? ""}` });
      degradations.push(makeDegradation(
        `write:${entryId}:${block.originalType}`,
        `Continue write preserved unsupported block as text: ${block.originalType}`,
        1,
        "text-fallback",
        "warning",
        "write",
      ));
    }
  }
  if (parts.every((part) => part.type === "text")) return parts.map((part) => String(part.text)).join("\n");
  return parts;
}

function toolResultText(block: Extract<Block, { type: "tool_result" }>): string {
  return block.content.map((part) => {
    if (part.type === "text") return part.text;
    if (part.type === "image") return `[image: ${part.assetId}]`;
    return `[${part.originalType}] ${typeof part.data === "string" ? part.data : JSON.stringify(part.data)}`;
  }).join("\n");
}

function usageForContinue(entry: IREntry): Json | undefined {
  const usage = entry.usage;
  if (!usage) return undefined;
  const extensions = (usage.extensions ?? {}) as Json;
  const value: Json = {
    completionTokens: usage.outputTokens ?? 0,
    promptTokens: usage.inputTokens ?? 0,
  };
  const promptTokensDetails: Json = {};
  if (typeof usage.cachedInputTokens === "number") promptTokensDetails.cachedTokens = usage.cachedInputTokens;
  if (typeof extensions.cacheWrite === "number") promptTokensDetails.cacheWriteTokens = extensions.cacheWrite;
  if (Object.keys(promptTokensDetails).length > 0) value.promptTokensDetails = promptTokensDetails;
  const completionTokensDetails: Json = {};
  if (typeof usage.reasoningTokens === "number") completionTokensDetails.reasoningTokens = usage.reasoningTokens;
  if (Object.keys(completionTokensDetails).length > 0) value.completionTokensDetails = completionTokensDetails;
  return value;
}

function aggregateUsage(ir: IR): Json | undefined {
  const explicit = ir.extensions?.continueSessionUsage;
  if (explicit && typeof explicit === "object" && !Array.isArray(explicit)) return JSON.parse(JSON.stringify(explicit));
  const withUsage = ir.entries.filter((entry) => entry.usage);
  if (withUsage.length === 0) return undefined;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let totalCost = 0;
  for (const entry of withUsage) {
    const usage = entry.usage!;
    const extensions = (usage.extensions ?? {}) as Json;
    promptTokens += usage.inputTokens ?? 0;
    completionTokens += usage.outputTokens ?? 0;
    cachedTokens += usage.cachedInputTokens ?? 0;
    cacheWriteTokens += typeof extensions.cacheWrite === "number" ? extensions.cacheWrite : 0;
    reasoningTokens += usage.reasoningTokens ?? 0;
    const cost = extensions.cost as Json | undefined;
    if (cost && typeof cost.total === "number") totalCost += cost.total;
  }
  return {
    totalCost,
    promptTokens,
    completionTokens,
    promptTokensDetails: { cachedTokens, cacheWriteTokens },
    completionTokensDetails: { reasoningTokens },
  };
}

export function serializeContinueSession(ir: IR, layout: ContinueWriteLayout, indexEntries: ContinueIndexEntry[]): SerializedContinueSession {
  const degradations: Degradation[] = [];
  const assets = new Map(ir.assets.map((asset) => [asset.id, asset]));
  const nativeItems = (ir.extensions?.continueHistoryItems ?? {}) as Record<string, Json>;
  const history: Json[] = [];
  const toolTargets = new Map<string, { state: Json; name: string }>();
  let filteredSystemCount = 0;
  let assistantMessageCount = 0;

  for (const sourceEntry of ir.entries) {
    let entry = sourceEntry;
    if (entry.role === "system") {
      filteredSystemCount += 1;
      continue;
    }
    const original = nativeItems[entry.id] ?? {};
    const extras = nativeExtras(original);
    const reasoningBlocks = entry.blocks.filter((block): block is Extract<Block, { type: "reasoning" }> => block.type === "reasoning");
    if (entry.role === "assistant" && reasoningBlocks.length > 0) {
      const thinkingMessage: Json = {
        role: "thinking",
        content: reasoningBlocks.map((block) => block.text ?? "").join("\n"),
      };
      const signature = reasoningBlocks.find((block) => block.signature)?.signature;
      const redacted = reasoningBlocks.find((block) => block.visibility === "redacted");
      if (signature) thinkingMessage.signature = signature;
      if (redacted) thinkingMessage.redactedThinking = redacted.text ?? "";
      history.push({ message: thinkingMessage, contextItems: [] });
    }

    const toolResultBlocks = entry.blocks.filter((block): block is Extract<Block, { type: "tool_result" }> => block.type === "tool_result");
    if (toolResultBlocks.length > 0) {
      for (const block of toolResultBlocks) {
        const target = toolTargets.get(block.toolCallId);
        if (target) {
          target.state.status = block.isError ? "errored" : "done";
          target.state.output = [{
            content: toolResultText(block),
            name: `Tool Result: ${target.name}`,
            description: "Tool execution result",
          }];
        } else {
          history.push({
            message: { role: "tool", content: toolResultText(block), toolCallId: block.toolCallId },
            contextItems: [],
          });
          degradations.push(makeDegradation(
            `write:${entry.id}:${block.toolCallId}`,
            "Continue write preserved an orphan tool result as a native tool message.",
            1,
            "placeholder",
            "warning",
            "tool.results",
          ));
        }
      }
      const remaining = entry.blocks.filter((block) => block.type !== "tool_result");
      if (remaining.length === 0) continue;
      entry = { ...entry, blocks: remaining };
    }

    const content = contentForBlocks(entry.blocks, assets, degradations, entry.id);
    if (entry.role === "user") {
      history.push({
        message: { role: "user", content },
        contextItems: extras.contextItems ?? [],
        ...Object.fromEntries(Object.entries(extras).filter(([key]) => key !== "contextItems")),
        editorState: content,
      });
      continue;
    }

    const toolCallBlocks = entry.blocks.filter((block): block is Extract<Block, { type: "tool_call" }> => block.type === "tool_call");
    const originalStates = Array.isArray(original.toolCallStates) ? original.toolCallStates as Json[] : [];
    const toolCallStates: Json[] = [];
    const toolCalls: Json[] = [];
    for (const block of toolCallBlocks) {
      const argumentsText = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
      const toolCall = { id: block.id, type: "function", function: { name: block.name, arguments: argumentsText } };
      const previous = originalStates.find((state) => state && typeof state === "object" && (state.toolCallId === block.id || state.toolCall?.id === block.id));
      const state: Json = previous ? JSON.parse(JSON.stringify(previous)) : {};
      state.toolCallId = block.id;
      state.toolCall = toolCall;
      state.status = typeof state.status === "string" ? state.status : "done";
      state.parsedArgs = block.arguments ?? {};
      toolCallStates.push(state);
      toolCalls.push(toolCall);
      toolTargets.set(block.id, { state, name: block.name });
    }
    const message: Json = { role: "assistant", content };
    if (toolCalls.length > 0) message.toolCalls = toolCalls;
    const usage = usageForContinue(entry);
    if (usage) message.usage = usage;
    const item: Json = {
      message,
      contextItems: extras.contextItems ?? [],
      ...Object.fromEntries(Object.entries(extras).filter(([key]) => key !== "contextItems")),
    };
    if (toolCallStates.length > 0) item.toolCallStates = toolCallStates;
    history.push(item);
    assistantMessageCount += 1;
  }

  if (filteredSystemCount > 0) {
    degradations.push(makeDegradation(
      "write:history:system",
      "Continue official persistence filters system messages before save; system entries were omitted from the native session.",
      filteredSystemCount,
      "skip",
      "warning",
      "write",
    ));
  }

  const session: ContinueSession = {
    sessionId: layout.nativeId,
    title: layout.title,
    workspaceDirectory: layout.cwd,
    history: history as ContinueHistoryItem[],
  };
  const mode = ir.extensions?.continueSessionMode;
  if (typeof mode === "string" && mode) session.mode = mode;
  const chatModelTitle = ir.extensions?.continueChatModelTitle ?? ir.session.model;
  if (typeof chatModelTitle === "string" || chatModelTitle === null) session.chatModelTitle = chatModelTitle;
  const usage = aggregateUsage(ir);
  if (usage) session.usage = usage;

  const indexEntry: ContinueIndexEntry = {
    sessionId: layout.nativeId,
    title: layout.title,
    dateCreated: layout.dateCreated,
    workspaceDirectory: layout.cwd,
    messageCount: assistantMessageCount,
  };
  const text = JSON.stringify(session, undefined, 2);
  const indexText = JSON.stringify([...indexEntries, indexEntry], undefined, 2);
  const parsed = parseContinueSession(layout.targetPath, Buffer.from(text, "utf8"), { dateCreated: layout.dateCreated });
  const parsedIR = buildContinueIR(parsed, {
    pluginId: "com.harnessbridge.plugin.continue",
    pluginVersion: "0.1.0",
    filePath: layout.targetPath,
    globalDir: layout.globalDir,
    sessionRoot: layout.sessionRoot,
    bytes: Buffer.from(text, "utf8"),
    mtime: Date.now(),
    dateCreated: layout.dateCreated,
  });
  if (parsed.summary.nativeId !== layout.nativeId || parsed.summary.title !== layout.title) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Serialized Continue session failed schema/title readback", {
      details: { expectedId: layout.nativeId, actualId: parsed.summary.nativeId, expectedTitle: layout.title, actualTitle: parsed.summary.title },
    });
  }
  return {
    session,
    text,
    indexText,
    indexEntry,
    targetRecordCount: history.length,
    targetEntryCount: ir.entries.filter((entry) => entry.role !== "system").length,
    assistantMessageCount,
    degradations,
    parsedEntryCount: parsedIR.entries.length,
  };
}

export function continueCounts(ir: IR, serialized: SerializedContinueSession): ContinueWriteCounts {
  return {
    sourceEntryCount: ir.entries.length,
    targetRecordCount: serialized.targetRecordCount,
    targetEntryCount: serialized.targetEntryCount,
    parsedEntryCount: serialized.parsedEntryCount,
    assistantMessageCount: serialized.assistantMessageCount,
  };
}

export function computeContinuePlanHash(plan: WritePlan): string {
  const extensions = { ...(plan.extensions ?? {}) };
  delete extensions.planHash;
  delete extensions.adapterPlanHash;
  return hashCanonical({ ...plan, extensions });
}

export function assertContinuePlanHash(plan: WritePlan, expected: string): void {
  const adapterHash = plan.extensions?.adapterPlanHash;
  if (typeof adapterHash === "string" && expected === plan.extensions?.planHash) return;
  const actual = computeContinuePlanHash(plan);
  if (actual !== expected) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "Continue write plan hash mismatch", { details: { expected, actual } });
  }
}

export async function assertContinueSourceUnchanged(plan: WritePlan, maxBytes: number, signal?: AbortSignal): Promise<void> {
  if (plan.source.pluginId !== plan.target.pluginId) return;
  throwIfAborted(signal);
  const sourceFilePath = String(plan.extensions?.sourceFilePath ?? "");
  const expected = String(plan.extensions?.sourceRevisionHash ?? "");
  if (!sourceFilePath || !expected) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Continue write plan is missing source path or fingerprint");
  }
  const source = await readSourceFile(sourceFilePath, maxBytes, signal);
  const actual = sha256Bytes(source.bytes);
  if (actual !== expected) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "Continue source session changed after planning", {
      details: { sourceFilePath, expected, actual },
    });
  }
}

export async function atomicStage(finalPath: string, data: string | Buffer, signal?: AbortSignal): Promise<{ tempPath: string; sha256: string; size: number }> {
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

export async function assertFileHash(filePath: string, expectedHash: string, expectedSize: number | undefined, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new PluginError(DomainCode.VERIFICATION_FAILED, `Continue staged artifact is not a file: ${filePath}`);
  if (expectedSize !== undefined && stat.size !== expectedSize) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Continue staged artifact size changed: ${filePath}`, {
      details: { expected: expectedSize, actual: stat.size },
    });
  }
  const bytes = await fs.readFile(filePath);
  throwIfAborted(signal);
  const actual = sha256Bytes(bytes);
  if (actual !== expectedHash) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Continue staged artifact hash changed: ${filePath}`, {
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

export function buildContinueManifest(input: {
  operationId: string;
  plan: WritePlan;
  layout: ContinueWriteLayout;
  sessionSha256: string;
  sessionSize: number;
  indexSha256: string;
  indexSize: number;
  counts: ContinueWriteCounts;
  degradations: Degradation[];
  createdAt: string;
}): Json {
  return {
    schemaVersion: 1,
    id: `manifest-${input.operationId}`,
    operationId: input.operationId,
    pluginId: input.plan.target.pluginId,
    state: "COMMITTED",
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    planHash: input.plan.extensions?.planHash,
    adapterPlanHash: input.plan.extensions?.adapterPlanHash,
    source: {
      pluginId: input.plan.source.pluginId,
      nativeId: input.plan.source.nativeId,
      path: input.plan.source.path,
      sha256: input.plan.extensions?.sourceRevisionHash,
    },
    target: {
      nativeId: input.layout.nativeId,
      path: toPathRef(input.layout.targetPath),
      title: input.layout.title,
      workspaceDirectory: input.layout.cwd,
    },
    artifacts: {
      session: { path: toPathRef(input.layout.targetPath), sha256: input.sessionSha256, size: input.sessionSize, format: "continue-session-json" },
      index: { path: toPathRef(input.layout.indexPath), sha256: input.indexSha256, size: input.indexSize, format: "continue-sessions-index-json" },
    },
    counts: input.counts,
    degradations: input.degradations,
    atomicPublish: {
      strategy: "same-directory-temp-fsync-rename",
      journal: "embedded-base64-index-backup",
      rollback: "restore-index-bytes-and-remove-created-session-and-manifest",
    },
  };
}

export interface FileState {
  existed: boolean;
  sha256: string;
  size: number;
}

export async function currentFileState(filePath: string): Promise<FileState> {
  try {
    const bytes = await fs.readFile(filePath);
    return { existed: true, sha256: sha256Bytes(bytes), size: bytes.length };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { existed: false, sha256: ABSENT_HASH, size: 0 };
    throw error;
  }
}

export async function publishStaged(stagedPath: string, finalPath: string, expectedHash: string, expectedSize: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const finalState = await currentFileState(finalPath);
  if (finalState.existed) {
    if (finalState.sha256 !== expectedHash || finalState.size !== expectedSize) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Continue target artifact changed during publication: ${finalPath}`, {
        details: { finalPath, expectedHash, actualHash: finalState.sha256 },
      });
    }
    await removeFileIfExists(stagedPath, signal).catch(() => undefined);
    return;
  }
  await assertFileHash(stagedPath, expectedHash, expectedSize, signal);
  await fs.rename(stagedPath, finalPath);
}

export async function publishContinueIndex(
  stagedPath: string,
  finalPath: string,
  baselineHash: string,
  expectedHash: string,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const current = await currentFileState(finalPath);
  if (current.existed && current.sha256 === expectedHash && current.size === expectedSize) {
    await removeFileIfExists(stagedPath, signal).catch(() => undefined);
    return;
  }
  if (current.existed && current.sha256 !== baselineHash) {
    throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Continue sessions index changed during publication: ${finalPath}`, {
      details: { finalPath, baselineHash, expectedHash, actualHash: current.sha256 },
    });
  }
  await assertFileHash(stagedPath, expectedHash, expectedSize, signal);
  await fs.rename(stagedPath, finalPath);
}

export async function rollbackContinueJournal(journalPath: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const journal = await readJsonFile<Json>(journalPath, signal);
  if (journal.state === "ROLLED_BACK") return;
  const targetPath = String(journal.targetPath);
  const indexPath = String(journal.indexPath);
  const manifestPath = String(journal.manifestPath);
  const targetState = await currentFileState(targetPath);
  const indexState = await currentFileState(indexPath);
  const manifestState = await currentFileState(manifestPath);
  const baseline = journal.indexBaseline as Json;
  const allowedIndexHashes = new Set([String(baseline.sha256), String(journal.finalIndexSha256)]);
  if (targetState.existed && journal.targetExisted !== false) {
    throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "Continue rollback refuses to remove a pre-existing session without a backup");
  }
  if (targetState.existed && targetState.sha256 !== journal.sessionSha256) {
    throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "Continue rollback detected an externally changed session artifact");
  }
  if (manifestState.existed && manifestState.sha256 !== journal.manifestSha256) {
    throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "Continue rollback detected an externally changed manifest artifact");
  }
  if (indexState.existed && !allowedIndexHashes.has(indexState.sha256)) {
    throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "Continue rollback detected an externally changed sessions index");
  }
  if (!indexState.existed && baseline.existed === true) {
    throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "Continue rollback detected an externally deleted sessions index");
  }

  await removeFileIfExists(targetPath, signal);
  if (baseline.existed === true) {
    const backup = journal.backups?.index as Json | undefined;
    if (!backup || typeof backup.base64 !== "string") {
      throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "Continue rollback journal has no index backup");
    }
    const restored = await atomicStage(indexPath, Buffer.from(String(backup.base64), "base64"), signal);
    await assertFileHash(restored.tempPath, String(backup.sha256), Number(backup.size), signal);
    await fs.rename(restored.tempPath, indexPath);
  } else {
    await removeFileIfExists(indexPath, signal);
  }
  await removeFileIfExists(manifestPath, signal);
  for (const key of ["stagedSessionPath", "stagedIndexPath", "stagedManifestPath"]) {
    if (typeof journal[key] === "string" && journal[key]) await removeFileIfExists(String(journal[key]), signal).catch(() => undefined);
  }
  journal.state = "ROLLED_BACK";
  journal.rolledBackAt = new Date().toISOString();
  journal.updatedAt = journal.rolledBackAt;
  await writeJsonAtomic(journalPath, journal, signal);
}

export function pathRefForLayout(layout: ContinueWriteLayout): PathRef {
  return toPathRef(layout.targetPath);
}
