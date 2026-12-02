import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { IREntry, IR } from "@harnessbridge/protocol";
import {
  isoTimestamp,
  makeDegradation,
  normalizeTitle,
  sha256Bytes,
  timestampMs,
  toPathRef,
} from "./common.js";

export interface AiderMessage {
  role: "user" | "assistant" | "tool";
  content: string;
}

export interface AiderSessionSegment {
  nativeId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: AiderMessage[];
  rawText: string;
  startLine: number;
  endLine: number;
  segmentSha256: string;
  filePath: string;
  cwd: string;
}

export interface ParsedAiderFile {
  filePath: string;
  segments: AiderSessionSegment[];
  degradations: ReturnType<typeof makeDegradation>[];
}

export interface BuildAiderIROptions {
  pluginId: string;
  pluginVersion: string;
  nativeVersion?: string;
  filePath: string;
  root: string;
  bytes: Buffer;
  mtime: number;
  segment: AiderSessionSegment;
}

function parseHeaderTimestamp(value: string): number | undefined {
  const match = /^# aider chat started at (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(value);
  if (!match) return undefined;
  const parsed = Date.parse(match[1].replace(" ", "T"));
  return Number.isNaN(parsed) ? undefined : parsed;
}

export function splitAiderMessages(text: string): AiderMessage[] {
  const messages: AiderMessage[] = [];
  let user: string[] = [];
  let assistant: string[] = [];
  let tool: string[] = [];
  const lines = text.split(/(?<=\n)/);

  const append = (role: AiderMessage["role"], values: string[]): void => {
    const content = values.join("");
    if (content.trim()) messages.push({ role, content });
  };

  for (const line of lines) {
    if (line.startsWith("# ")) continue;
    if (line.startsWith("> ")) {
      append("assistant", assistant);
      assistant = [];
      append("user", user);
      user = [];
      tool.push(line.slice(2));
      continue;
    }
    if (line.startsWith("#### ")) {
      append("assistant", assistant);
      assistant = [];
      append("tool", tool);
      tool = [];
      user.push(line.slice(5));
      continue;
    }
    append("user", user);
    user = [];
    append("tool", tool);
    tool = [];
    assistant.push(line);
  }

  append("assistant", assistant);
  append("user", user);
  append("tool", tool);
  return messages;
}

export function parseAiderFile(filePath: string, bytes: Buffer, root: string, mtime: number): ParsedAiderFile {
  const text = bytes.toString("utf8");
  const lines = text.split(/\r?\n/);
  const headers: Array<{ index: number; timestamp?: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].startsWith("# aider chat started at ")) {
      headers.push({ index, timestamp: parseHeaderTimestamp(lines[index]) });
    }
  }
  if (headers.length === 0) headers.push({ index: 0, timestamp: mtime });
  const degradations: ParsedAiderFile["degradations"] = [];
  const segments: AiderSessionSegment[] = [];
  const baseName = path.basename(filePath).replace(/\.md$/i, "");
  const customFile = baseName !== ".aider.chat.history" && baseName !== "aider.chat.history";

  headers.forEach((header, segmentIndex) => {
    const end = headers[segmentIndex + 1]?.index ?? lines.length;
    const rawText = `${lines.slice(header.index, end).join("\n")}\n`;
    const messages = splitAiderMessages(rawText);
    const firstUser = messages.find((message) => message.role === "user")?.content.trim();
    const segmentHash = sha256Bytes(rawText).slice(0, 16);
    const nativeId = customFile
      ? headers.length === 1 ? baseName : `${baseName}-${segmentHash}`
      : `default-${segmentHash}`;
    const createdMs = header.timestamp ?? mtime;
    segments.push({
      nativeId,
      title: normalizeTitle(firstUser || baseName || nativeId),
      createdAt: isoTimestamp(createdMs, mtime),
      updatedAt: isoTimestamp(mtime, createdMs),
      messages,
      rawText,
      startLine: header.index + 1,
      endLine: end,
      segmentSha256: sha256Bytes(rawText),
      filePath,
      cwd: root,
    });
  });

  if (!text.trim()) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Aider history file is empty", { details: { filePath } });
  }
  if (segments.some((segment) => segment.messages.length === 0)) {
    degradations.push(makeDegradation(filePath, "Aider history contains a session segment without restorable messages.", 1, "text-fallback", "warning", "read"));
  }
  return { filePath, segments, degradations };
}

export function buildAiderIR(parsed: ParsedAiderFile, segment: AiderSessionSegment, options: BuildAiderIROptions): IR {
  const entries: IREntry[] = [];
  const degradations = [...parsed.degradations];
  segment.messages.forEach((message, index) => {
    if (message.role === "tool") {
      entries.push({
        id: `aider:${segment.nativeId}:${index}`,
        seq: entries.length,
        role: "system",
        blocks: [{ type: "text", text: message.content }],
        createdAt: segment.createdAt,
        source: { eventId: `line-${segment.startLine + index}`, sequence: index, nativeType: "aider:tool" },
        visibility: "internal",
      });
      degradations.push(makeDegradation(
        `${segment.filePath}:${segment.nativeId}:${index}`,
        "Aider tool output is preserved as internal system text; the official restore parser excludes tool-role messages by default.",
        1,
        "text-fallback",
        "info",
        "tool.results",
      ));
      return;
    }
    entries.push({
      id: `aider:${segment.nativeId}:${index}`,
      seq: entries.length,
      role: message.role,
      blocks: [{ type: "text", text: message.content }],
      createdAt: segment.createdAt,
      source: { eventId: `line-${segment.startLine + index}`, sequence: index, nativeType: `aider:${message.role}` },
      visibility: message.role === "user" ? "user" : "model",
    });
  });

  const sourceHash = sha256Bytes(options.bytes);
  const projectKey = `aider:${process.platform === "win32" ? segment.cwd.toLowerCase() : segment.cwd}`;
  return {
    irVersion: "1.0",
    session: {
      id: `aider:${segment.nativeId}`,
      source: {
        sourceInstanceId: "aider:local",
        pluginId: options.pluginId,
        pluginVersion: options.pluginVersion,
        harnessId: "aider",
        nativeId: segment.nativeId,
        nativeVersion: options.nativeVersion,
        locator: {
          kind: "aider-chat-history-markdown",
          filePath: options.filePath,
          sessionId: segment.nativeId,
          segmentStartLine: segment.startLine,
          segmentEndLine: segment.endLine,
          segmentSha256: segment.segmentSha256,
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
      title: segment.title,
      createdAt: segment.createdAt,
      updatedAt: segment.updatedAt,
      sessionKind: "main",
      lifecycle: "active",
      sourcePresence: "present",
      cwd: toPathRef(segment.cwd),
      projectRef: {
        stableProjectKey: projectKey,
        sourceInstanceId: "aider:local",
        name: path.basename(segment.cwd),
        rootPath: toPathRef(segment.cwd),
        observedPaths: [toPathRef(segment.cwd)],
        status: "active",
        confidence: 0.9,
      },
      metadata: {
        format: "aider-chat-history-markdown",
        segmentStartLine: segment.startLine,
        segmentEndLine: segment.endLine,
        segmentSha256: segment.segmentSha256,
        rawMessageCount: segment.messages.length,
      },
    },
    entries,
    assets: [],
    degradations,
    extensions: {
      filePath: options.filePath,
      root: options.root,
      nativeId: segment.nativeId,
      segmentStartLine: segment.startLine,
      segmentEndLine: segment.endLine,
      segmentSha256: segment.segmentSha256,
      rawMessageCount: segment.messages.length,
      parserProfile: "aider-chat-history-markdown-v1",
    },
  };
}