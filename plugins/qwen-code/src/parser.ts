import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { Asset, Block, ContentBlock, Degradation, IREntry, IR, Usage } from "@harnessbridge/protocol";
import {
  isoFromUnknown,
  makeDegradation,
  normalizeTitle,
  readJsonFile,
  safeNativeId,
  sha256Bytes,
  textFromContent,
  toPathRef,
  type Json,
} from "./common.js";
import { isArchivedSessionPath } from "./discovery.js";

export type QwenParserProfile = "qwen-code-chat-v1" | "qwen-code-transcript-v1";

export interface ParsedQwenSession {
  profile: QwenParserProfile;
  nativeId: string;
  title: string;
  titleSource?: string;
  createdAt: string;
  updatedAt: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  lifecycle: "active" | "archived";
  sessionKind: "main" | "fork" | "subagent";
  lineage?: IR["session"]["lineage"];
  entries: IREntry[];
  assets: Asset[];
  degradations: Degradation[];
  metadata: Record<string, unknown>;
  extensions: Record<string, unknown>;
  rawRecordCount: number;
  activeRecordCount: number;
}

interface TitleSidecar {
  version: 1;
  displayName: string;
  source: "manual" | "auto" | "prompt";
  updatedAt: string;
}

interface ParseState {
  sessionId: string;
  filePath: string;
  assets: Asset[];
  degradations: Degradation[];
  assetByKey: Map<string, Asset>;
  toolCalls: Map<string, { name: string; matched: boolean }>;
  latestToolCallByName: Map<string, string[]>;
}

const NEW_PROFILE_TYPES = new Set([
  "summary",
  "custom-title",
  "ai-title",
  "last-prompt",
  "tag",
  "workspace-directories",
  "runtime-config",
  "mode",
  "content-replacement",
  "file-history-snapshot",
  "token-stats",
  "active-leaf",
  "relocated",
  "worktree-state",
]);

const ARTIFACT_SUBTYPES = new Set(["session_artifact_event", "session_artifact_snapshot"]);
const NON_CONVERSATION_SUBTYPES = new Set([
  "session_sources_snapshot",
  "generated_ui_state",
  "managed_session_header_v1",
  "managed_session_event_v1",
  "managed_session_commit_v1",
  "managed_session_snapshot_base_v1",
]);
const METADATA_SUBTYPES = new Set([
  "custom_title",
  "parent_session",
  "session_source",
  "session_model",
  "session_approval_mode",
  "session_workflow_mode",
  "attribution_snapshot",
  "memory_catalog_snapshot",
  "permission_context_snapshot",
  "file_history_snapshot",
  "user_text_elements",
  "session_sources_snapshot",
  "generated_ui_state",
]);

function isRecord(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseRecords(text: string, filePath: string): { records: Json[]; degradations: Degradation[] } {
  const records: Json[] = [];
  const degradations: Degradation[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (isRecord(value)) records.push(value);
      else degradations.push(makeDegradation(`${filePath}:${index + 1}`, "Qwen Code JSONL record is not an object"));
    } catch (error) {
      degradations.push(makeDegradation(
        `${filePath}:${index + 1}`,
        "Malformed Qwen Code JSONL record",
        1,
        "skip",
        "warning",
        "read",
        { error: error instanceof Error ? error.message : String(error) },
      ));
    }
  }
  return { records, degradations };
}

function detectProfile(records: Json[], filePath: string): QwenParserProfile {
  if (records.some((record) => NEW_PROFILE_TYPES.has(String(record.type)))) return "qwen-code-transcript-v1";
  if (records.some((record) =>
    typeof record.userType === "string"
    || Object.hasOwn(record, "logicalParentUuid")
    || Object.hasOwn(record, "requestSetId")
    || Object.hasOwn(record, "teamName")
    || Object.hasOwn(record, "attachment"),
  )) return "qwen-code-transcript-v1";
  if (/[\\/]chats[\\/]/i.test(filePath)) return "qwen-code-chat-v1";
  if (records.some((record) => record.type === "tool_result" || record.systemPayload !== undefined)) return "qwen-code-chat-v1";
  // Qwen Code 1.0 Preview and the experimental harness stack both use the
  // TranscriptEntry schema directly under the project bucket.
  return "qwen-code-transcript-v1";
}

