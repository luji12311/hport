import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type {
  Asset,
  Block,
  Checkpoint,
  ContentBlock,
  Degradation,
  IREntry,
  IR,
  Usage,
} from "@harnessbridge/protocol";
import {
  isoTimestamp,
  makeDegradation,
  normalizeTitle,
  sha256Bytes,
  timestampMs,
  toPathRef,
  type Json,
} from "./common.js";

export interface PiSessionHeader extends Json {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

export interface PiSessionEntry extends Json {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface PiSessionSummary {
  nativeId: string;
  title: string;
  name?: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  activeMessageCount: number;
  firstUserText: string;
  allMessagesText: string;
  model?: string;
  parentSession?: string;
  sourceVersion: number;
  normalizedVersion: number;
  branchCount: number;
}

export interface ParsedPiSession {
  header: PiSessionHeader;
  entries: PiSessionEntry[];
  activeBranch: PiSessionEntry[];
  leafId: string | null;
  summary: PiSessionSummary;
  degradations: Degradation[];
}

export interface BuildPiIROptions {
  pluginId: string;
  pluginVersion: string;
  nativeVersion?: string;
  filePath: string;
  root: string;
  bytes: Buffer;
  mtime: number;
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => String(block.text))
    .join("\n");
}

function fallbackTimestamp(entry: Json, header: PiSessionHeader): number {
  return timestampMs(entry.timestamp) ?? timestampMs(header.timestamp) ?? 0;
}

function migrateLegacyEntries(header: PiSessionHeader, entries: Json[], degradations: Degradation[], filePath: string): number {
  const sourceVersion = typeof header.version === "number" ? header.version : 1;
  let normalizedVersion = sourceVersion;
  if (sourceVersion < 2 || entries.some((entry) => typeof entry.id !== "string" || typeof entry.parentId === "undefined")) {
    const used = new Set<string>();
    let previousId: string | null = null;
    entries.forEach((entry, index) => {
      let id = typeof entry.id === "string" && entry.id ? entry.id : `legacy-${(index + 1).toString(16).padStart(4, "0")}`;
      while (used.has(id)) id = `${id}-${index + 1}`;
      used.add(id);
      entry.id = id;
      entry.parentId = sourceVersion < 2 || typeof entry.parentId === "undefined" ? previousId : entry.parentId;
      previousId = id;
      if (entry.type === "compaction" && typeof entry.firstKeptEntryIndex === "number") {
        const target = entries[entry.firstKeptEntryIndex];
        if (target && target.type !== "session" && typeof target.id === "string") entry.firstKeptEntryId = target.id;
        delete entry.firstKeptEntryIndex;
      }
    });
    header.version = 2;
    normalizedVersion = 2;
    degradations.push(makeDegradation(
      `${filePath}:header`,
      `Pi session v${sourceVersion} was normalized in memory to the v2 tree layout; the source file was not modified.`,
      1,
      "text-fallback",
      "info",
      "branching",
    ));
  }
  if (normalizedVersion < 3) {
    for (const entry of entries) {
      if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "hookMessage") {
        entry.message.role = "custom";
      }
    }
    header.version = 3;
    normalizedVersion = 3;
  }
  return normalizedVersion;
}

