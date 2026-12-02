import { hashCanonical } from "@harnessbridge/protocol";
import type { Asset, Block, Degradation, IR } from "@harnessbridge/protocol";
import { isoTimestamp, makeDegradation, openCodeOrderedId, sha256Bytes, type Json } from "./common.js";
import { semanticExportHashV2 } from "./native-write-v2.js";

export interface OpenCodeWriteLayout {
  nativeId: string;
  projectId: string;
  cwd: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  version: string;
}

export interface SerializedOpenCodeSession {
  payload: Json;
  degradations: Degradation[];
  targetRecordCount: number;
  semanticHash: string;
  payloadHash: string;
  payloadSize: number;
}

function tokensFromUsage(ir: IR, entryUsage?: IR["entries"][number]["usage"]): Json {
  const input = Number(entryUsage?.inputTokens ?? 0);
  const output = Number(entryUsage?.outputTokens ?? 0);
  const reasoning = Number(entryUsage?.reasoningTokens ?? 0);
  const cacheRead = Number(entryUsage?.cachedInputTokens ?? 0);
  const cacheWrite = Number(entryUsage?.extensions?.cacheWriteTokens ?? 0);
  return {
    total: Number(entryUsage?.totalTokens ?? input + output + reasoning + cacheRead + cacheWrite),
    input,
    output,
    reasoning,
    cache: { read: cacheRead, write: cacheWrite },
  };
}

function toolOutputText(block: Extract<Block, { type: "tool_result" }>): string {
  return block.content.map((item) => {
    if (item.type === "text") return item.text;
    return JSON.stringify(item);
  }).join("\n");
}

function assetUrl(asset: Asset | undefined, degradations: Degradation[], assetId: string): { url: string; mime: string; filename: string } {
  if (!asset) {
    degradations.push(makeDegradation(`write:asset:${assetId}`, `Asset ${assetId} is missing from the IR; written as a reference placeholder.`, 1, "placeholder", "warning", "assets"));
    return { url: `asset:${assetId}`, mime: "application/octet-stream", filename: assetId };
  }
  if (asset.storage.mode === "inline") {
    return { url: `data:${asset.mediaType};base64,${asset.storage.inlineBase64}`, mime: asset.mediaType, filename: asset.name };
  }
  degradations.push(makeDegradation(`write:asset:${assetId}`, `Asset ${assetId} is written as an OpenCode file reference.`, 1, "placeholder", "info", asset.kind === "image" ? "images.reference" : "artifacts"));
  return { url: `asset:${assetId}`, mime: asset.mediaType, filename: asset.name };
}

export function semanticExportHash(payload: Json): string {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if (messages.some((message) => message && typeof message === "object" && typeof message.type === "string" && !message.info)) {
    return semanticExportHashV2(payload);
  }
  return hashCanonical(messages.map((message: Json) => {
    const info = message.info && typeof message.info === "object" ? message.info as Json : {};
    const parts = Array.isArray(message.parts) ? message.parts.filter((part: Json) => part.type !== "step-start" && part.type !== "step-finish") : [];
    return {
      id: info.id,
      role: info.role,
      parentID: info.parentID,
      parts: parts.map((part: Json) => ({
        id: part.id,
        type: part.type,
        text: part.text,
        reason: part.reason,
        tool: part.tool,
        callID: part.callID,
        state: part.state && typeof part.state === "object" ? {
          status: part.state.status,
          input: part.state.input,
          output: part.state.output,
          error: part.state.error,
        } : undefined,
        mime: part.mime,
        filename: part.filename,
        url: part.url,
        hash: part.hash,
        files: part.files,
        auto: part.auto,
        overflow: part.overflow,
      })),
    };
  }));
}

export function validateExportPayload(payload: Json): void {
  if (!payload.info || typeof payload.info !== "object" || typeof payload.info.id !== "string") {
    throw new Error("OpenCode export payload is missing info.id");
  }
  if (!Array.isArray(payload.messages)) throw new Error("OpenCode export payload messages must be an array");
  for (const message of payload.messages) {
    if (!message || typeof message !== "object" || !message.info || typeof message.info.id !== "string" || typeof message.info.role !== "string") {
      throw new Error("OpenCode export payload contains an invalid message");
    }
    if (!Array.isArray(message.parts)) throw new Error(`OpenCode export message ${message.info.id} is missing parts`);
  }
}