function isConversationRecord(record: Json): boolean {
  if (record.type === "system" && typeof record.subtype === "string") {
    if (ARTIFACT_SUBTYPES.has(record.subtype) || NON_CONVERSATION_SUBTYPES.has(record.subtype)) return false;
  }
  return ["user", "assistant", "tool_result", "system", "attachment"].includes(String(record.type));
}

function aggregateFragments(records: Json[], degradations: Degradation[], filePath: string): Json[] {
  const grouped = new Map<string, Json[]>();
  for (const record of records) {
    const uuid = typeof record.uuid === "string" ? record.uuid : "";
    if (!uuid) continue;
    const list = grouped.get(uuid);
    if (list) list.push(record);
    else grouped.set(uuid, [record]);
  }
  const out: Json[] = [];
  for (const [uuid, fragments] of grouped) {
    const first = fragments[0];
    const parentUuid = first.parentUuid ?? null;
    if (fragments.some((record) => (record.parentUuid ?? null) !== parentUuid)) {
      degradations.push(makeDegradation(`${filePath}:${uuid}`, "Duplicate Qwen Code record fragments disagree on parentUuid", 1, "skip", "warning", "lineage"));
    }
    let message: Json | undefined = isRecord(first.message)
      ? { ...first.message, parts: [...(Array.isArray(first.message.parts) ? first.message.parts : [])] }
      : undefined;
    const merged: Json = { ...first, message };
    for (const fragment of fragments.slice(1)) {
      if (isRecord(fragment.message)) {
        const parts = Array.isArray(fragment.message.parts) ? fragment.message.parts : [];
        message = message
          ? { ...message, parts: [...(message.parts ?? []), ...parts] }
          : { ...fragment.message, parts: [...parts] };
      }
      if (fragment.usageMetadata !== undefined) merged.usageMetadata = fragment.usageMetadata;
      if (merged.toolCallResult === undefined && fragment.toolCallResult !== undefined) merged.toolCallResult = fragment.toolCallResult;
      if (merged.model === undefined && fragment.model !== undefined) merged.model = fragment.model;
      if (typeof fragment.timestamp === "string" && String(fragment.timestamp) > String(merged.timestamp ?? "")) merged.timestamp = fragment.timestamp;
    }
    merged.message = message;
    out.push(merged);
  }
  return out;
}

function selectActiveRecords(records: Json[], profile: QwenParserProfile, degradations: Degradation[], filePath: string): Json[] {
  const conversation = records.filter(isConversationRecord);
  if (conversation.length === 0) return [];
  let leafUuid: string | undefined;
  if (profile === "qwen-code-transcript-v1") {
    for (let index = records.length - 1; index >= 0; index--) {
      const record = records[index];
      if (record.type === "active-leaf" && typeof record.leafUuid === "string") {
        leafUuid = record.leafUuid;
        break;
      }
    }
  }
  leafUuid ??= String(conversation[conversation.length - 1].uuid ?? "");
  if (!leafUuid) return [];
  const fragmentsByUuid = new Map<string, Json[]>();
  const firstByUuid = new Map<string, Json>();
  for (const record of conversation) {
    const uuid = typeof record.uuid === "string" ? record.uuid : "";
    if (!uuid) continue;
    const fragments = fragmentsByUuid.get(uuid);
    if (fragments) fragments.push(record);
    else {
      fragmentsByUuid.set(uuid, [record]);
      firstByUuid.set(uuid, record);
    }
  }
  const chainUuids: string[] = [];
  const visited = new Set<string>();
  let current: string | null | undefined = leafUuid;
  while (current) {
    if (visited.has(current)) {
      degradations.push(makeDegradation(`${filePath}:${current}`, "Qwen Code active history contains a parent cycle", 1, "skip", "warning", "lineage"));
      break;
    }
    visited.add(current);
    const record = firstByUuid.get(current);
    if (!record) break;
    chainUuids.push(current);
    const parent = record.parentUuid;
    if (parent === null || parent === undefined || parent === "") break;
    if (typeof parent !== "string") break;
    if (!firstByUuid.has(parent)) {
      degradations.push(makeDegradation(`${filePath}:${current}`, "Qwen Code active history is missing a parent record", 1, "skip", "warning", "lineage", { missingParentUuid: parent }));
      break;
    }
    current = parent;
  }
  chainUuids.reverse();
  return chainUuids.flatMap((uuid) => aggregateFragments(fragmentsByUuid.get(uuid) ?? [], degradations, filePath));
}