export function parsePiSession(filePath: string, bytes: Buffer): ParsedPiSession {
  const degradations: Degradation[] = [];
  const lines = bytes.toString("utf8").split(/\r?\n/);
  const records: Array<{ value: Json; line: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (!isRecord(value)) throw new Error("JSONL record is not an object");
      records.push({ value, line: index + 1 });
    } catch (error) {
      degradations.push(makeDegradation(
        `${filePath}:${index + 1}`,
        `Skipped malformed Pi JSONL record: ${error instanceof Error ? error.message : String(error)}`,
        1,
        "skip",
        "warning",
        "read",
      ));
    }
  }
  const headerRecord = records[0]?.value;
  if (!headerRecord || headerRecord.type !== "session") {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Pi session header is missing or invalid", {
      details: { filePath },
    });
  }
  const header = headerRecord as PiSessionHeader;
  if (typeof header.id !== "string" || !header.id) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Pi session header has no id", { details: { filePath } });
  }
  const rawEntries = records.slice(1).map((record) => record.value);
  const sourceVersion = typeof header.version === "number" ? header.version : 1;
  const normalizedVersion = migrateLegacyEntries(header, rawEntries, degradations, filePath);
  const seenIds = new Set<string>();
  const entries: PiSessionEntry[] = [];
  for (const rawEntry of rawEntries) {
    const entry = rawEntry as PiSessionEntry;
    if (typeof entry.type !== "string") entry.type = "unknown";
    if (typeof entry.id !== "string" || !entry.id) entry.id = `entry-${entries.length + 1}`;
    if (seenIds.has(entry.id)) {
      degradations.push(makeDegradation(
        `${filePath}:${entry.id}`,
        `Skipped duplicate Pi entry id: ${entry.id}`,
        1,
        "skip",
        "warning",
        "read",
      ));
      continue;
    }
    seenIds.add(entry.id);
    entries.push(entry);
  }

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const leafId = entries.at(-1)?.id ?? null;
  const reversedPath: PiSessionEntry[] = [];
  const pathIds = new Set<string>();
  let current = leafId ? byId.get(leafId) : undefined;
  while (current) {
    if (pathIds.has(current.id)) {
      degradations.push(makeDegradation(`${filePath}:${current.id}`, "Pi active branch contains a parent cycle.", 1, "skip", "warning", "branching"));
      break;
    }
    pathIds.add(current.id);
    reversedPath.push(current);
    if (current.parentId === null || typeof current.parentId === "undefined") break;
    const parent = byId.get(current.parentId);
    if (!parent) {
      degradations.push(makeDegradation(
        `${filePath}:${current.id}`,
        `Pi active branch references missing parent ${String(current.parentId)}.`,
        1,
        "skip",
        "warning",
        "branching",
      ));
      break;
    }
    current = parent;
  }
  const activeBranch = reversedPath.reverse();

  let name: string | undefined;
  let firstUserText = "";
  const allMessages: string[] = [];
  let messageCount = 0;
  let latestActivity = 0;
  let latestModel: string | undefined;
  for (const entry of entries) {
    const entryTime = timestampMs(entry.timestamp) ?? 0;
    latestActivity = Math.max(latestActivity, entryTime);
    if (entry.type === "session_info") {
      name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
    }
    if (entry.type === "model_change" && typeof entry.modelId === "string") latestModel = entry.modelId;
    if (entry.type !== "message" || !isRecord(entry.message)) continue;
    messageCount += 1;
    const message = entry.message;
    const role = String(message.role ?? "");
    const text = textFromContent(message.content);
    if ((role === "user" || role === "assistant") && text) {
      allMessages.push(text);
      if (role === "user" && !firstUserText) firstUserText = text;
    }
    if (role === "user" || role === "assistant") {
      latestActivity = Math.max(latestActivity, timestampMs(message.timestamp) ?? 0);
    }
    if (role === "assistant" && typeof message.model === "string") latestModel = message.model;
  }

  let activeModel: string | undefined;
  let latestThinkingLevel: string | undefined;
  for (let index = activeBranch.length - 1; index >= 0; index -= 1) {
    const entry = activeBranch[index];
    if (!activeModel && entry.type === "model_change" && typeof entry.modelId === "string") activeModel = entry.modelId;
    if (!activeModel && entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant" && typeof entry.message.model === "string") {
      activeModel = entry.message.model;
    }
    if (!latestThinkingLevel && entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
      latestThinkingLevel = entry.thinkingLevel;
    }
  }

  const createdMs = timestampMs(header.timestamp) ?? 0;
  const createdAt = isoTimestamp(header.timestamp, 0);
  const updatedAt = isoTimestamp(latestActivity || createdMs, createdMs);
  const nativeId = header.id;
  const summary: PiSessionSummary = {
    nativeId,
    title: normalizeTitle(name || firstUserText || nativeId),
    ...(name ? { name } : {}),
    cwd: typeof header.cwd === "string" ? header.cwd : "",
    createdAt,
    updatedAt,
    messageCount,
    activeMessageCount: activeBranch.filter((entry) => entry.type === "message").length,
    firstUserText,
    allMessagesText: allMessages.join(" "),
    ...(activeModel ?? latestModel ? { model: activeModel ?? latestModel } : {}),
    ...(typeof header.parentSession === "string" ? { parentSession: header.parentSession } : {}),
    sourceVersion,
    normalizedVersion,
    branchCount: entries.filter((entry) => entry.parentId === null || !byId.has(entry.parentId)).length,
  };
  return { header, entries, activeBranch, leafId, summary, degradations };
}

