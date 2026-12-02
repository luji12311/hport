import type { Block, ContentBlock, Degradation, IR } from "@harnessbridge/protocol";
import { isoTimestamp, makeDegradation, safeJsonParse, timestampMs } from "./common.js";

export interface ParsedWorkBuddyTranscript {
  entries: IR["entries"];
  degradations: Degradation[];
  title?: string;
  cwd?: string;
  importedFrom?: string;
  importSourceKey?: string;
  recordCount: number;
  parsedEntryCount: number;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, any>;
  if (typeof record.text === "string") return record.text;
  if (typeof record.content === "string" || Array.isArray(record.content)) return textOf(record.content);
  return "";
}

function contentBlocks(value: unknown, onUnknown: () => void): ContentBlock[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) {
    const text = textOf(value);
    return text ? [{ type: "text", text }] : [];
  }
  const blocks: ContentBlock[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      blocks.push({ type: "text", text: item });
      continue;
    }
    if (!item || typeof item !== "object") {
      onUnknown();
      blocks.push({ type: "unknown", originalType: typeof item, data: item });
      continue;
    }
    const record = item as Record<string, any>;
    const type = typeof record.type === "string" ? record.type : "unknown";
    if (["input_text", "output_text", "reasoning_text", "text"].includes(type) && typeof record.text === "string") {
      blocks.push({ type: "text", text: record.text });
      continue;
    }
    if (typeof record.text === "string") {
      blocks.push({ type: "text", text: record.text });
      continue;
    }
    onUnknown();
    blocks.push({ type: "unknown", originalType: type, data: record });
  }
  return blocks;
}

function messageBlocks(value: unknown, onUnknown: () => void): Block[] {
  return contentBlocks(value, onUnknown).map((block) => block.type === "text"
    ? { type: "text" as const, text: block.text }
    : { type: "unknown" as const, originalType: block.type, data: block });
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== "string") return value ?? {};
  const parsed = safeJsonParse(value);
  return parsed === null ? value : parsed;
}