function addAsset(state: ParseState, input: Omit<Asset, "id"> & { id?: string }): Asset {
  const id = input.id ?? `qwen-asset:${state.sessionId}:${input.sha256}:${input.kind}`;
  const existing = state.assetByKey.get(id);
  if (existing) return existing;
  const asset: Asset = { ...input, id };
  state.assets.push(asset);
  state.assetByKey.set(id, asset);
  return asset;
}

function inlineAsset(state: ParseState, part: Json, fallbackName: string): { block: Block; degradation?: Degradation } {
  const mimeType = typeof part.mimeType === "string" ? part.mimeType : "application/octet-stream";
  const data = typeof part.data === "string" ? part.data : "";
  const bytes = Buffer.from(data, "base64");
  const hash = sha256Bytes(bytes);
  const isImage = mimeType.startsWith("image/");
  const asset = addAsset(state, {
    kind: isImage ? "image" : "artifact",
    name: fallbackName,
    mediaType: mimeType,
    size: bytes.length,
    sha256: hash,
    storage: bytes.length <= 256 * 1024
      ? { mode: "inline", inlineBase64: data }
      : { mode: "reference", reference: { assetId: `qwen-inline:${state.sessionId}:${hash}` } },
  });
  if (bytes.length > 256 * 1024) {
    return {
      block: isImage ? { type: "image", assetId: asset.id, name: fallbackName } : { type: "artifact", assetId: asset.id, name: fallbackName, role: "attachment" },
      degradation: makeDegradation(`${state.filePath}:asset:${hash}`, "Inline Qwen Code asset exceeds the HCP-1 256 KiB inline limit; preserved as a reference", 1, "placeholder", "warning", isImage ? "images.reference" : "artifacts"),
    };
  }
  return { block: isImage ? { type: "image", assetId: asset.id, name: fallbackName } : { type: "artifact", assetId: asset.id, name: fallbackName, role: "attachment" } };
}

