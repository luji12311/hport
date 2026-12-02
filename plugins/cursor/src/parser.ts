import { IRSchema } from "@harnessbridge/protocol";
import type {
  Asset,
  Block,
  ContentBlock,
  Degradation,
  IREntry,
  IR,
  SessionSummary,
} from "@harnessbridge/protocol";
import {
  asJson,
  crossPlatformBasename,
  dataUrlBytes,
  hashParts,
  inferMediaType,
  isoTimestamp,
  makeDegradation,
  normalizeTitle,
  pathFromUnknown,
  safeJsonParse,
  sha256,
  toPathRef,
  type Json,
} from "./common.js";
import type {
  CursorBubbleRecord,
  CursorLocation,
  CursorOrderedRefs,
  CursorSessionRecord,
} from "./storage.js";
import {
  recordLifecycle,
  recordMessageCount,
  recordModel,
  recordSessionKind,
  recordTitle,
  workspaceIdFromRecord,
  workspacePathFromRecord,
} from "./storage.js";

export interface CursorSessionBuildInput {
  location: CursorLocation;
  record: CursorSessionRecord;
  bubbles: CursorBubbleRecord[];
  order: CursorOrderedRefs;
  missingBubbleIds: string[];
  databaseStat: { size: number; mtime: number };
  nativeVersion?: string;
  workspacePath?: string;
  workspaceMappingEvidence?: string;
}

export interface CursorSummaryOptions {
  location: CursorLocation;
  nativeVersion?: string;
  workspacePath?: string;
  workspaceMappingEvidence?: string;
}

function richTextToText(value: unknown): string {
  const parsed = safeJsonParse(value);
  if (typeof parsed === "string") return parsed;
  if (!parsed || typeof parsed !== "object") return "";
  const walk = (node: any): string => {
    if (!node) return "";
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(walk).filter(Boolean).join("\n");
    if (typeof node.text === "string" && node.text) return node.text;
    if (Array.isArray(node.content)) return walk(node.content);
    return "";
  };
  return walk(parsed);
}

function bubbleText(bubble: Json): string {
  if (typeof bubble.text === "string" && bubble.text.length > 0) return bubble.text;
  return richTextToText(bubble.richText);
}

function reasoningFromValue(value: unknown): Array<{ text?: string; signature?: string }> {
  const parsed = safeJsonParse(value);
  if (typeof parsed === "string") return parsed ? [{ text: parsed }] : [];
  if (!parsed || typeof parsed !== "object") return [];
  const record = parsed as Json;
  const textCandidate = record.text ?? record.thinking ?? record.content;
  const text = typeof textCandidate === "string" ? textCandidate : richTextToText(textCandidate);
  const signature = typeof record.signature === "string" ? record.signature : undefined;
  return text || signature ? [{ ...(text ? { text } : {}), ...(signature ? { signature } : {}) }] : [];
}

