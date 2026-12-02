import { hashCanonical } from "@harnessbridge/protocol";
import type { Asset, Block, Degradation, IR } from "@harnessbridge/protocol";
import { isoTimestamp, makeDegradation, openCodeOrderedId, sha256Bytes, type Json } from "./common.js";
import type { OpenCodeWriteLayout, SerializedOpenCodeSession } from "./native-write.js";

function tokensFromUsage(ir: IR, usage?: IR["entries"][number]["usage"]): Json {
  const input = Number(usage?.inputTokens ?? 0);
  const output = Number(usage?.outputTokens ?? 0);
  const reasoning = Number(usage?.reasoningTokens ?? 0);
  const cacheRead = Number(usage?.cachedInputTokens ?? 0);
  const cacheWrite = Number(usage?.extensions?.cacheWriteTokens ?? 0);
  return { input, output, reasoning, cache: { read: cacheRead, write: cacheWrite } };
}

function modelRef(ir: IR, entry?: IR["entries"][number]): { id: string; providerID: string } {
  const value = entry?.model ?? ir.session.model ?? "harnessbridge/migrated";
  const slash = value.indexOf("/");
  return slash > 0 ? { id: value.slice(slash + 1), providerID: value.slice(0, slash) } : { id: value, providerID: "harnessbridge" };
}

function toolResultText(block: Extract<Block, { type: "tool_result" }>): string {
  return block.content.map((item) => item.type === "text" ? item.text : JSON.stringify(item)).join("\n");
}

function fileAttachment(asset: Asset | undefined, assetId: string, degradations: Degradation[]): Json {
  if (!asset) {
    degradations.push(makeDegradation(`write:asset:${assetId}`, `Asset ${assetId} is missing; written as an empty URI attachment.`, 1, "placeholder", "warning", "assets"));
    return { data: "", mime: "application/octet-stream", source: { type: "uri", uri: `asset:${assetId}` }, name: assetId };
  }
  if (asset.storage.mode === "inline") {
    return { data: asset.storage.inlineBase64, mime: asset.mediaType, source: { type: "inline" }, name: asset.name };
  }
  degradations.push(makeDegradation(`write:asset:${assetId}`, `Asset ${assetId} is written as a URI attachment without inline bytes.`, 1, "placeholder", "info", asset.kind === "image" ? "images.reference" : "artifacts"));
  return { data: "", mime: asset.mediaType, source: { type: "uri", uri: `asset:${assetId}` }, name: asset.name };
}

export function semanticExportHashV2(payload: Json): string {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  return hashCanonical(messages.map((message: Json) => ({
    id: message.id,
    type: message.type,
    text: message.text,
    summary: message.summary,
    status: message.status,
    content: Array.isArray(message.content) ? message.content.map((content: Json) => ({
      type: content.type,
      text: content.text,
      id: content.id,
      name: content.name,
      state: content.state && typeof content.state === "object" ? {
        status: content.state.status,
        input: content.state.input,
        content: content.state.content,
        error: content.state.error,
      } : undefined,
    })) : undefined,
    files: Array.isArray(message.files) ? message.files.map((file: Json) => ({ data: file.data, mime: file.mime, source: file.source, name: file.name })) : undefined,
  })));
}