function referenceAsset(state: ParseState, part: Json, fallbackName: string): Block {
  const fileUri = typeof part.fileUri === "string" ? part.fileUri : "";
  const mimeType = typeof part.mimeType === "string" ? part.mimeType : "application/octet-stream";
  const isImage = mimeType.startsWith("image/") || /\.(?:png|jpe?g|gif|webp|bmp|svg)(?:$|[?#])/i.test(fileUri);
  const hash = sha256Bytes(fileUri || JSON.stringify(part));
  const asset = addAsset(state, {
    kind: isImage ? "image" : "artifact",
    name: fallbackName,
    mediaType: mimeType,
    size: 0,
    sha256: hash,
    storage: { mode: "reference", reference: { assetId: `qwen-file:${state.sessionId}:${hash}` } },
  });
  state.degradations.push(makeDegradation(`${state.filePath}:asset:${hash}`, "Qwen Code file asset preserved as an external reference", 1, "placeholder", "info", isImage ? "images.reference" : "artifacts"));
  return isImage ? { type: "image", assetId: asset.id, name: fallbackName } : { type: "artifact", assetId: asset.id, name: fallbackName, role: "attachment" };
}

function responseContent(state: ParseState, value: unknown): ContentBlock[] {
  if (typeof value === "string") return value ? [{ type: "text", text: value }] : [];
  if (Array.isArray(value)) return value.flatMap((item) => responseContent(state, item));
  if (isRecord(value)) {
    if (typeof value.output === "string") return [{ type: "text", text: value.output }];
    if (typeof value.content === "string") return [{ type: "text", text: value.content }];
    if (typeof value.text === "string" && (value.type === "text" || value.type === undefined)) return [{ type: "text", text: value.text }];
    if (value.content !== undefined) return responseContent(state, value.content);
    if (value.error !== undefined) return [{ type: "text", text: `Error: ${typeof value.error === "string" ? value.error : JSON.stringify(value.error)}` }];
    return [{ type: "text", text: JSON.stringify(value) }];
  }
  return value === undefined || value === null ? [] : [{ type: "text", text: String(value) }];
}

function transcriptContentToBlocks(state: ParseState, content: unknown, recordUuid: string): Block[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!isRecord(content)) return [];
  if (typeof content.content === "string") return content.content ? [{ type: "text", text: content.content }] : [];
  if (!Array.isArray(content.content)) return [];
  const blocks: Block[] = [];
  content.content.forEach((rawBlock, blockIndex) => {
    const block = isRecord(rawBlock) ? rawBlock : {};
    const blockName = `block-${blockIndex + 1}`;
    if (block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
      return;
    }
    if (block.type === "thinking") {
      blocks.push({
        type: "reasoning",
        text: typeof block.thinking === "string" ? block.thinking : undefined,
        ...(typeof block.signature === "string" ? { signature: block.signature } : {}),
        visibility: typeof block.thinking === "string" && block.thinking ? "plaintext" : "opaque",
      });
      return;
    }
    if (block.type === "tool_use") {
      const requestedId = typeof block.id === "string" && block.id ? block.id : `${recordUuid}:tool:${blockIndex}`;
      let id = requestedId;
      if (state.toolCalls.has(id)) {
        id = `${requestedId}:${recordUuid}:${blockIndex}`;
        state.degradations.push(makeDegradation(`${state.filePath}:${recordUuid}:tool:${requestedId}`, "Duplicate Qwen Code tool call id was renamed to keep HCP-1 identifiers unique", 1, "text-fallback", "warning", "tool.calls"));
      }
      const name = typeof block.name === "string" && block.name ? block.name : "tool";
      state.toolCalls.set(id, { name, matched: false });
      const byName = state.latestToolCallByName.get(name) ?? [];
      byName.push(id);
      state.latestToolCallByName.set(name, byName);
      blocks.push({ type: "tool_call", id, name, arguments: block.input ?? {} });
      return;
    }
    if (block.type === "tool_result") {
      const name = typeof block.name === "string" ? block.name : "tool";
      let id = typeof block.tool_use_id === "string" && block.tool_use_id ? block.tool_use_id : "";
      if (!id) {
        const candidates = state.latestToolCallByName.get(name) ?? [];
        id = candidates.reverse().find((candidate) => !state.toolCalls.get(candidate)?.matched) ?? "";
      }
      const call = id ? state.toolCalls.get(id) : undefined;
      if (!id || !call) {
        blocks.push({ type: "unknown", originalType: "qwen:orphan-tool-result", data: block });
        state.degradations.push(makeDegradation(`${state.filePath}:${recordUuid}:${blockName}`, "Qwen Code tool result has no preceding matching tool call", 1, "skip", "warning", "tool.results"));
        return;
      }
      call.matched = true;
      blocks.push({ type: "tool_result", toolCallId: id, content: responseContent(state, block.content), isError: block.is_error === true });
      return;
    }
    if (block.type === "image" && isRecord(block.source)) {
      const source = block.source;
      if (source.type === "base64" && typeof source.data === "string") {
        const result = inlineAsset(state, { mimeType: source.media_type ?? "image/png", data: source.data }, blockName);
        blocks.push(result.block);
        if (result.degradation) state.degradations.push(result.degradation);
        return;
      }
      if (source.type === "url" && typeof source.url === "string") {
        blocks.push(referenceAsset(state, { fileUri: source.url, mimeType: source.media_type ?? "image/*" }, blockName));
        return;
      }
    }
    blocks.push({ type: "unknown", originalType: `qwen:transcript:${String(block.type ?? "unknown")}`, data: block });
    state.degradations.push(makeDegradation(`${state.filePath}:${recordUuid}:${blockName}`, `Unsupported Qwen Code transcript content block: ${String(block.type ?? "unknown")}`));
  });
  return blocks;
}

function contentToBlocks(state: ParseState, content: unknown, recordUuid: string): Block[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!isRecord(content)) return [];
  if (Object.hasOwn(content, "content")) return transcriptContentToBlocks(state, content, recordUuid);
  if (!Array.isArray(content.parts)) return [];
  const blocks: Block[] = [];
  content.parts.forEach((rawPart, partIndex) => {
    const part = isRecord(rawPart) ? rawPart : {};
    const partName = `part-${partIndex + 1}`;
    if (typeof part.text === "string") {
      if (part.thought === true) {
        blocks.push({
          type: "reasoning",
          text: part.text || undefined,
          ...(typeof part.thoughtSignature === "string" ? { signature: part.thoughtSignature } : {}),
          visibility: part.text ? "plaintext" : "opaque",
        });
      } else {
        blocks.push({ type: "text", text: part.text });
      }
      return;
    }
    if (isRecord(part.functionCall)) {
      const call = part.functionCall;
      const requestedId = typeof call.id === "string" && call.id ? call.id : `${recordUuid}:call:${partIndex}`;
      let id = requestedId;
      if (state.toolCalls.has(id)) {
        id = `${requestedId}:${recordUuid}:${partIndex}`;
        state.degradations.push(makeDegradation(`${state.filePath}:${recordUuid}:tool:${requestedId}`, "Duplicate Qwen Code tool call id was renamed to keep HCP-1 identifiers unique", 1, "text-fallback", "warning", "tool.calls"));
      }
      const name = typeof call.name === "string" && call.name ? call.name : "tool";
      state.toolCalls.set(id, { name, matched: false });
      const byName = state.latestToolCallByName.get(name) ?? [];
      byName.push(id);
      state.latestToolCallByName.set(name, byName);
      blocks.push({ type: "tool_call", id, name, arguments: call.args ?? {} });
      return;
    }
    if (isRecord(part.functionResponse)) {
      const response = part.functionResponse;
      const name = typeof response.name === "string" ? response.name : "tool";
      let id = typeof response.id === "string" && response.id ? response.id : "";
      if (!id) {
        const candidates = state.latestToolCallByName.get(name) ?? [];
        id = candidates.reverse().find((candidate) => !state.toolCalls.get(candidate)?.matched) ?? "";
      }
      const call = id ? state.toolCalls.get(id) : undefined;
      if (!id || !call) {
        blocks.push({ type: "unknown", originalType: "qwen:orphan-tool-result", data: part });
        state.degradations.push(makeDegradation(`${state.filePath}:${recordUuid}:tool-result`, "Qwen Code tool result has no preceding matching tool call", 1, "skip", "warning", "tool.results"));
        return;
      }
      call.matched = true;
      const isError = Boolean(isRecord(response.response) && response.response.error !== undefined);
      blocks.push({ type: "tool_result", toolCallId: id, content: responseContent(state, response.response), isError });
      return;
    }
    if (isRecord(part.inlineData)) {
      const result = inlineAsset(state, part.inlineData, partName);
      blocks.push(result.block);
      if (result.degradation) state.degradations.push(result.degradation);
      return;
    }
    if (isRecord(part.fileData)) {
      blocks.push(referenceAsset(state, part.fileData, partName));
      return;
    }
    blocks.push({ type: "unknown", originalType: `qwen:${String(part.type ?? "unknown-part")}`, data: part });
    state.degradations.push(makeDegradation(`${state.filePath}:${recordUuid}:${partName}`, `Unsupported Qwen Code content part: ${String(part.type ?? "unknown")}`));
  });
  return blocks;
}