export function parseWorkBuddyTranscript(text: string, sessionId: string): ParsedWorkBuddyTranscript {
  const entries: IR["entries"] = [];
  const degradations: Degradation[] = [];
  const entryIds = new Set<string>();
  const toolCalls = new Set<string>();
  let title: string | undefined;
  let cwd: string | undefined;
  let importedFrom: string | undefined;
  let importSourceKey: string | undefined;
  let malformedLines = 0;
  let skippedInternal = 0;
  let skippedSnapshots = 0;
  let emptyMessages = 0;
  let orphanResults = 0;
  let duplicateCalls = 0;
  let unknownBlocks = 0;
  let unknownRecords = 0;
  let recordCount = 0;

  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    recordCount += 1;
    let record: any;
    try {
      record = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      malformedLines += 1;
      continue;
    }
    if (record.skipRun || record.isMeta || record.isCompactInternal || record.isCompacted) {
      skippedInternal += 1;
      continue;
    }
    const nativeType = typeof record.type === "string" ? record.type : "unknown";
    const timestamp = timestampMs(record.timestamp);
    if (record.type === "session-meta") {
      if (typeof record.meta?.cwd === "string") cwd = record.meta.cwd;
      if (typeof record.meta?.importedFrom === "string") importedFrom = record.meta.importedFrom;
      if (typeof record.meta?.importSourceKey === "string") importSourceKey = record.meta.importSourceKey;
      continue;
    }
    if (record.type === "custom-title") {
      if (typeof record.customTitle === "string" && record.customTitle.trim()) title = record.customTitle.trim();
      continue;
    }
    if (record.type === "ai-title") {
      if (!title && typeof record.aiTitle === "string" && record.aiTitle.trim()) title = record.aiTitle.trim();
      continue;
    }
    if (nativeType === "file-history-snapshot") {
      skippedSnapshots += 1;
      continue;
    }
    if (["last-prompt", "usage", "session-usage", "error"].includes(nativeType)) continue;

    let role: IR["entries"][number]["role"] = "assistant";
    let blocks: Block[] = [];
    if (nativeType === "message") {
      if (record.role === "user") role = "user";
      else if (record.role === "system") role = "system";
      else role = "assistant";
      blocks = messageBlocks(record.content, () => { unknownBlocks += 1; });
      if (blocks.length === 0) {
        emptyMessages += 1;
        continue;
      }
      if (!title && role === "user") {
        const candidate = textOf(record.content).replace(/\s+/g, " ").trim();
        if (candidate) title = candidate.slice(0, 160);
      }
    } else if (nativeType === "reasoning") {
      const raw = record.rawContent ?? record.content;
      const reasoningText = textOf(raw);
      if (reasoningText) blocks = [{ type: "reasoning", text: reasoningText, visibility: "plaintext" }];
      else if (typeof record.encrypted === "string" && record.encrypted) blocks = [{ type: "reasoning", encrypted: record.encrypted, visibility: "opaque" }];
      else {
        emptyMessages += 1;
        continue;
      }
    } else if (nativeType === "function_call") {
      const callId = typeof record.callId === "string" && record.callId
        ? record.callId
        : typeof record.call_id === "string" && record.call_id
          ? record.call_id
          : typeof record.id === "string" && record.id
            ? record.id
            : undefined;
      if (!callId) {
        orphanResults += 1;
        continue;
      }
      if (toolCalls.has(callId)) {
        duplicateCalls += 1;
        continue;
      }
      toolCalls.add(callId);
      const name = typeof record.name === "string" && record.name.trim()
        ? record.name.trim()
        : typeof record.toolName === "string" && record.toolName.trim()
          ? record.toolName.trim()
          : "tool";
      blocks = [{ type: "tool_call", id: callId, name, arguments: parseArguments(record.arguments ?? record.input) }];
    } else if (nativeType === "function_call_result") {
      const callId = typeof record.callId === "string" && record.callId
        ? record.callId
        : typeof record.call_id === "string" && record.call_id
          ? record.call_id
          : undefined;
      if (!callId || !toolCalls.has(callId)) {
        orphanResults += 1;
        continue;
      }
      const output = record.output ?? record.content;
      const resultContent = contentBlocks(output, () => { unknownBlocks += 1; });
      blocks = [{
        type: "tool_result",
        toolCallId: callId,
        content: resultContent.length > 0 ? resultContent : [{ type: "text", text: "" }],
        isError: record.status === "error",
      }];
    } else {
      unknownRecords += 1;
      continue;
    }

    const baseId = typeof record.id === "string" && record.id.trim() ? record.id.trim() : `wb:${sessionId}:record:${index}`;
    let entryId = baseId;
    if (entryIds.has(entryId)) entryId = `${baseId}:${index}`;
    entryIds.add(entryId);
    entries.push({
      id: entryId,
      seq: entries.length,
      role,
      blocks,
      ...(timestamp ? { createdAt: isoTimestamp(timestamp) } : {}),
      ...(typeof record.model === "string" && record.model ? { model: record.model } : {}),
      source: {
        eventId: typeof record.id === "string" ? record.id : undefined,
        sequence: index,
        nativeType,
      },
      visibility: role === "user" ? "user" : role === "system" || nativeType === "reasoning" ? "internal" : "model",
    });
  }

  if (malformedLines > 0) degradations.push(makeDegradation("transcript.lines", `Skipped ${malformedLines} malformed JSONL records.`, malformedLines, "skip", "warning", "read"));
  if (skippedInternal > 0) degradations.push(makeDegradation("transcript.internal", `Skipped ${skippedInternal} internal/compaction records marked by WorkBuddy.`, skippedInternal, "skip", "info", "read"));
  if (skippedSnapshots > 0) degradations.push(makeDegradation("transcript.file-history", `Skipped ${skippedSnapshots} file-history snapshot records that are not conversation entries.`, skippedSnapshots, "skip", "info", "read"));
  if (emptyMessages > 0) degradations.push(makeDegradation("transcript.empty", `Skipped ${emptyMessages} message/reasoning records without readable content.`, emptyMessages, "skip", "warning", "read"));
  if (orphanResults > 0) degradations.push(makeDegradation("transcript.tool-results", `Skipped ${orphanResults} tool calls/results without a usable callId or prior call.`, orphanResults, "skip", "warning", "read"));
  if (duplicateCalls > 0) degradations.push(makeDegradation("transcript.tool-calls", `Skipped ${duplicateCalls} duplicate tool call ids.`, duplicateCalls, "skip", "warning", "read"));
  if (unknownBlocks > 0) degradations.push(makeDegradation("transcript.content", `Preserved ${unknownBlocks} unknown content blocks as opaque data.`, unknownBlocks, "placeholder", "warning", "read"));
  if (unknownRecords > 0) degradations.push(makeDegradation("transcript.records", `Skipped ${unknownRecords} unknown WorkBuddy record types.`, unknownRecords, "skip", "warning", "read"));

  return {
    entries,
    degradations,
    title,
    cwd,
    importedFrom,
    importSourceKey,
    recordCount,
    parsedEntryCount: entries.length,
  };
}
