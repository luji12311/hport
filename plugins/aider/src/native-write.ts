import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import { hashCanonical } from "@harnessbridge/protocol";
import type { Degradation, IREntry, IR, PathRef, PlanWriteInput, SessionRef, WritePlan } from "@harnessbridge/protocol";
import {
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
import { parseAiderFile, type AiderSessionSegment } from "./parser.js";

export interface AiderWriteLayout {
  root: string;
  targetPath: string;
  manifestPath: string;
  nativeId: string;
  cwd: string;
  title: string;
  sourceFilePath: string;
}

export interface SerializedAiderSession {
  text: string;
  targetRecordCount: number;
  parsedEntryCount: number;
  degradations: Degradation[];
  parsed: AiderSessionSegment;
}

export interface AiderWriteCounts {
  sourceEntryCount: number;
  targetRecordCount: number;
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

function formatAiderTimestamp(value: number): string {
  const date = new Date(value);
  const pad = (input: number) => String(input).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function assertAiderSessionId(value: string): void {
  if (!SESSION_ID_RE.test(value)) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Aider target session id is invalid", {
      details: { nativeId: value, rule: "non-empty; alphanumeric, '-', '_' or '.'; starts and ends with an alphanumeric character" },
    });
  }
}

export async function resolveAiderWriteLayout(
  ctx: any,
  ir: IR,
  target: SessionRef,
  options?: PlanWriteInput["options"],
): Promise<AiderWriteLayout> {
  const home = getHome(ctx);
  const aiderHome = path.join(home, ".aider");
  const policy = (target.metadata?.policy ?? {}) as Json;
  const requestedRoot = nativePathValue(policy.root ?? target.metadata?.root, ctx);
  const root = path.resolve(requestedRoot || path.join(aiderHome, "harnessbridge"));
  if (!isPathInside(aiderHome, root)) {
    throw new PluginError(DomainCode.PERMISSION_DENIED, "Aider write root must stay inside ~/.aider", {
      details: { aiderHome, root },
    });
  }
  const nativeId = target.nativeId?.trim() || randomUUID();
  assertAiderSessionId(nativeId);
  const explicitPath = options?.targetPath?.trim() || nativePathValue(target.path, ctx);
  const targetPath = path.resolve(explicitPath || path.join(root, `${nativeId}.md`));
  const manifestPath = `${targetPath}.harnessbridge.manifest.json`;
  if (!isPathInside(root, targetPath) || !isPathInside(root, manifestPath)) {
    throw new PluginError(DomainCode.PERMISSION_DENIED, "Aider write path escapes the resolved ~/.aider root", {
      details: { root, targetPath, manifestPath },
    });
  }
  const cwd =
    nativePathValue(target.metadata?.cwd, ctx) ||
    ir.session.cwd?.absolutePath ||
    ir.session.projectRef?.rootPath?.absolutePath ||
    process.cwd();
  const sourceFilePath =
    (typeof ir.session.source.locator.filePath === "string" ? ir.session.source.locator.filePath : undefined) ||
    (typeof ir.session.source.locator.path === "string" ? ir.session.source.locator.path : undefined) ||
    "";
  return {
    root,
    targetPath,
    manifestPath,
    nativeId,
    cwd,
    title: normalizeTitle(ir.session.title ?? nativeId),
    sourceFilePath,
  };
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") return block.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function blockText(block: any): string {
  if (block.type === "text") return block.text ?? "";
  if (block.type === "reasoning") return `[Reasoning]\n${block.text ?? ""}`;
  if (block.type === "tool_call") return `[Tool: ${block.name}]\n\n\`\`\`json\n${JSON.stringify(block.arguments ?? {}, null, 2)}\n\`\`\``;
  if (block.type === "tool_result") return `[Tool result: ${block.toolCallId}]\n${textFromContent(block.content)}`;
  if (block.type === "image") return `[Image: ${block.assetId}]`;
  if (block.type === "artifact") return `[Artifact: ${block.assetId}]`;
  return `[${block.originalType ?? "unknown"}]\n${typeof block.data === "string" ? block.data : JSON.stringify(block.data ?? {})}`;
}

function entryText(entry: IREntry): string {
  return entry.blocks.map(blockText).filter(Boolean).join("\n\n");
}

function prefixLines(text: string, prefix: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  return lines.map((line) => `${prefix}${line}`).join("\n");
}