interface ContentMapContext {
  filePath: string;
  entryId: string;
  assets: Asset[];
  assetByKey: Map<string, string>;
  degradations: Degradation[];
  seenToolCalls: Set<string>;
}

function imageExtension(mediaType: string): string {
  if (mediaType === "image/png") return "png";
  if (mediaType === "image/jpeg") return "jpg";
  if (mediaType === "image/webp") return "webp";
  if (mediaType === "image/gif") return "gif";
  return "bin";
}

function ensureImageAsset(data: unknown, mimeType: unknown, context: ContentMapContext): string | null {
  if (typeof data !== "string" || !data) {
    context.degradations.push(makeDegradation(
      `${context.filePath}:${context.entryId}`,
      "Pi image block has no inline base64 data.",
      1,
      "placeholder",
      "warning",
      "images.inline",
    ));
    return null;
  }
  const mediaType = typeof mimeType === "string" && mimeType ? mimeType : "application/octet-stream";
  const bytes = Buffer.from(data, "base64");
  const sha256 = sha256Bytes(bytes);
  const key = `${sha256}:${mediaType}`;
  const existing = context.assetByKey.get(key);
  if (existing) return existing;
  const assetId = `pi-image-${sha256.slice(0, 16)}-${sha256Bytes(mediaType).slice(0, 8)}`;
  const inline = bytes.length <= 256 * 1024;
  const asset: Asset = {
    id: assetId,
    kind: "image",
    name: `image-${context.assets.length + 1}.${imageExtension(mediaType)}`,
    mediaType,
    size: bytes.length,
    sha256,
    storage: inline
      ? { mode: "inline", inlineBase64: data }
      : { mode: "missing", missingReason: "Pi inline image exceeds the HCP-1 256 KiB inline asset limit; transfer through an asset gateway." },
  };
  context.assets.push(asset);
  context.assetByKey.set(key, assetId);
  if (!inline) {
    context.degradations.push(makeDegradation(
      `${context.filePath}:${context.entryId}`,
      asset.storage.mode === "missing" ? asset.storage.missingReason : "Pi image was degraded.",
      1,
      "placeholder",
      "warning",
      "images.inline",
      { assetId, size: bytes.length },
    ));
  }
  return assetId;
}

function mapPiContent(content: unknown, role: string, context: ContentMapContext): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) {
    return [{ type: "unknown", originalType: `pi:${role}:content`, data: content }];
  }
  const blocks: Block[] = [];
  content.forEach((value, index) => {
    if (typeof value === "string") {
      blocks.push({ type: "text", text: value });
      return;
    }
    if (!isRecord(value)) {
      blocks.push({ type: "unknown", originalType: `pi:${role}:block-${index}`, data: value });
      return;
    }
    if (value.type === "text" && typeof value.text === "string") {
      blocks.push({ type: "text", text: value.text });
      return;
    }
    if (value.type === "image") {
      const assetId = ensureImageAsset(value.data, value.mimeType, context);
      if (assetId) blocks.push({ type: "image", assetId, altText: typeof value.altText === "string" ? value.altText : undefined });
      else blocks.push({ type: "unknown", originalType: "pi:image", data: value });
      return;
    }
    if (value.type === "thinking" && role === "assistant") {
      const thinking = typeof value.thinking === "string" ? value.thinking : undefined;
      const signature = typeof value.thinkingSignature === "string" ? value.thinkingSignature : undefined;
      const redacted = value.redacted === true;
      blocks.push({
        type: "reasoning",
        text: thinking,
        encrypted: signature,
        signature,
        visibility: redacted ? "redacted" : thinking ? "plaintext" : "opaque",
      });
      return;
    }
    if (value.type === "toolCall" && role === "assistant") {
      const nativeId = typeof value.id === "string" && value.id ? value.id : `pi-tool-${context.entryId}-${index}`;
      if (context.seenToolCalls.has(nativeId)) {
        blocks.push({ type: "unknown", originalType: "pi:duplicate-tool-call", data: value });
        context.degradations.push(makeDegradation(
          `${context.filePath}:${context.entryId}`,
          `Duplicate Pi tool call id was preserved as unknown content: ${nativeId}`,
          1,
          "placeholder",
          "warning",
          "tool.calls",
        ));
      } else {
        context.seenToolCalls.add(nativeId);
        blocks.push({
          type: "tool_call",
          id: nativeId,
          name: typeof value.name === "string" && value.name ? value.name : "tool",
          arguments: isRecord(value.arguments) ? value.arguments : value.arguments ?? {},
        });
      }
      return;
    }
    blocks.push({ type: "unknown", originalType: `pi:${String(value.type ?? "unknown")}`, data: value });
  });
  return blocks;
}

function mapUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const usage: Usage = {};
  if (typeof value.input === "number") usage.inputTokens = value.input;
  if (typeof value.output === "number") usage.outputTokens = value.output;
  if (typeof value.cacheRead === "number") usage.cachedInputTokens = value.cacheRead;
  if (typeof value.reasoning === "number") usage.reasoningTokens = value.reasoning;
  if (typeof value.totalTokens === "number") usage.totalTokens = value.totalTokens;
  if (typeof value.cacheWrite === "number" || isRecord(value.cost)) {
    usage.extensions = {
      ...(typeof value.cacheWrite === "number" ? { cacheWrite: value.cacheWrite } : {}),
      ...(isRecord(value.cost) ? { cost: value.cost } : {}),
    };
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

export function buildPiIR(parsed: ParsedPiSession, options: BuildPiIROptions): IR {
  const entries: IREntry[] = [];
  const assets: Asset[] = [];
  const checkpoints: Checkpoint[] = [];
  const degradations = [...parsed.degradations];
  const seenToolCalls = new Set<string>();
  const assetByKey = new Map<string, string>();
  const entryIds = new Set<string>();
  const sequenceById = new Map(parsed.entries.map((entry, index) => [entry.id, index]));
  const sourceHash = sha256Bytes(options.bytes);
  const createdMs = timestampMs(parsed.header.timestamp) ?? 0;

  function pushEntry(input: Omit<IREntry, "id" | "seq"> & { id?: string }): void {
    const baseId = input.id ?? `pi:${input.source?.eventId ?? `entry-${entries.length + 1}`}`;
    let id = baseId;
    let suffix = 1;
    while (entryIds.has(id)) {
      id = `${baseId}:${suffix}`;
      suffix += 1;
    }
    entryIds.add(id);
    entries.push({ ...input, id, seq: entries.length });
  }

  function mapContent(entry: PiSessionEntry, content: unknown, role: string): Block[] {
    return mapPiContent(content, role, {
      filePath: options.filePath,
      entryId: entry.id,
      assets,
      assetByKey,
      degradations,
      seenToolCalls,
    });
  }

  for (const entry of parsed.activeBranch) {
    const fallbackTime = fallbackTimestamp(entry, parsed.header);
    if (entry.type === "message" && isRecord(entry.message)) {
      const message = entry.message;
      const role = String(message.role ?? "unknown");
      if (role === "bashExecution") {
        const command = typeof message.command === "string" ? message.command : "";
        const output = typeof message.output === "string" ? message.output : "";
        const text = [`Ran \`${command}\``, "```", output, "```"].join("\n");
        pushEntry({
          role: "user",
          blocks: [{ type: "text", text }],
          createdAt: isoTimestamp(message.timestamp, fallbackTime),
          source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: "message:bashExecution" },
          visibility: message.excludeFromContext === true ? "internal" : "model",
        });
        if (message.truncated === true) {
          degradations.push(makeDegradation(
            `${options.filePath}:${entry.id}`,
            "Pi bash execution output was truncated by the source runtime.",
            1,
            "text-fallback",
            "warning",
            "read",
          ));
        }
        continue;
      }
      if (role === "branchSummary" || role === "compactionSummary") {
        pushEntry({
          role: "system",
          blocks: [{ type: "text", text: typeof message.summary === "string" ? message.summary : "" }],
          createdAt: isoTimestamp(message.timestamp, fallbackTime),
          source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: `message:${role}` },
          visibility: "internal",
        });
        continue;
      }
      if (role === "toolResult") {
        const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
        const mapped = mapContent(entry, message.content, "toolResult");
        if (toolCallId && seenToolCalls.has(toolCallId)) {
          pushEntry({
            role: "user",
            blocks: [{ type: "tool_result", toolCallId, content: mapped as ContentBlock[], isError: message.isError === true }],
            createdAt: isoTimestamp(message.timestamp, fallbackTime),
            usage: mapUsage(message.usage),
            source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: "message:toolResult" },
            visibility: "model",
          });
        } else {
          pushEntry({
            role: "user",
            blocks: [{ type: "unknown", originalType: "pi:orphan-tool-result", data: message }],
            createdAt: isoTimestamp(message.timestamp, fallbackTime),
            source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: "message:toolResult" },
            visibility: "model",
          });
          degradations.push(makeDegradation(
            `${options.filePath}:${entry.id}`,
            `Pi tool result has no preceding active-branch tool call: ${toolCallId || "(missing id)"}`,
            1,
            "placeholder",
            "warning",
            "tool.results",
          ));
        }
        continue;
      }
      const normalizedRole = role === "hookMessage" || role === "custom" ? "user" : role;
      if (!["system", "user", "assistant"].includes(normalizedRole)) {
        pushEntry({
          role: "system",
          blocks: [{ type: "unknown", originalType: `pi:message-role:${role}`, data: message }],
          createdAt: isoTimestamp(message.timestamp, fallbackTime),
          source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: `message:${role}` },
          visibility: "internal",
        });
        degradations.push(makeDegradation(
          `${options.filePath}:${entry.id}`,
          `Unknown Pi message role was preserved as system unknown content: ${role}`,
          1,
          "placeholder",
          "warning",
          "read",
        ));
        continue;
      }
      const blocks = mapContent(entry, message.content, normalizedRole);
      if (normalizedRole === "assistant" && blocks.length === 0 && typeof message.errorMessage === "string") {
        blocks.push({ type: "text", text: message.errorMessage });
      }
      pushEntry({
        role: normalizedRole as IREntry["role"],
        blocks,
        createdAt: isoTimestamp(message.timestamp, fallbackTime),
        model: typeof message.model === "string" ? message.model : undefined,
        stopReason: typeof message.stopReason === "string" ? message.stopReason : undefined,
        usage: mapUsage(message.usage),
        source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: `message:${role}` },
        visibility: normalizedRole === "system" || (role === "custom" && message.display === false) ? "internal" : "model",
      });
      continue;
    }
    if (entry.type === "compaction") {
      const summary = typeof entry.summary === "string" ? entry.summary : "";
      const checkpointId = `pi-compaction:${entry.id}`;
      checkpoints.push({
        id: checkpointId,
        summary,
        coversEntryIds: entries.map((item) => item.id),
        createdAt: isoTimestamp(entry.timestamp, createdMs),
      });
      pushEntry({
        role: "system",
        blocks: [{ type: "text", text: summary }],
        createdAt: isoTimestamp(entry.timestamp, createdMs),
        source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: "compaction" },
        visibility: "internal",
      });
      continue;
    }
    if (entry.type === "branch_summary") {
      pushEntry({
        role: "system",
        blocks: [{ type: "text", text: typeof entry.summary === "string" ? entry.summary : "" }],
        createdAt: isoTimestamp(entry.timestamp, createdMs),
        source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: "branch_summary" },
        visibility: "internal",
      });
      continue;
    }
    if (entry.type === "custom_message") {
      pushEntry({
        role: "user",
        blocks: mapContent(entry, entry.content, "user"),
        createdAt: isoTimestamp(entry.timestamp, createdMs),
        source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: "custom_message" },
        visibility: entry.display === false ? "internal" : "model",
      });
      continue;
    }
    if (entry.type === "context_edit") {
      degradations.push(makeDegradation(
        `${options.filePath}:${entry.id}`,
        "Pi context_edit affects future model context but not raw UI/export history; the raw target entry was preserved.",
        1,
        "lossless",
        "info",
        "read",
        { targetId: entry.targetId },
      ));
      continue;
    }
    if (["session_info", "model_change", "thinking_level_change", "usage", "custom", "label"].includes(entry.type)) continue;
    pushEntry({
      role: "system",
      blocks: [{ type: "unknown", originalType: `pi:${entry.type}`, data: entry }],
      createdAt: isoTimestamp(entry.timestamp, createdMs),
      source: { eventId: entry.id, sequence: sequenceById.get(entry.id), nativeType: entry.type },
      visibility: "internal",
    });
    degradations.push(makeDegradation(
      `${options.filePath}:${entry.id}`,
      `Unknown Pi entry type was preserved as system unknown content: ${entry.type}`,
      1,
      "placeholder",
      "warning",
      "read",
    ));
  }

  const cwd = parsed.summary.cwd;
  const projectKey = cwd ? `pi:${process.platform === "win32" ? cwd.toLowerCase() : cwd}` : `pi:${parsed.summary.nativeId}`;
  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: `pi:${parsed.summary.nativeId}`,
      source: {
        sourceInstanceId: "pi:local",
        pluginId: options.pluginId,
        pluginVersion: options.pluginVersion,
        harnessId: "pi",
        nativeId: parsed.summary.nativeId,
        nativeVersion: options.nativeVersion,
        locator: {
          kind: "pi-session-jsonl",
          filePath: options.filePath,
          sessionId: parsed.summary.nativeId,
          leafId: parsed.leafId,
          sessionVersion: parsed.summary.normalizedVersion,
        },
        sourceRoot: toPathRef(options.root),
        pathNamespace: toPathRef(options.root).namespace,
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
      sessionKind: parsed.summary.parentSession ? "fork" : "main",
      lifecycle: "active",
      sourcePresence: "present",
      ...(cwd ? { cwd: toPathRef(cwd) } : {}),
      projectRef: {
        stableProjectKey: projectKey,
        sourceInstanceId: "pi:local",
        name: cwd ? path.basename(cwd) : undefined,
        ...(cwd ? { rootPath: toPathRef(cwd) } : {}),
        observedPaths: cwd ? [toPathRef(cwd)] : [],
        status: "active",
        confidence: cwd ? 0.95 : 0.5,
      },
      model: parsed.summary.model,
      ...(parsed.summary.parentSession
        ? { lineage: { parentSessionId: parsed.summary.parentSession, relation: "fork" as const } }
        : {}),
      metadata: {
        format: "pi-session-jsonl",
        sessionVersion: parsed.summary.normalizedVersion,
        sourceSessionVersion: parsed.summary.sourceVersion,
        leafId: parsed.leafId,
        rawEntryCount: parsed.entries.length,
        rawMessageCount: parsed.summary.messageCount,
        activeBranchEntryCount: parsed.activeBranch.length,
        activeMessageCount: parsed.summary.activeMessageCount,
        branchCount: parsed.summary.branchCount,
        ...(parsed.summary.name ? { sessionName: parsed.summary.name } : {}),
      },
    },
    entries,
    assets,
    ...(checkpoints.length > 0 ? { checkpoints } : {}),
    degradations,
    extensions: {
      format: "pi-session-jsonl",
      sessionVersion: parsed.summary.normalizedVersion,
      sourceSessionVersion: parsed.summary.sourceVersion,
      leafId: parsed.leafId,
      rawEntryCount: parsed.entries.length,
      rawMessageCount: parsed.summary.messageCount,
      activeBranchEntryCount: parsed.activeBranch.length,
      activeMessageCount: parsed.summary.activeMessageCount,
      branchCount: parsed.summary.branchCount,
      root: options.root,
      cwd,
    },
  };
  return ir;
}