export function serializeOpenCodeSession(ir: IR, layout: OpenCodeWriteLayout): SerializedOpenCodeSession {
  const degradations: Degradation[] = [];
  const assets = new Map(ir.assets.map((asset) => [asset.id, asset]));
  const toolResults = new Map<string, Extract<Block, { type: "tool_result" }>>();
  for (const entry of ir.entries) {
    for (const block of entry.blocks) {
      if (block.type === "tool_result") toolResults.set(block.toolCallId, block);
    }
  }
  const consumedToolResults = new Set<string>();
  const messages: Json[] = [];
  const sessionId = layout.nativeId;
  let lastUserId: string | undefined;
  let partSequence = 0;
  let messageSequence = 0;
  let lastMessageTimestamp = 0;
  let lastPartTimestamp = 0;

  const nextPartTime = (base: number): { start: number; end: number } => {
    const start = Math.max(base, lastPartTimestamp + 1);
    lastPartTimestamp = start;
    return { start, end: start };
  };

  const makePart = (messageId: string, type: string, data: Json): Json => ({
    type,
    ...data,
    id: openCodeOrderedId("prt", `${sessionId}:${messageId}`, partSequence++),
    sessionID: sessionId,
    messageID: messageId,
  });

  const appendMessage = (entry: IR["entries"][number], role: "user" | "assistant", parts: Json[], createdAt: string, model?: string, messageId = openCodeOrderedId("msg", sessionId, messageSequence++)) => {
    const time = { created: Date.parse(createdAt) };
    if (role === "user") {
      messages.push({
        info: {
          id: messageId,
          sessionID: sessionId,
          role: "user",
          time,
          agent: "build",
          model: { providerID: "harnessbridge", modelID: model ?? "migrated" },
          summary: { diffs: [] },
        },
        parts,
      });
      lastUserId = messageId;
      return;
    }
    const tokens = tokensFromUsage(ir, entry.usage);
    messages.push({
      info: {
        id: messageId,
        sessionID: sessionId,
        role: "assistant",
        mode: "build",
        ...(lastUserId ? { parentID: lastUserId } : {}),
        time: { ...time, completed: Date.parse(createdAt) + 1 },
        agent: "build",
        path: { cwd: layout.cwd, root: layout.cwd },
        cost: 0,
        tokens,
        modelID: model ?? entry.model ?? "migrated",
        providerID: "harnessbridge",
        finish: entry.stopReason ?? "stop",
      },
      parts,
    });
  };

  for (const entry of ir.entries) {
    if (entry.blocks.length > 0 && entry.blocks.every((block) => block.type === "tool_result" && consumedToolResults.has(block.toolCallId))) {
      continue;
    }
    const originalCreatedAt = Date.parse(isoTimestamp(entry.createdAt, Date.parse(layout.createdAt)));
    const createdTimestamp = Math.max(originalCreatedAt, lastMessageTimestamp + 1);
    lastMessageTimestamp = createdTimestamp;
    const createdAt = new Date(createdTimestamp).toISOString();
    const nativeRole = entry.role === "assistant" ? "assistant" : "user";
    if (entry.role === "system") {
      degradations.push(makeDegradation(`write:entry:${entry.id}`, "OpenCode export messages support user/assistant roles; system entry is written as a user message with a [system] prefix.", 1, "text-fallback", "warning", "roles"));
    }
    const messageId = openCodeOrderedId("msg", sessionId, messageSequence++);
    const parts: Json[] = [];
    if (nativeRole === "assistant") parts.push(makePart(messageId, "step-start", {}));

    for (const block of entry.blocks) {
      if (block.type === "text") {
        const text = entry.role === "system" ? `[system]\n${block.text}` : block.text;
        parts.push(makePart(messageId, "text", { text, time: nextPartTime(Date.parse(createdAt)) }));
      } else if (block.type === "reasoning") {
        parts.push(makePart(messageId, "reasoning", {
          text: block.text ?? "",
          time: nextPartTime(Date.parse(createdAt)),
        }));
      } else if (block.type === "tool_call") {
        const result = toolResults.get(block.id);
        if (result) consumedToolResults.add(block.id);
        const stateTime = nextPartTime(Date.parse(createdAt));
        const state = result
          ? result.isError
            ? { status: "error", input: block.arguments ?? {}, error: toolOutputText(result), title: block.name, time: stateTime }
            : { status: "completed", input: block.arguments ?? {}, output: toolOutputText(result), metadata: {}, title: block.name, time: stateTime }
          : { status: "pending", input: block.arguments ?? {}, title: block.name, time: { start: stateTime.start } };
        parts.push(makePart(messageId, "tool", { tool: block.name, callID: block.id, state }));
      } else if (block.type === "tool_result") {
        if (consumedToolResults.has(block.toolCallId)) continue;
        parts.push(makePart(messageId, "tool", {
          tool: "tool",
          callID: block.toolCallId,
          state: block.isError
            ? { status: "error", input: {}, error: toolOutputText(block), title: "tool" }
            : { status: "completed", input: {}, output: toolOutputText(block), metadata: {}, title: "tool" },
        }));
      } else if (block.type === "image" || block.type === "artifact") {
        const asset = assetUrl(assets.get(block.assetId), degradations, block.assetId);
        parts.push(makePart(messageId, "file", { mime: asset.mime, filename: asset.filename, url: asset.url }));
      } else {
        const text = `[unknown:${block.originalType}]`;
        parts.push(makePart(messageId, "text", { text, time: nextPartTime(Date.parse(createdAt)) }));
        degradations.push(makeDegradation(`write:entry:${entry.id}`, `Unknown block ${block.originalType} is written as a text placeholder.`, 1, "text-fallback", "warning", "native"));
      }
    }

    if (entry.role === "system" && parts.filter((part) => part.type === "text").length === 0) {
      parts.push(makePart(messageId, "text", { text: "[system]", time: nextPartTime(Date.parse(createdAt)) }));
    } else if (parts.every((part) => part.type === "step-start")) {
      parts.push(makePart(messageId, "text", { text: "", time: nextPartTime(Date.parse(createdAt)) }));
    }
    if (nativeRole === "assistant") {
      const tokens = tokensFromUsage(ir, entry.usage);
      parts.push(makePart(messageId, "step-finish", { reason: entry.stopReason ?? "stop", tokens, cost: 0 }));
    }
    appendMessage(entry, nativeRole, parts, createdAt, entry.model ?? ir.session.model, messageId);
  }

  for (const checkpoint of ir.checkpoints ?? []) {
    const syntheticEntry: IR["entries"][number] = {
      id: `checkpoint:${checkpoint.id}`,
      seq: ir.entries.length,
      role: "user",
      blocks: [{ type: "text", text: checkpoint.summary }],
      createdAt: checkpoint.createdAt,
    };
    const originalCreatedAt = Date.parse(isoTimestamp(checkpoint.createdAt, Date.parse(layout.createdAt)));
    const createdTimestamp = Math.max(originalCreatedAt, lastMessageTimestamp + 1);
    lastMessageTimestamp = createdTimestamp;
    const createdAt = new Date(createdTimestamp).toISOString();
    const messageId = openCodeOrderedId("msg", sessionId, messageSequence++);
    const parts = [
      makePart(messageId, "text", { text: checkpoint.summary, time: nextPartTime(Date.parse(createdAt)) }),
      makePart(messageId, "compaction", { auto: true, overflow: false }),
    ];
    appendMessage(syntheticEntry, "user", parts, createdAt, checkpoint.model ?? ir.session.model, messageId);
    degradations.push(makeDegradation(`write:checkpoint:${checkpoint.id}`, "IR checkpoint is written as an OpenCode user compaction message with summary text.", 1, "text-fallback", "info", "compaction"));
  }

  const aggregate = ir.entries.reduce((acc, entry) => {
    const tokens = tokensFromUsage(ir, entry.usage);
    acc.input += Number(tokens.input);
    acc.output += Number(tokens.output);
    acc.reasoning += Number(tokens.reasoning);
    acc.cache.read += Number(tokens.cache.read);
    acc.cache.write += Number(tokens.cache.write);
    acc.total += Number(tokens.total);
    return acc;
  }, { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });

  const payload: Json = {
    info: {
      id: sessionId,
      slug: `migrated-${sha256Bytes(sessionId).slice(0, 8)}`,
      projectID: layout.projectId,
      directory: layout.cwd,
      path: "",
      title: layout.title,
      version: layout.version,
      summary: { additions: 0, deletions: 0, files: 0 },
      cost: 0,
      tokens: aggregate,
      time: { created: Date.parse(layout.createdAt), updated: Math.max(Date.parse(layout.updatedAt), lastMessageTimestamp) },
      ...(ir.session.lineage?.parentSessionId ? { parentID: ir.session.lineage.parentSessionId } : {}),
    },
    messages,
  };
  validateExportPayload(payload);
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  return {
    payload,
    degradations,
    targetRecordCount: messages.length + messages.reduce((count, message) => count + message.parts.length, 0),
    semanticHash: semanticExportHash(payload),
    payloadHash: sha256Bytes(text),
    payloadSize: Buffer.byteLength(text, "utf8"),
  };
}