export function serializeAiderSession(ir: IR, layout: AiderWriteLayout): SerializedAiderSession {
  const degradations: Degradation[] = [];
  const baseMs = timestampMs(ir.session.createdAt) ?? Date.now();
  const chunks: string[] = [`# aider chat started at ${formatAiderTimestamp(baseMs)}`, ""];

  for (const entry of ir.entries) {
    const toolResults = entry.blocks.filter((block) => block.type === "tool_result");
    for (const block of toolResults) {
      if (block.type !== "tool_result") continue;
      const content = textFromContent(block.content) || "[empty tool result]";
      chunks.push(`${prefixLines(content, "> ")}  `, "");
      degradations.push(makeDegradation(
        `write:${entry.id}:${block.toolCallId}`,
        "Aider Markdown has no stable tool-call linkage; tool output is preserved with the official '> ' tool-output marker.",
        1,
        "text-fallback",
        "info",
        "tool.results",
      ));
    }
    const remaining = entry.blocks.filter((block) => block.type !== "tool_result");
    const text = remaining.map(blockText).filter(Boolean).join("\n\n");
    if (entry.role === "user") {
      const value = text || "<blank>";
      chunks.push(`${value.split(/\r?\n/).map((line) => `#### ${line}`).join("\n")}  `, "");
      continue;
    }
    if (entry.role === "system") {
      chunks.push(`${prefixLines(text || "[empty system message]", "> ")}  `, "");
      degradations.push(makeDegradation(
        `write:${entry.id}`,
        "Aider system messages are written as internal tool-output blocks and are excluded from the default official restore parser.",
        1,
        "text-fallback",
        "warning",
        "write",
      ));
      continue;
    }
    chunks.push(`${text || "[Empty assistant message]"}`, "", "");
    if (!text) {
      degradations.push(makeDegradation(`write:${entry.id}`, "Empty assistant message was preserved as a visible placeholder.", 1, "placeholder", "warning", "write"));
    }
  }

  const text = `${chunks.join("\n").trim()}\n`;
  const parsedFile = parseAiderFile(layout.targetPath, Buffer.from(text, "utf8"), layout.cwd, baseMs);
  const parsed = parsedFile.segments[0];
  if (!parsed || parsed.nativeId !== layout.nativeId) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Serialized Aider session failed native id readback", {
      details: { expectedId: layout.nativeId, actualId: parsed?.nativeId },
    });
  }
  return {
    text,
    targetRecordCount: ir.entries.length,
    parsedEntryCount: parsed.messages.length,
    degradations,
    parsed,
  };
}

export function computeAiderPlanHash(plan: WritePlan): string {
  const extensions = { ...(plan.extensions ?? {}) };
  delete extensions.planHash;
  return hashCanonical({ ...plan, extensions });
}

export function assertAiderPlanHash(plan: WritePlan, expected: string): void {
  const adapterHash = plan.extensions?.adapterPlanHash;
  if (typeof adapterHash === "string" && expected === plan.extensions?.planHash) return;
  const actual = computeAiderPlanHash(plan);
  if (actual !== expected) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "Aider write plan hash mismatch", {
      details: { expected, actual },
    });
  }
}

export async function assertAiderSourceUnchanged(plan: WritePlan, maxBytes: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const sourceFilePath = String(plan.extensions?.sourceFilePath ?? "");
  const expected = String(plan.extensions?.sourceRevisionHash ?? "");
  if (!sourceFilePath || !expected) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Aider write plan is missing source path or fingerprint");
  }
  const source = await readSourceFile(sourceFilePath, maxBytes, signal);
  const actual = sha256Bytes(source.bytes);
  if (actual !== expected) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "Aider source session changed after planning", {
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
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Aider staged artifact is not a file: ${filePath}`);
  }
  if (expectedSize !== undefined && stat.size !== expectedSize) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Aider staged artifact size changed: ${filePath}`, {
      details: { expected: expectedSize, actual: stat.size },
    });
  }
  const bytes = await fs.readFile(filePath);
  throwIfAborted(signal);
  const actual = sha256Bytes(bytes);
  if (actual !== expectedHash) {
    throw new PluginError(DomainCode.VERIFICATION_FAILED, `Aider staged artifact hash changed: ${filePath}`, {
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

export function buildAiderManifest(input: {
  operationId: string;
  plan: WritePlan;
  layout: AiderWriteLayout;
  sha256: string;
  size: number;
  state: "STAGED" | "COMMITTED";
  counts: AiderWriteCounts;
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
      format: "aider-chat-history-markdown-v1",
    },
    counts: input.counts,
    degradations: input.degradations,
    atomicPublish: {
      strategy: "same-directory-temp-fsync-rename",
      rollback: "delete-new-session-and-manifest",
    },
  };
}

export async function rollbackAiderJournal(journalPath: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const journal = await readJsonFile<Json>(journalPath, signal);
  if (journal.state === "ROLLED_BACK") return;
  if (journal.targetExisted === true || journal.manifestExisted === true) {
    throw new PluginError(DomainCode.ROLLBACK_NOT_SAFE, "Aider rollback refuses to remove a pre-existing target without a backup");
  }
  for (const key of ["targetPath", "manifestPath", "stagedPath", "stagedManifestPath", "finalManifestPath"]) {
    if (typeof journal[key] === "string" && journal[key]) await removeFileIfExists(String(journal[key]), signal);
  }
  journal.state = "ROLLED_BACK";
  journal.rolledBackAt = new Date().toISOString();
  journal.updatedAt = journal.rolledBackAt;
  await writeJsonAtomic(journalPath, journal, signal);
}

export function aiderCounts(ir: IR, serialized: SerializedAiderSession): AiderWriteCounts {
  return {
    sourceEntryCount: ir.entries.length,
    targetRecordCount: serialized.targetRecordCount,
    parsedEntryCount: serialized.parsedEntryCount,
  };
}