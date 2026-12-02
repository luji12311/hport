import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { Asset, Block, ContentBlock, Degradation, IREntry, IR, Usage } from "@harnessbridge/protocol";
import {
  isoTimestamp,
  makeDegradation,
  normalizeTitle,
  sha256Bytes,
  textFromContent,
  timestampMs,
  toPathRef,
  type Json,
} from "./common.js";

export interface ContinueMessage extends Json {
  role: string;
  content: unknown;
}

export interface ContinueHistoryItem extends Json {
  message: ContinueMessage;
  contextItems: Json[];
  editorState?: unknown;
  toolCallStates?: Json[];
}

export interface ContinueSession extends Json {
  sessionId: string;
  title: string;
  workspaceDirectory: string;
  history: ContinueHistoryItem[];
  mode?: string;
  chatModelTitle?: string | null;
  usage?: Json;
}

export interface ContinueIndexEntry extends Json {
  sessionId: string;
  title: string;
  dateCreated: string;
  workspaceDirectory: string;
  messageCount?: number;
}

export interface ParsedContinueSession {
  session: ContinueSession;
  summary: {
    nativeId: string;
    title: string;
    workspaceDirectory: string;
    createdAt: string;
    updatedAt: string;
    historyItemCount: number;
    assistantMessageCount: number;
    firstUserText: string;
    allMessagesText: string;
    model?: string;
  };
  degradations: Degradation[];
}

export interface BuildContinueIROptions {
  pluginId: string;
  pluginVersion: string;
  nativeVersion?: string;
  filePath: string;
  globalDir: string;
  sessionRoot: string;
  bytes: Buffer;
  mtime: number;
  dateCreated?: string;
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseContinueSession(filePath: string, bytes: Buffer, options: { dateCreated?: string; mtime?: number } = {}): ParsedContinueSession {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Continue session JSON is corrupt: ${filePath}`, {
      details: { filePath, message: error instanceof Error ? error.message : String(error) },
    });
  }
  if (!isRecord(value)) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Continue session root must be an object: ${filePath}`, { details: { filePath } });
  }
  if (typeof value.sessionId !== "string" || !value.sessionId) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Continue session has no sessionId: ${filePath}`, { details: { filePath } });
  }
  if (typeof value.title !== "string" || typeof value.workspaceDirectory !== "string" || !Array.isArray(value.history)) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Continue session schema is invalid: ${filePath}`, { details: { filePath } });
  }
  const degradations: Degradation[] = [];
  const history: ContinueHistoryItem[] = [];
  value.history.forEach((item, index) => {
    if (!isRecord(item) || !isRecord(item.message) || typeof item.message.role !== "string") {
      degradations.push(makeDegradation(
        `${filePath}:history:${index}`,
        "Skipped a Continue history item with an invalid message shape.",
        1,
        "skip",
        "warning",
        "read",
      ));
      return;
    }
    if (!Array.isArray(item.contextItems)) {
      item.contextItems = [];
      degradations.push(makeDegradation(
        `${filePath}:history:${index}`,
        "Continue history item had no contextItems array; an empty array was supplied.",
        1,
        "text-fallback",
        "info",
        "read",
      ));
    }
    history.push(item as ContinueHistoryItem);
  });
  const session: ContinueSession = {
    sessionId: value.sessionId,
    title: value.title,
    workspaceDirectory: value.workspaceDirectory,
    history,
  };
  if (typeof value.mode === "string") session.mode = value.mode;
  if (typeof value.chatModelTitle === "string" || value.chatModelTitle === null) session.chatModelTitle = value.chatModelTitle;
  if (isRecord(value.usage)) session.usage = value.usage;

  const createdMs = timestampMs(options.dateCreated) ?? timestampMs(options.mtime) ?? Date.now();
  const updatedMs = timestampMs(options.mtime) ?? createdMs;
  let firstUserText = "";
  const allMessages: string[] = [];
  let assistantMessageCount = 0;
  for (const item of history) {
    const role = item.message.role;
    const text = textFromContent(item.message.content);
    if (role === "assistant") assistantMessageCount += 1;
    if ((role === "user" || role === "assistant" || role === "thinking") && text) {
      allMessages.push(text);
      if (role === "user" && !firstUserText) firstUserText = text;
    }
  }
  return {
    session,
    degradations,
    summary: {
      nativeId: session.sessionId,
      title: normalizeTitle(session.title || session.sessionId),
      workspaceDirectory: session.workspaceDirectory,
      createdAt: isoTimestamp(createdMs),
      updatedAt: isoTimestamp(updatedMs),
      historyItemCount: history.length,
      assistantMessageCount,
      firstUserText,
      allMessagesText: allMessages.join(" "),
      ...(typeof session.chatModelTitle === "string" && session.chatModelTitle ? { model: session.chatModelTitle } : {}),
    },
  };
}