function usageFromMetadata(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const usage: Usage = {};
  const mapping: Array<[keyof Usage, string]> = [
    ["inputTokens", "promptTokenCount"],
    ["outputTokens", "candidatesTokenCount"],
    ["cachedInputTokens", "cachedContentTokenCount"],
    ["reasoningTokens", "thoughtsTokenCount"],
    ["totalTokens", "totalTokenCount"],
  ];
  for (const [target, source] of mapping) {
    const raw = value[source];
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) (usage as Json)[target] = Math.floor(raw);
  }
  if (Object.keys(usage).length === 0) return undefined;
  usage.extensions = { native: value };
  return usage;
}

function firstUserText(records: Json[]): string {
  for (const record of records) {
    if (record.type !== "user") continue;
    const payload = isRecord(record.systemPayload) ? record.systemPayload : undefined;
    if (payload && typeof payload.displayText === "string" && payload.displayText.trim()) return payload.displayText.trim();
    const text = textFromContent(record.message);
    if (text.trim()) return text.trim();
  }
  return "";
}

function buildEntries(records: Json[], state: ParseState): IREntry[] {
  const entries: IREntry[] = [];
  records.forEach((record, index) => {
    const type = String(record.type ?? "unknown");
    const subtype = typeof record.subtype === "string" ? record.subtype : undefined;
    if (type === "system" && subtype && METADATA_SUBTYPES.has(subtype)) return;
    let role: IREntry["role"] = type === "assistant" ? "assistant" : type === "user" || type === "tool_result" ? "user" : "system";
    let blocks: Block[] = [];
    if (type === "system") {
      blocks = [{ type: "unknown", originalType: `qwen:system:${subtype ?? "unknown"}`, data: record.systemPayload ?? record }];
      state.degradations.push(makeDegradation(`${state.filePath}:${String(record.uuid ?? index)}`, `Qwen Code system record preserved as opaque metadata: ${subtype ?? "unknown"}`, 1, "placeholder", "info"));
    } else if (type === "attachment") {
      const attachment = isRecord(record.attachment) ? record.attachment : record;
      blocks = [{ type: "unknown", originalType: "qwen:attachment", data: attachment }];
      state.degradations.push(makeDegradation(`${state.filePath}:${String(record.uuid ?? index)}`, "Qwen Code attachment entry preserved as opaque metadata", 1, "placeholder", "warning", "artifacts"));
    } else {
      blocks = contentToBlocks(state, record.message, String(record.uuid ?? `record-${index}`));
      if (role === "user" && isRecord(record.systemPayload) && typeof record.systemPayload.displayText === "string") {
        const displayText = record.systemPayload.displayText;
        const nonText = blocks.filter((block) => block.type !== "text");
        blocks = displayText ? [{ type: "text", text: displayText }, ...nonText] : nonText;
      }
    }
    const recordIsError = isRecord(record.toolCallResult) && ["error", "cancelled"].includes(String(record.toolCallResult.status));
    for (const block of blocks) {
      if (block.type === "tool_result" && recordIsError) block.isError = true;
    }
    entries.push({
      id: `entry-${String(record.uuid ?? `${state.sessionId}:${index}`)}`,
      seq: entries.length,
      role,
      blocks,
      createdAt: isoFromUnknown(record.timestamp),
      model: typeof record.model === "string" ? record.model : undefined,
      usage: usageFromMetadata(record.usageMetadata),
      source: {
        eventId: typeof record.uuid === "string" ? record.uuid : undefined,
        sequence: index,
        nativeType: `${type}${subtype ? `:${subtype}` : ""}`,
      },
      visibility: role === "system" || record.isSidechain === true ? "internal" : "model",
    });
  });
  return entries;
}