export function serializeOpenCodeSessionV2(ir: IR, layout: OpenCodeWriteLayout): SerializedOpenCodeSession {
  const degradations: Degradation[] = [];
  const assets = new Map(ir.assets.map((asset) => [asset.id, asset]));
  const toolResults = new Map<string, Extract<Block, { type: "tool_result" }>>();
  for (const entry of ir.entries) {
    for (const block of entry.blocks) if (block.type === "tool_result") toolResults.set(block.toolCallId, block);
  }
  const consumedToolResults = new Set<string>();
  const messages: Json[] = [];
  let messageSequence = 0;
  let lastMessageTimestamp = 0;

  for (const entry of ir.entries) {
    if (entry.blocks.length > 0 && entry.blocks.every((block) => block.type === "tool_result" && consumedToolResults.has(block.toolCallId))) continue;
    const createdTimestamp = Math.max(Date.parse(isoTimestamp(entry.createdAt, Date.parse(layout.createdAt))), lastMessageTimestamp + 1);
    lastMessageTimestamp = createdTimestamp;
    const created = createdTimestamp;
    const id = openCodeOrderedId("msg", layout.nativeId, messageSequence++);
    const time = { created };

    if (entry.role === "system") {
      const text = entry.blocks.map((block) => block.type === "text" ? block.text : block.type === "reasoning" ? block.text ?? "" : `[${block.type}]`).join("\n");
      messages.push({ id, type: "system", time, text });
      degradations.push(makeDegradation(`write:entry:${entry.id}`, "IR system entry is written as an OpenCode system message.", 1, "lossless", "info"));
      continue;
    }

    if (entry.role === "user") {
      const textParts: string[] = [];
      const files: Json[] = [];
      for (const block of entry.blocks) {
        if (block.type === "text") textParts.push(block.text);
        else if (block.type === "image" || block.type === "artifact") files.push(fileAttachment(assets.get(block.assetId), block.assetId, degradations));
        else if (block.type === "tool_result") {
          if (!consumedToolResults.has(block.toolCallId)) textParts.push(`[tool-result:${block.toolCallId}]\n${toolResultText(block)}`);
        } else textParts.push(`[${block.type}]`);
      }
      messages.push({ id, type: "user", time, text: textParts.join("\n"), ...(files.length > 0 ? { files } : {}) });
      continue;
    }

    const content: Json[] = [];
    for (const block of entry.blocks) {
      if (block.type === "text") content.push({ type: "text", text: block.text });
      else if (block.type === "reasoning") content.push({ type: "reasoning", text: block.text ?? "", time: { created, completed: created } });
      else if (block.type === "tool_call") {
        const result = toolResults.get(block.id);
        if (result) consumedToolResults.add(block.id);
        const output = result ? toolResultText(result) : "";
        const state = result
          ? result.isError
            ? { status: "error", input: block.arguments ?? {}, error: { type: "ToolError", message: output || "tool failed" }, content: [{ type: "text", text: output }] }
            : { status: "completed", input: block.arguments ?? {}, content: [{ type: "text", text: output }], metadata: {} }
          : { status: "running", input: block.arguments ?? {}, metadata: {} };
        content.push({ type: "tool", id: block.id, name: block.name, state, time: { created, ran: created, completed: created + 1 } });
      } else if (block.type === "tool_result") {
        if (consumedToolResults.has(block.toolCallId)) continue;
        content.push({ type: "tool", id: block.toolCallId, name: "tool", state: { status: "completed", input: {}, content: [{ type: "text", text: toolResultText(block) }], metadata: {} }, time: { created, completed: created + 1 } });
      } else if (block.type === "image" || block.type === "artifact") {
        content.push({ type: "text", text: `[${block.type}:${block.assetId}]` });
        degradations.push(makeDegradation(`write:entry:${entry.id}`, `Assistant ${block.type} is written as a text reference because OpenCode assistant content only accepts text/reasoning/tool.`, 1, "text-fallback", "warning", block.type === "image" ? "images.reference" : "artifacts"));
      } else {
        content.push({ type: "text", text: `[unknown:${block.originalType}]` });
        degradations.push(makeDegradation(`write:entry:${entry.id}`, `Unknown block ${block.originalType} is written as text.`, 1, "text-fallback", "warning"));
      }
    }
    messages.push({
      id,
      type: "assistant",
      time: { created, completed: created + 1 },
      agent: "build",
      model: modelRef(ir, entry),
      content,
      finish: entry.stopReason ?? "stop",
      cost: 0,
      tokens: tokensFromUsage(ir, entry.usage),
    });
  }

  for (const checkpoint of ir.checkpoints ?? []) {
    const created = Math.max(Date.parse(isoTimestamp(checkpoint.createdAt, Date.parse(layout.createdAt))), lastMessageTimestamp + 1);
    lastMessageTimestamp = created;
    messages.push({
      id: openCodeOrderedId("msg", layout.nativeId, messageSequence++),
      type: "compaction",
      status: "completed",
      reason: "auto",
      summary: checkpoint.summary,
      time: { created },
    });
    degradations.push(makeDegradation(`write:checkpoint:${checkpoint.id}`, "IR checkpoint is written as a completed OpenCode compaction message.", 1, "lossless", "info", "compaction"));
  }

  const aggregate = ir.entries.reduce((acc, entry) => {
    const tokens = tokensFromUsage(ir, entry.usage);
    acc.input += Number(tokens.input);
    acc.output += Number(tokens.output);
    acc.reasoning += Number(tokens.reasoning);
    acc.cache.read += Number(tokens.cache.read);
    acc.cache.write += Number(tokens.cache.write);
    return acc;
  }, { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });

  const payload: Json = {
    info: {
      id: layout.nativeId,
      ...(ir.session.lineage?.parentSessionId ? { parentID: ir.session.lineage.parentSessionId } : {}),
      projectID: layout.projectId,
      agent: "build",
      model: modelRef(ir),
      cost: 0,
      tokens: aggregate,
      time: { created: Date.parse(layout.createdAt), updated: Math.max(Date.parse(layout.updatedAt), lastMessageTimestamp) },
      title: layout.title,
      location: { directory: layout.cwd },
    },
    messages,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  return {
    payload,
    degradations,
    targetRecordCount: messages.length + messages.reduce((count, message) => count + (Array.isArray(message.content) ? message.content.length : 0) + (Array.isArray(message.files) ? message.files.length : 0), 0),
    semanticHash: semanticExportHashV2(payload),
    payloadHash: sha256Bytes(text),
    payloadSize: Buffer.byteLength(text, "utf8"),
  };
}