export function parseContinueIndex(bytes: Buffer, filePath: string): ContinueIndexEntry[] {
  const text = bytes.toString("utf8");
  if (!text.trim()) return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Continue sessions index JSON is corrupt: ${filePath}`, {
      details: { filePath, message: error instanceof Error ? error.message : String(error) },
    });
  }
  if (!Array.isArray(value)) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Continue sessions index must be an array: ${filePath}`, { details: { filePath } });
  }
  if (value.some((entry) => !isRecord(entry))) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Continue sessions index entries must be objects: ${filePath}`, { details: { filePath } });
  }
  return value as ContinueIndexEntry[];
}

function imageExtension(mediaType: string): string {
  if (mediaType === "image/png") return "png";
  if (mediaType === "image/jpeg") return "jpg";
  if (mediaType === "image/webp") return "webp";
  if (mediaType === "image/gif") return "gif";
  return "bin";
}

interface ContentMapContext {
  filePath: string;
  entryId: string;
  assets: Asset[];
  assetByKey: Map<string, string>;
  degradations: Degradation[];
}

function ensureImageAsset(url: unknown, context: ContentMapContext): string | null {
  if (typeof url !== "string" || !url) {
    context.degradations.push(makeDegradation(
      `${context.filePath}:${context.entryId}`,
      "Continue imageUrl content has no URL.",
      1,
      "placeholder",
      "warning",
      "images.inline",
    ));
    return null;
  }
  const dataUrl = /^data:([^;,]+)?;base64,([\s\S]+)$/i.exec(url);
  if (!dataUrl) {
    const sha256 = sha256Bytes(url);
    const assetId = `continue-image-${sha256.slice(0, 16)}`;
    if (!context.assetByKey.has(assetId)) {
      context.assets.push({
        id: assetId,
        kind: "image",
        name: `image-${context.assets.length + 1}.bin`,
        mediaType: "image/*",
        size: Buffer.byteLength(url),
        sha256,
        storage: { mode: "missing", missingReason: "Continue image URL is external; fetch it through an asset gateway before transfer." },
      });
      context.assetByKey.set(assetId, assetId);
      context.degradations.push(makeDegradation(
        `${context.filePath}:${context.entryId}`,
        "Continue external image URL was preserved as a missing asset reference.",
        1,
        "placeholder",
        "warning",
        "images.reference",
        { assetId },
      ));
    }
    return assetId;
  }
  const mediaType = dataUrl[1] || "image/png";
  const base64 = dataUrl[2];
  const bytes = Buffer.from(base64, "base64");
  const sha256 = sha256Bytes(bytes);
  const key = `${sha256}:${mediaType}`;
  const existing = context.assetByKey.get(key);
  if (existing) return existing;
  const assetId = `continue-image-${sha256.slice(0, 16)}-${sha256Bytes(mediaType).slice(0, 8)}`;
  const inline = bytes.length <= 256 * 1024;
  context.assets.push({
    id: assetId,
    kind: "image",
    name: `image-${context.assets.length + 1}.${imageExtension(mediaType)}`,
    mediaType,
    size: bytes.length,
    sha256,
    storage: inline
      ? { mode: "inline", inlineBase64: base64 }
      : { mode: "missing", missingReason: "Continue inline image exceeds the HCP-1 256 KiB inline asset limit." },
  });
  context.assetByKey.set(key, assetId);
  if (!inline) {
    context.degradations.push(makeDegradation(
      `${context.filePath}:${context.entryId}`,
      "Continue inline image exceeds the HCP-1 inline asset limit.",
      1,
      "placeholder",
      "warning",
      "images.inline",
      { assetId, size: bytes.length },
    ));
  }
  return assetId;
}

function mapContent(content: unknown, context: ContentMapContext): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [{ type: "unknown", originalType: "continue:content", data: content }];
  const blocks: Block[] = [];
  content.forEach((part, index) => {
    if (typeof part === "string") {
      blocks.push({ type: "text", text: part });
      return;
    }
    if (!isRecord(part)) {
      blocks.push({ type: "unknown", originalType: `continue:content:${index}`, data: part });
      return;
    }
    if (part.type === "text" && typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text });
      return;
    }
    if (part.type === "imageUrl") {
      const assetId = ensureImageAsset(isRecord(part.imageUrl) ? part.imageUrl.url : undefined, context);
      if (assetId) blocks.push({ type: "image", assetId });
      else blocks.push({ type: "unknown", originalType: "continue:imageUrl", data: part });
      return;
    }
    blocks.push({ type: "unknown", originalType: `continue:${String(part.type ?? "unknown")}`, data: part });
  });
  return blocks;
}

function toolCallFromState(state: Json): { id: string; name: string; arguments: unknown } | null {
  const call = isRecord(state.toolCall) ? state.toolCall : state;
  const fn = isRecord(call.function) ? call.function : call;
  const id = typeof call.id === "string" ? call.id : typeof state.toolCallId === "string" ? state.toolCallId : "";
  const name = typeof fn.name === "string" && fn.name ? fn.name : "tool";
  if (!id) return null;
  let args: unknown = fn.arguments ?? state.parsedArgs ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = { raw: args };
    }
  }
  return { id, name, arguments: args };
}

function mapUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const usage: Usage = {};
  if (typeof value.promptTokens === "number") usage.inputTokens = value.promptTokens;
  if (typeof value.completionTokens === "number") usage.outputTokens = value.completionTokens;
  if (isRecord(value.promptTokensDetails)) {
    if (typeof value.promptTokensDetails.cachedTokens === "number") usage.cachedInputTokens = value.promptTokensDetails.cachedTokens;
    if (typeof value.promptTokensDetails.cacheWriteTokens === "number") {
      usage.extensions = { ...(usage.extensions ?? {}), cacheWrite: value.promptTokensDetails.cacheWriteTokens };
    }
  }
  if (isRecord(value.completionTokensDetails) && typeof value.completionTokensDetails.reasoningTokens === "number") {
    usage.reasoningTokens = value.completionTokensDetails.reasoningTokens;
  }
  if (typeof value.totalCost === "number") usage.extensions = { ...(usage.extensions ?? {}), cost: { total: value.totalCost } };
  usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  return usage;
}

export function buildContinueIR(parsed: ParsedContinueSession, options: BuildContinueIROptions): IR {
  const entries: IREntry[] = [];
  const assets: Asset[] = [];
  const degradations = [...parsed.degradations];
  const assetByKey = new Map<string, string>();
  const seenToolCalls = new Set<string>();
  const nativeHistoryItems: Record<string, Json> = {};
  const sourceHash = sha256Bytes(options.bytes);
  const createdMs = timestampMs(parsed.summary.createdAt) ?? Date.now();

  parsed.session.history.forEach((item, index) => {
    const entryId = `continue:${parsed.summary.nativeId}:${index}`;
    nativeHistoryItems[entryId] = JSON.parse(JSON.stringify(item)) as Json;
    const message = item.message;
    const role = message.role;
    const context: ContentMapContext = { filePath: options.filePath, entryId, assets, assetByKey, degradations };
    const base = {
      id: entryId,
      seq: entries.length,
      createdAt: isoTimestamp(createdMs + index),
      source: { eventId: entryId, sequence: index, nativeType: `message:${role}` },
    };

    if (role === "system") {
      entries.push({ ...base, role: "system", blocks: mapContent(message.content, context), visibility: "internal" });
      return;
    }
    if (role === "thinking") {
      const blocks: Block[] = [{ type: "reasoning", text: textFromContent(message.content), visibility: typeof message.redactedThinking === "string" ? "redacted" : "plaintext" }];
      if (typeof message.signature === "string") {
        const block = blocks[0] as Extract<Block, { type: "reasoning" }>;
        block.signature = message.signature;
      }
      entries.push({ ...base, role: "assistant", blocks, visibility: "model" });
      return;
    }
    if (role === "tool") {
      const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
      if (toolCallId && seenToolCalls.has(toolCallId)) {
        const content = mapContent(message.content, context) as ContentBlock[];
        entries.push({ ...base, role: "user", blocks: [{ type: "tool_result", toolCallId, content, isError: false }], visibility: "model" });
      } else {
        entries.push({ ...base, role: "system", blocks: [{ type: "unknown", originalType: "continue:orphan-tool", data: message }], visibility: "internal" });
        degradations.push(makeDegradation(
          `${options.filePath}:history:${index}`,
          "Continue tool message has no preceding tool call and was preserved as internal unknown content.",
          1,
          "placeholder",
          "warning",
          "tool.results",
        ));
      }
      return;
    }
    if (role !== "user" && role !== "assistant") {
      entries.push({ ...base, role: "system", blocks: [{ type: "unknown", originalType: `continue:role:${role}`, data: message }], visibility: "internal" });
      degradations.push(makeDegradation(
        `${options.filePath}:history:${index}`,
        `Unknown Continue role ${role} was preserved as internal unknown content.`,
        1,
        "placeholder",
        "warning",
        "read",
      ));
      return;
    }

    const blocks = mapContent(message.content, context);
    if (role === "assistant") {
      const states = Array.isArray(item.toolCallStates) && item.toolCallStates.length > 0
        ? item.toolCallStates
        : Array.isArray(message.toolCalls) ? message.toolCalls : [];
      for (const rawState of states) {
        if (!isRecord(rawState)) continue;
        const call = toolCallFromState(rawState);
        if (!call) continue;
        if (seenToolCalls.has(call.id)) {
          blocks.push({ type: "unknown", originalType: "continue:duplicate-tool-call", data: rawState });
          degradations.push(makeDegradation(
            `${options.filePath}:history:${index}`,
            `Duplicate Continue tool call id was preserved as unknown content: ${call.id}`,
            1,
            "placeholder",
            "warning",
            "tool.calls",
          ));
          continue;
        }
        seenToolCalls.add(call.id);
        blocks.push({ type: "tool_call", id: call.id, name: call.name, arguments: call.arguments });
      }
    }
    entries.push({
      ...base,
      role,
      blocks,
      model: typeof message.model === "string" ? message.model : undefined,
      usage: mapUsage(message.usage),
      visibility: "model",
    });
  });

  const cwd = parsed.summary.workspaceDirectory;
  const projectKey = cwd ? `continue:${process.platform === "win32" ? cwd.toLowerCase() : cwd}` : `continue:${parsed.summary.nativeId}`;
  return {
    irVersion: "1.0",
    session: {
      id: `continue:${parsed.summary.nativeId}`,
      source: {
        sourceInstanceId: "continue:local",
        pluginId: options.pluginId,
        pluginVersion: options.pluginVersion,
        harnessId: "continue",
        nativeId: parsed.summary.nativeId,
        nativeVersion: options.nativeVersion,
        locator: {
          kind: "continue-session-json",
          filePath: options.filePath,
          sessionId: parsed.summary.nativeId,
        },
        sourceRoot: toPathRef(options.sessionRoot),
        pathNamespace: toPathRef(options.sessionRoot).namespace,
        sourceRevision: {
          algorithm: "sha256",
          value: sourceHash,
          strategy: "file-byte",
          size: options.bytes.length,
          mtime: options.mtime,
          computedAt: new Date().toISOString(),
        },
        fingerprint: { algorithm: "sha256", value: sourceHash, strategy: "file-byte" },
      },
      title: parsed.summary.title,
      createdAt: parsed.summary.createdAt,
      updatedAt: parsed.summary.updatedAt,
      sessionKind: "main",
      lifecycle: "active",
      sourcePresence: "present",
      ...(cwd ? { cwd: toPathRef(cwd) } : {}),
      projectRef: {
        stableProjectKey: projectKey,
        sourceInstanceId: "continue:local",
        name: cwd ? path.basename(cwd) : undefined,
        ...(cwd ? { rootPath: toPathRef(cwd) } : {}),
        observedPaths: cwd ? [toPathRef(cwd)] : [],
        status: "active",
        confidence: cwd ? 0.95 : 0.5,
      },
      model: parsed.summary.model,
      metadata: {
        format: "continue-session-json",
        historyItemCount: parsed.summary.historyItemCount,
        assistantMessageCount: parsed.summary.assistantMessageCount,
      },
    },
    entries,
    assets,
    degradations,
    extensions: {
      format: "continue-session-json",
      root: options.globalDir,
      sessionRoot: options.sessionRoot,
      cwd,
      historyItemCount: parsed.summary.historyItemCount,
      assistantMessageCount: parsed.summary.assistantMessageCount,
      continueHistoryItems: nativeHistoryItems,
      ...(parsed.session.mode ? { continueSessionMode: parsed.session.mode } : {}),
      ...(parsed.session.chatModelTitle !== undefined ? { continueChatModelTitle: parsed.session.chatModelTitle } : {}),
      ...(parsed.session.usage ? { continueSessionUsage: parsed.session.usage } : {}),
    },
  };
}