function reasoningBlocks(bubble: Json): Block[] {
  const candidates: unknown[] = [];
  if (bubble.thinking !== undefined && bubble.thinking !== null) candidates.push(bubble.thinking);
  if (Array.isArray(bubble.allThinkingBlocks)) candidates.push(...bubble.allThinkingBlocks);
  const out: Block[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    for (const reasoning of reasoningFromValue(candidate)) {
      const key = `${reasoning.text ?? ""}\u0000${reasoning.signature ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        type: "reasoning",
        ...(reasoning.text ? { text: reasoning.text } : {}),
        ...(reasoning.signature ? { signature: reasoning.signature } : {}),
        visibility: reasoning.text ? "plaintext" : "opaque",
      });
    }
  }
  return out;
}

function parseToolArguments(value: unknown): unknown {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toolResultContent(value: unknown): ContentBlock[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === "string") return { type: "text" as const, text: item };
      if (item && typeof item === "object" && typeof (item as Json).text === "string") {
        return { type: "text" as const, text: (item as Json).text };
      }
      return { type: "unknown" as const, originalType: "cursor:tool-result-item", data: item };
    });
  }
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

function toolResultValue(bubble: Json): unknown {
  const tool = asJson(bubble.toolFormerData);
  if (Object.prototype.hasOwnProperty.call(tool, "result")) return tool.result;
  if (Array.isArray(bubble.toolResults) && bubble.toolResults.length > 0) return bubble.toolResults;
  return undefined;
}

function tokenUsage(bubble: Json): IREntry["usage"] | undefined {
  const tokenCount = asJson(bubble.tokenCount);
  const inputTokens = typeof tokenCount.inputTokens === "number" ? tokenCount.inputTokens : undefined;
  const outputTokens = typeof tokenCount.outputTokens === "number" ? tokenCount.outputTokens : undefined;
  const cachedInputTokens = typeof tokenCount.cachedInputTokens === "number" ? tokenCount.cachedInputTokens : undefined;
  const reasoningTokens = typeof tokenCount.reasoningTokens === "number" ? tokenCount.reasoningTokens : undefined;
  if ([inputTokens, outputTokens, cachedInputTokens, reasoningTokens].every((value) => value === undefined)) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(inputTokens !== undefined && outputTokens !== undefined ? { totalTokens: inputTokens + outputTokens } : {}),
  };
}

interface AttachmentCandidate {
  kind: "image" | "attachment" | "file";
  value: unknown;
  name?: string;
  mediaType?: string;
}

function attachmentCandidates(bubble: Json): AttachmentCandidate[] {
  const out: AttachmentCandidate[] = [];
  const push = (kind: AttachmentCandidate["kind"], value: unknown) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) push(kind, item);
      return;
    }
    out.push({ kind, value });
  };
  push("image", bubble.images);
  const context = asJson(bubble.context);
  push("image", context.selectedImages);
  push("attachment", context.selectedDocuments);
  push("attachment", context.selectedVideos);
  push("file", context.fileSelections);
  push("attachment", context.folderSelections);
  push("file", context.selections);
  push("file", context.terminalFiles);
  push("file", bubble.attachedCodeChunks);
  push("attachment", bubble.attachedFolders);
  push("attachment", bubble.attachedFoldersNew);
  if (Array.isArray(bubble.selectedFiles) && bubble.selectedFiles.length > 0) {
    push("file", bubble.selectedFiles);
  }
  return out;
}

function inlineAttachment(value: unknown): { bytes: Buffer; mediaType: string } | undefined {
  const direct = dataUrlBytes(value);
  if (direct) return direct;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Json;
  const data = record.data ?? record.base64 ?? record.inlineBase64;
  const directData = dataUrlBytes(data);
  if (directData) return directData;
  if (typeof data === "string" && (record.mimeType || record.mediaType)) {
    try {
      return { bytes: Buffer.from(data, "base64"), mediaType: String(record.mimeType ?? record.mediaType) };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function attachmentName(value: unknown, fallback: string): string {
  if (value && typeof value === "object") {
    const record = value as Json;
    for (const key of ["name", "fileName", "filename", "title", "label"]) {
      if (typeof record[key] === "string" && record[key].trim()) return record[key].trim();
    }
  }
  const nativePath = pathFromUnknown(value);
  return nativePath ? crossPlatformBasename(nativePath) || fallback : fallback;
}

function attachmentMediaType(value: unknown, name: string): string {
  if (value && typeof value === "object") {
    const record = value as Json;
    for (const key of ["mimeType", "mediaType", "contentType"]) {
      if (typeof record[key] === "string" && record[key].trim()) return record[key].trim();
    }
  }
  return inferMediaType(name);
}

function buildAttachments(options: {
  location: CursorLocation;
  nativeId: string;
  bubbleId: string;
  bubble: Json;
  assets: Asset[];
  degradations: Degradation[];
  seenAssets: Set<string>;
}): Block[] {
  const { location, nativeId, bubbleId, bubble, assets, degradations, seenAssets } = options;
  const blocks: Block[] = [];
  const candidates = attachmentCandidates(bubble);
  candidates.forEach((candidate, index) => {
    const name = attachmentName(candidate.value, `attachment-${index + 1}`);
    const mediaType = candidate.mediaType ?? attachmentMediaType(candidate.value, name);
    const inline = inlineAttachment(candidate.value);
    const reference = pathFromUnknown(candidate.value);
    const identity = `${candidate.kind}\u0000${reference ?? ""}\u0000${name}\u0000${inline ? sha256(inline.bytes) : ""}`;
    if (seenAssets.has(identity)) return;
    seenAssets.add(identity);
    const assetId = `cursor-asset:${nativeId}:${bubbleId}:${sha256(identity).slice(0, 24)}`;
    if (inline && inline.bytes.length <= 256 * 1024) {
      assets.push({
        id: assetId,
        kind: candidate.kind === "image" ? "image" : candidate.kind === "file" ? "file" : "attachment",
        name,
        mediaType: inline.mediaType || mediaType,
        size: inline.bytes.length,
        sha256: sha256(inline.bytes),
        storage: { mode: "inline", inlineBase64: inline.bytes.toString("base64") },
      });
    } else {
      const referenceValue = reference ?? JSON.stringify(candidate.value);
      assets.push({
        id: assetId,
        kind: candidate.kind === "image" ? "image" : candidate.kind === "file" ? "file" : "attachment",
        name,
        mediaType,
        size: 0,
        sha256: sha256(referenceValue),
        storage: { mode: "reference", reference: { assetId } },
      });
      degradations.push(makeDegradation(
        `bubble:${bubbleId}:attachment:${index}`,
        inline ? "Cursor inline attachment exceeds the IR inline limit; metadata is preserved as a reference." : "Cursor attachment is preserved as a reference without reading workspace files.",
        1,
        "placeholder",
        "info",
        candidate.kind === "image" ? "images.reference" : "artifacts",
        { assetId, name, reference: referenceValue, cursorUserRoot: toPathRef(location.userRoot) },
      ));
    }
    if (candidate.kind === "image") blocks.push({ type: "image", assetId, name, altText: name });
    else blocks.push({ type: "artifact", assetId, name, role: "attachment" });
  });
  return blocks;
}

function sessionTimestamps(record: CursorSessionRecord, bubbles: CursorBubbleRecord[]): { createdAt: string; updatedAt: string } {
  const firstBubble = bubbles.find((item) => item.bubble.createdAt)?.bubble.createdAt;
  const lastBubble = [...bubbles].reverse().find((item) => item.bubble.createdAt)?.bubble.createdAt;
  const created = record.composer.createdAt ?? record.header?.createdAt ?? firstBubble;
  const updated = record.composer.lastUpdatedAt ?? record.headerValue.lastUpdatedAt ?? record.header?.lastUpdatedAt ?? lastBubble ?? created;
  return {
    createdAt: isoTimestamp(created, Date.now()),
    updatedAt: isoTimestamp(updated, Date.now()),
  };
}

function lineageFor(record: CursorSessionRecord): IR["session"]["lineage"] {
  const kind = recordSessionKind(record);
  if (kind === "main") return undefined;
  const info = asJson(record.composer.subagentInfo ?? record.headerValue.subagentInfo);
  const parent = info.parentComposerId ?? info.parentSessionId ?? info.parentId ?? record.composer.parentComposerId ?? record.headerValue.parentComposerId;
  if (typeof parent !== "string" || !parent) return undefined;
  return {
    parentSessionId: parent,
    relation: kind === "subagent" ? "spawn" : "fork",
  };
}

export function buildCursorIR(input: CursorSessionBuildInput): IR {
  const { location, record, bubbles, order, missingBubbleIds, databaseStat, nativeVersion, workspacePath, workspaceMappingEvidence } = input;
  const nativeId = record.nativeId;
  const degradations: Degradation[] = [];
  const assets: Asset[] = [];
  const entries: IREntry[] = [];
  const seenAssets = new Set<string>();
  const seenToolCalls = new Set<string>();
  const toolAliases = new Map<string, string>();
  let toolCallCount = 0;
  let reasoningCount = 0;
  let emptyBubbleCount = 0;

  if (record.orphan) {
    degradations.push(makeDegradation("composerHeaders", "Cursor composerData has no composerHeaders row; sidebar visibility is unverified.", 1, "placeholder", "warning", "discover", { nativeId }));
  }
  if (record.headerRaw && Object.keys(record.headerValue).length === 0) {
    degradations.push(makeDegradation(`composerHeaders:${nativeId}`, "Cursor composerHeaders value is malformed JSON.", 1, "text-fallback", "warning", "read"));
  }
  if (record.composerRaw && Object.keys(record.composer).length === 0) {
    degradations.push(makeDegradation(`composerData:${nativeId}`, "Cursor composerData value is malformed JSON.", 1, "text-fallback", "error", "read"));
  }
  if (order.source === "bubbleId-prefix-fallback") {
    degradations.push(makeDegradation(`composerData:${nativeId}:order`, "Cursor active conversation headers are absent; ordered bubbleId prefix fallback was used.", 1, "text-fallback", "warning", "read", { orderSource: order.source }));
  }
  for (const bubbleId of missingBubbleIds) {
    degradations.push(makeDegradation(`bubbleId:${nativeId}:${bubbleId}`, "Cursor active conversation references a missing bubble.", 1, "skip", "warning", "read", { bubbleId }));
  }

  bubbles.forEach((item, index) => {
    const bubble = item.bubble;
    const bubbleId = item.bubbleId;
    const role: IREntry["role"] = bubble.type === 1 ? "user" : "assistant";
    const blocks: Block[] = [];
    const reasoning = reasoningBlocks(bubble);
    reasoningCount += reasoning.length;
    blocks.push(...reasoning);
    if (reasoning.some((block) => block.type === "reasoning" && block.visibility === "opaque")) {
      degradations.push(makeDegradation(`bubbleId:${nativeId}:${bubbleId}:thinking`, "Cursor reasoning signature was preserved without plaintext text.", 1, "placeholder", "info", "reasoning.opaque", { bubbleId }));
    }

    const text = bubbleText(bubble);
    if (text) blocks.push({ type: "text", text });
    blocks.push(...buildAttachments({ location, nativeId, bubbleId, bubble, assets, degradations, seenAssets }));

    const tool = asJson(bubble.toolFormerData);
    if (Object.keys(tool).length > 0) {
      const originalId = String(tool.toolCallId ?? tool.modelCallId ?? `cursor-tool:${bubbleId}`);
      let toolCallId = originalId;
      if (seenToolCalls.has(toolCallId)) toolCallId = `${originalId}#${bubbleId}`;
      seenToolCalls.add(toolCallId);
      toolAliases.set(originalId, toolCallId);
      const name = String(tool.name ?? (tool.tool !== undefined ? `tool-${tool.tool}` : "cursor-tool"));
      const args = parseToolArguments(tool.params ?? tool.rawArgs ?? tool.arguments ?? {});
      blocks.push({ type: "tool_call", id: toolCallId, name, arguments: args });
      toolCallCount += 1;
      const result = toolResultValue(bubble);
      if (result !== undefined) {
        blocks.push({
          type: "tool_result",
          toolCallId,
          content: toolResultContent(result),
          isError: Boolean(tool.status === "error" || tool.status === "failed" || bubble.isError),
        });
      } else {
        degradations.push(makeDegradation(`bubbleId:${nativeId}:${bubbleId}:tool-result`, "Cursor tool call has no local result payload.", 1, "placeholder", "warning", "tool.results", { toolCallId, name }));
      }
    } else if (Array.isArray(bubble.toolResults) && bubble.toolResults.length > 0) {
      for (const result of bubble.toolResults) {
        const resultRecord = asJson(result);
        const originalId = String(resultRecord.toolCallId ?? resultRecord.callId ?? resultRecord.id ?? "");
        const toolCallId = toolAliases.get(originalId) ?? originalId;
        if (toolCallId && seenToolCalls.has(toolCallId)) {
          blocks.push({ type: "tool_result", toolCallId, content: toolResultContent(resultRecord.result ?? resultRecord.content ?? result), isError: Boolean(resultRecord.isError) });
        } else {
          blocks.push({ type: "unknown", originalType: "cursor:orphan-tool-result", data: result });
          degradations.push(makeDegradation(`bubbleId:${nativeId}:${bubbleId}:tool-result`, "Cursor tool result has no preceding local tool call.", 1, "skip", "warning", "tool.results", { originalId }));
        }
      }
    }

    if (blocks.length === 0) {
      emptyBubbleCount += 1;
      return;
    }
    const modelInfo = asJson(bubble.modelInfo);
    entries.push({
      id: `cursor-entry:${nativeId}:${bubbleId}`,
      seq: entries.length,
      role,
      blocks,
      ...(bubble.createdAt ? { createdAt: isoTimestamp(bubble.createdAt) } : {}),
      ...(typeof modelInfo.modelName === "string" ? { model: modelInfo.modelName } : {}),
      ...(typeof bubble.stopReason === "string" ? { stopReason: bubble.stopReason } : {}),
      ...(tokenUsage(bubble) ? { usage: tokenUsage(bubble) } : {}),
      source: {
        eventId: bubbleId,
        sequence: index,
        nativeType: `cursor:bubble:type${String(bubble.type ?? "unknown")}`,
      },
      visibility: role === "user" ? "user" : "model",
    });
  });

  if (emptyBubbleCount > 0) {
    degradations.push(makeDegradation(`composerData:${nativeId}:empty-bubbles`, "Cursor contains empty non-renderable bubbles that were omitted from IR entries.", emptyBubbleCount, "skip", "info", "read"));
  }
  if (bubbles.length === 0 && recordMessageCount(record)) {
    degradations.push(makeDegradation(`composerData:${nativeId}:bubbles`, "Cursor headerLog reports conversation records but no bubble payloads were readable.", 1, "placeholder", "warning", "read"));
  }
  if (Array.isArray(record.composer.selectedFiles) && record.composer.selectedFiles.length > 0) {
    degradations.push(makeDegradation(`composerData:${nativeId}:selectedFiles`, "Legacy Cursor selectedFiles alias was read as attachment metadata.", 1, "text-fallback", "info", "artifacts"));
  }

  const timestamps = sessionTimestamps(record, bubbles);
  const workspaceId = workspaceIdFromRecord(record);
  const headerWorkspace = workspacePathFromRecord(record);
  const effectiveWorkspacePath = workspacePath ?? headerWorkspace.path;
  const workspaceEvidence = [
    ...headerWorkspace.evidence,
    ...(workspaceMappingEvidence ? [workspaceMappingEvidence] : []),
  ];
  const projectKey = `cursor:${workspaceId ?? effectiveWorkspacePath ?? nativeId}`;
  const sourceRoot = toPathRef(location.userRoot);
  const fingerprintParts = [record.headerRaw, record.composerRaw, ...bubbles.map((item) => item.raw)];
  const fingerprint = hashParts(fingerprintParts);
  const sourceSize = fingerprintParts.reduce((total, part) => total + Buffer.byteLength(part, "utf8"), 0);
  const bubbleSchemaVersions = [...new Set(bubbles.map((item) => item.bubble._v).filter((value): value is number => typeof value === "number"))];
  const composerSchemaVersion = typeof record.composer._v === "number" ? record.composer._v : undefined;
  if (composerSchemaVersion !== undefined && composerSchemaVersion !== 18) {
    degradations.push(makeDegradation(`composerData:${nativeId}:_v`, `Cursor composerData schema ${composerSchemaVersion} is outside the verified schema 18 profile.`, 1, "text-fallback", "warning", "read", { composerSchemaVersion }));
  }
  for (const version of bubbleSchemaVersions) {
    if (version !== 3) {
      degradations.push(makeDegradation(`bubbleId:${nativeId}:_v`, `Cursor bubble schema ${version} is outside the verified schema 3 profile.`, 1, "text-fallback", "warning", "read", { bubbleSchemaVersion: version }));
    }
  }

  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: `cursor:${nativeId}`,
      source: {
        sourceInstanceId: "cursor:local",
        pluginId: "com.harnessbridge.plugin.cursor",
        pluginVersion: "0.1.0",
        harnessId: "cursor",
        nativeId,
        ...(nativeVersion ? { nativeVersion } : {}),
        locator: {
          kind: "state.vscdb",
          path: location.dbPath,
          sessionId: nativeId,
          composerKey: `composerData:${nativeId}`,
          orderSource: order.source,
        },
        sourceRoot,
        pathNamespace: sourceRoot.namespace,
        sourceRevision: {
          algorithm: "sha256",
          value: fingerprint,
          strategy: "sqlite-content-snapshot",
          size: sourceSize,
          mtime: databaseStat.mtime,
          eventCount: bubbles.length,
          computedAt: new Date().toISOString(),
        },
        fingerprint: { algorithm: "sha256", value: fingerprint, strategy: "sqlite-content-snapshot" },
      },
      title: normalizeTitle(recordTitle(record), nativeId),
      createdAt: timestamps.createdAt,
      updatedAt: timestamps.updatedAt,
      sessionKind: recordSessionKind(record),
      sessionMode: "chat",
      lifecycle: recordLifecycle(record),
      sourcePresence: "present",
      ...(effectiveWorkspacePath ? { cwd: toPathRef(effectiveWorkspacePath), cwdHistory: [toPathRef(effectiveWorkspacePath)] } : {}),
      projectRef: {
        stableProjectKey: projectKey,
        sourceInstanceId: "cursor:local",
        ...(workspaceId ? { projectId: workspaceId } : {}),
        name: effectiveWorkspacePath ? crossPlatformBasename(effectiveWorkspacePath) : undefined,
        ...(effectiveWorkspacePath ? { rootPath: toPathRef(effectiveWorkspacePath) } : {}),
        observedPaths: effectiveWorkspacePath ? [toPathRef(effectiveWorkspacePath)] : [],
        status: "active",
        confidence: headerWorkspace.path ? 0.95 : effectiveWorkspacePath ? 0.8 : 0.4,
        matchEvidence: workspaceEvidence,
      },
      ...(recordModel(record) ? { model: recordModel(record) } : {}),
      ...(lineageFor(record) ? { lineage: lineageFor(record) } : {}),
      metadata: {
        composerId: nativeId,
        workspaceId,
        unifiedMode: record.composer.unifiedMode ?? record.headerValue.unifiedMode,
        isDraft: Boolean(record.composer.isDraft ?? record.headerValue.isDraft),
        subtitle: record.composer.subtitle ?? record.headerValue.subtitle,
        contextTokensUsed: record.composer.contextTokensUsed,
        contextTokenLimit: record.composer.contextTokenLimit,
        orderSource: order.source,
        sourceEntryCount: entries.length,
        targetRecordCount: bubbles.length,
        parsedEntryCount: entries.length,
        headerLog: order.headerLog,
        composerSchemaVersion,
        bubbleSchemaVersions,
        rawBubbleIds: bubbles.map((item) => item.bubbleId),
        toolCallCount,
        reasoningCount,
        attachmentCount: assets.length,
        workspaceEvidence,
        orphan: record.orphan,
        unlistedBubblePolicy: "excluded",
      },
    },
    entries,
    assets,
    degradations,
    extensions: {
      nativeFormat: "cursor-composer-global-state.vscdb",
      sourceKind: "cursor-composer-global",
      cursor: {
        orderSource: order.source,
        headerLog: order.headerLog,
        sourceEntryCount: entries.length,
        targetRecordCount: bubbles.length,
        parsedEntryCount: entries.length,
        composerSchemaVersion,
        bubbleSchemaVersions,
        rawBubbleIds: bubbles.map((item) => item.bubbleId),
        missingBubbleIds,
        toolCallCount,
        reasoningCount,
        attachmentCount: assets.length,
        workspaceId,
        workspacePath: effectiveWorkspacePath,
        workspaceEvidence,
        orphan: record.orphan,
        readOnly: true,
        nativeWrite: "unsupported",
      },
    },
  };
  return IRSchema.parse(ir);
}