async function readTitleSidecar(filePath: string): Promise<TitleSidecar | undefined> {
  const sidecarPath = filePath.replace(/\.jsonl$/i, ".title.json");
  const value = await readJsonFile<Json>(sidecarPath);
  if (!value || value.version !== 1 || typeof value.displayName !== "string" || !value.displayName.trim()) return undefined;
  if (!["manual", "auto", "prompt"].includes(String(value.source))) return undefined;
  return {
    version: 1,
    displayName: value.displayName.trim(),
    source: value.source as TitleSidecar["source"],
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
  };
}

function projectBucketFromPath(filePath: string): string | undefined {
  const parts = filePath.split(/[\\/]/);
  const index = parts.lastIndexOf("projects");
  return index >= 0 && parts[index + 1] ? parts[index + 1] : undefined;
}

export async function parseQwenSession(
  filePath: string,
  root: string,
  bytes: Buffer,
  mtimeMs?: number,
): Promise<ParsedQwenSession> {
  const { records, degradations } = parseRecords(bytes.toString("utf8"), filePath);
  if (records.length === 0) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Qwen Code session has no valid JSONL records: ${filePath}`);
  }
  const profile = detectProfile(records, filePath);
  const first = records[0];
  const nativeId = safeNativeId(first.sessionId ?? path.basename(filePath, path.extname(filePath)), path.basename(filePath, path.extname(filePath)));
  const createdAt = isoFromUnknown(first.timestamp, mtimeMs ?? Date.now());
  const updatedAt = isoFromUnknown(records[records.length - 1]?.timestamp, mtimeMs ?? Date.parse(createdAt));
  const cwd = typeof first.cwd === "string" ? first.cwd : undefined;
  const gitBranch = typeof first.gitBranch === "string" ? first.gitBranch : undefined;
  const activeRecords = selectActiveRecords(records, profile, degradations, filePath);
  const sidecar = await readTitleSidecar(filePath);

  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  let lastPrompt: string | undefined;
  let summary: string | undefined;
  let titleSource: string | undefined;
  let parentSessionId: string | undefined;
  let forkedFrom: { sessionId: string; messageUuid: string } | undefined;
  let model: string | undefined;
  for (const record of records) {
    if (profile === "qwen-code-chat-v1" && record.type === "system" && record.subtype === "custom_title" && isRecord(record.systemPayload)) {
      if (typeof record.systemPayload.customTitle === "string") customTitle = record.systemPayload.customTitle;
      if (typeof record.systemPayload.titleSource === "string") titleSource = record.systemPayload.titleSource;
    } else if (profile === "qwen-code-transcript-v1") {
      if (record.type === "custom-title" && typeof record.customTitle === "string") { customTitle = record.customTitle; titleSource = "manual"; }
      if (record.type === "ai-title" && typeof record.aiTitle === "string") { aiTitle = record.aiTitle; titleSource ??= "auto"; }
      if (record.type === "last-prompt" && typeof record.lastPrompt === "string") lastPrompt = record.lastPrompt;
      if (record.type === "summary" && typeof record.summary === "string") summary = record.summary;
    }
    if (record.type === "system" && record.subtype === "parent_session" && isRecord(record.systemPayload) && typeof record.systemPayload.parentSessionId === "string") {
      parentSessionId = record.systemPayload.parentSessionId;
    }
    if (record.type === "system" && record.subtype === "session_model" && isRecord(record.systemPayload) && typeof record.systemPayload.modelId === "string") {
      model = record.systemPayload.modelId;
    }
    if (typeof record.model === "string") model = record.model;
    if (isRecord(record.forkedFrom) && typeof record.forkedFrom.sessionId === "string" && typeof record.forkedFrom.messageUuid === "string") {
      forkedFrom = { sessionId: record.forkedFrom.sessionId, messageUuid: record.forkedFrom.messageUuid };
    }
  }
  const prompt = firstUserText(activeRecords.length > 0 ? activeRecords : records);
  const transcriptTitle = customTitle ?? aiTitle ?? lastPrompt ?? summary;
  const sidecarTitle = sidecar && sidecar.source !== "prompt" ? sidecar.displayName : undefined;
  const title = normalizeTitle(transcriptTitle ?? sidecarTitle ?? (sidecar?.source === "prompt" ? sidecar.displayName : undefined) ?? prompt, nativeId);
  if (!transcriptTitle && sidecarTitle) titleSource = sidecar?.source;
  if (!transcriptTitle && !sidecarTitle && prompt) titleSource = "prompt";

  const state: ParseState = {
    sessionId: nativeId,
    filePath,
    assets: [],
    degradations,
    assetByKey: new Map(),
    toolCalls: new Map(),
    latestToolCallByName: new Map(),
  };
  const entries = buildEntries(activeRecords, state);
  const lifecycle = isArchivedSessionPath(filePath) ? "archived" : "active";
  const sessionKind: ParsedQwenSession["sessionKind"] = forkedFrom ? "fork" : activeRecords.some((record) => record.isSidechain === true) ? "subagent" : "main";
  const lineage: IR["session"]["lineage"] = forkedFrom
    ? { parentSessionId: forkedFrom.sessionId, relation: "fork", branchId: forkedFrom.messageUuid }
    : parentSessionId
      ? { parentSessionId, relation: "spawn" }
      : undefined;
  const bucket = projectBucketFromPath(filePath);
  const extensions: Record<string, unknown> = {
    parserProfile: profile,
    nativeFormat: profile,
    rawRecordCount: records.length,
    activeRecordCount: activeRecords.length,
    parsedEntryCount: entries.length,
    projectBucket: bucket,
    storageLayout: /[\\/]chats[\\/]/i.test(filePath) ? "chats" : "direct",
    titleSidecar: sidecar ?? null,
    titleSource: titleSource ?? null,
  };
  const metadata: Record<string, unknown> = {
    recordCount: records.length,
    activeRecordCount: activeRecords.length,
    parsedEntryCount: entries.length,
    projectBucket: bucket,
    gitBranch,
    version: typeof first.version === "string" ? first.version : undefined,
    titleSource: titleSource ?? null,
    promptId: typeof first.promptId === "string" ? first.promptId : undefined,
  };
  return {
    profile,
    nativeId,
    title,
    titleSource,
    createdAt,
    updatedAt,
    cwd,
    gitBranch,
    model,
    lifecycle,
    sessionKind,
    lineage,
    entries,
    assets: state.assets,
    degradations: state.degradations,
    metadata,
    extensions,
    rawRecordCount: records.length,
    activeRecordCount: activeRecords.length,
  };
}