export function cursorSummary(record: CursorSessionRecord, options: CursorSummaryOptions): SessionSummary {
  const timestamps = sessionTimestamps(record, []);
  const workspaceId = workspaceIdFromRecord(record);
  const headerWorkspace = workspacePathFromRecord(record);
  const workspacePath = options.workspacePath ?? headerWorkspace.path;
  const projectKey = `cursor:${workspaceId ?? workspacePath ?? record.nativeId}`;
  return {
    id: `cursor:${record.nativeId}`,
    nativeId: record.nativeId,
    title: recordTitle(record),
    projectRef: {
      stableProjectKey: projectKey,
      ...(workspacePath ? { name: crossPlatformBasename(workspacePath) } : {}),
    },
    createdAt: timestamps.createdAt,
    updatedAt: timestamps.updatedAt,
    messageCount: recordMessageCount(record),
    ...(recordModel(record) ? { model: recordModel(record) } : {}),
    lifecycle: recordLifecycle(record),
    sourcePresence: "present",
    sessionKind: recordSessionKind(record),
    sessionMode: "chat",
    path: { ...toPathRef(options.location.dbPath), exists: true, resolution: "realpath" },
    metadata: {
      root: toPathRef(options.location.userRoot),
      dbPath: options.location.dbPath,
      workspaceId,
      workspacePath,
      workspaceMappingEvidence: options.workspaceMappingEvidence,
      orphan: record.orphan,
      nativeVersion: options.nativeVersion,
      readOnly: true,
      nativeWrite: "unsupported",
    },
  };
}
