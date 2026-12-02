import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { defineAdapter, DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { BeginWriteOptions, CommitWriteOptions, PluginContext } from "@harnessbridge/plugin-sdk";
import { hashCanonical, IRSchema, ManifestSchema } from "@harnessbridge/protocol";
import type {
  AdapterManifest,
  Degradation,
  HarnessDetection,
  IR,
  OperationStatus,
  PathRef,
  PlanWriteInput,
  ReadSessionResult,
  ResumePlan,
  SessionPage,
  SessionQuery,
  SessionRef,
  SessionSummary,
  VerificationReport,
  WriteOperation,
  WritePlan,
  WriteResult,
} from "@harnessbridge/protocol";
import {
  handoffMarkdown,
  isFile,
  isPathInside,
  isoTimestamp,
  pathExists,
  pathRefToNative,
  readSourceFile,
  sha256Bytes,
  throwIfAborted,
  toPathRef,
  type Json,
} from "./common.js";
import { discoverContinueRoot, rootPathRef, type ContinueRoot } from "./discovery.js";
import {
  assertContinuePlanHash,
  assertContinueSourceUnchanged,
  assertContinueSessionId,
  assertFileHash,
  assertOperationId,
  atomicStage,
  buildContinueManifest,
  computeContinuePlanHash,
  continueCounts,
  currentFileState,
  publishContinueIndex,
  publishStaged,
  readContinueIndexBaseline,
  readJsonFile,
  resolveContinueWriteLayout,
  rollbackContinueJournal,
  serializeContinueSession,
  writeJsonAtomic,
  type ContinueWriteLayout,
} from "./native-write.js";
import { buildContinueIR, parseContinueSession, type ContinueIndexEntry, type ParsedContinueSession } from "./parser.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.continue",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Continue 原生会话", en: "Continue Native Sessions" },
  description: {
    "zh-CN": "发现、读取并以 Continue 官方会话 JSON 与 sessions.json 索引原子写入可恢复会话，支持 journal、manifest 与精确回滚",
    en: "Discover, read, and atomically write resumable sessions using Continue's official session JSON and sessions.json index with journals, manifests, and exact rollback",
  },
  publisher: { id: "harnessbridge", name: "HarnessBridge" },
  entrypoints: { windows: ["node", "dist/index.js"], linux: ["node", "dist/index.js"], macos: ["node", "dist/index.js"] },
  transport: "stdio-jsonrpc",
  capabilities: [
    "discover",
    "read",
    "write",
    "verify",
    "resume.native",
    "resume.handoff",
    "tool.calls",
    "tool.results",
    "reasoning.plaintext",
    "reasoning.opaque",
    "images.inline",
    "images.reference",
    "usage.tokens",
    "handoff.markdown",
    "handoff.prompt",
    "atomic_write",
    "source_fingerprint",
    "native_version_pinning",
  ],
  permissions: ["session.discover", "session.read", "session.write", "fs.read", "fs.write", "env.read"],
  limits: {
    maxRpcFrameBytes: 16_777_216,
    maxSessionBytes: 536_870_912,
    maxAssetBytes: 104_857_600,
    maxAssetsPerSession: 10_000,
    maxEntriesPerRead: 100_000,
    operationTimeoutMs: 300_000,
    maxConcurrentOperations: 2,
  },
  compatibility: {
    core: ">=0.1.0",
    harnessVersions: [">=0.0.0-dev"],
    testedHarnessVersions: ["0.0.0-dev@5522c6f44ca0ac3528b37244818fbfa39b5af470"],
  },
  handoff: { markdown: true, prompt: true, referenceFile: false, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: ["~/.continue/sessions"],
    format: ["continue-session-json", "continue-sessions-index-json"],
    nativeWrite: "official-session-json-atomic-index",
    readOnly: false,
    official: {
      repository: "https://github.com/continuedev/continue",
      package: "@continuedev/cli",
      commit: "5522c6f44ca0ac3528b37244818fbfa39b5af470",
      sessionSource: "extensions/cli/src/session.ts",
      historySource: "core/util/history.ts",
      resumeSource: "extensions/cli/src/index.ts",
      resume: {
        executable: "cn",
        latestSessionArgv: ["--resume"],
        specificSessionArgv: ["--fork", "<sessionId>"],
        specificSessionSemantics: "fork-creates-new-session",
      },
    },
    parserProfiles: [
      { id: "continue-session-json", version: 1, verification: "official-source-verified" },
      { id: "continue-sessions-index-json", version: 1, verification: "official-source-verified" },
    ],
    runtime: {
      env: ["CONTINUE_GLOBAL_DIR"],
      fs: { read: ["~/.continue"], write: ["~/.continue"] },
      dynamicFsRoots: [
        {
          env: "CONTINUE_GLOBAL_DIR",
          appliesTo: "global-dir",
          read: true,
          write: true,
          relativeResolution: "process-cwd",
          fallback: "~/.continue",
        },
      ],
    },
  },
};

ManifestSchema.parse(manifest);

const PLUGIN_ID = manifest.id;
const operations = new Map<string, { operation: WriteOperation; plan: WritePlan; updatedAt: string; idempotencyKey: string }>();

function operationSignal(ctx: PluginContext, signal?: AbortSignal): AbortSignal {
  if (signal && ctx.signal) return AbortSignal.any([ctx.signal, signal]);
  return signal ?? ctx.signal;
}

function queryRoot(query?: SessionQuery): string | undefined {
  const filters = query?.filters as Record<string, unknown> | undefined;
  const value = filters?.root ?? filters?.globalDir ?? filters?.storageRoot ?? (query as SessionQuery & { root?: string } | undefined)?.root;
  return typeof value === "string" ? value : undefined;
}

function refRoot(ref: SessionRef): string | PathRef | undefined {
  const value = ref.metadata?.root ?? ref.metadata?.globalDir;
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as PathRef).absolutePath === "string") return value as PathRef;
  return undefined;
}

function projectKey(cwd: string, nativeId: string): string {
  return cwd ? `continue:${process.platform === "win32" ? cwd.toLowerCase() : cwd}` : `continue:${nativeId}`;
}

function summaryFromParsed(parsed: ParsedContinueSession, filePath: string, root: ContinueRoot, indexEntry?: ContinueIndexEntry, present = true): SessionSummary {
  const summary = parsed.summary;
  const created = indexEntry ? isoTimestamp(indexEntry.dateCreated, Date.parse(summary.createdAt)) : summary.createdAt;
  return {
    id: `continue:${summary.nativeId}`,
    nativeId: summary.nativeId,
    title: summary.title,
    projectRef: {
      stableProjectKey: projectKey(summary.workspaceDirectory, summary.nativeId),
      ...(summary.workspaceDirectory ? { name: path.basename(summary.workspaceDirectory) } : {}),
    },
    createdAt: created,
    updatedAt: present ? summary.updatedAt : created,
    messageCount: indexEntry?.messageCount ?? summary.assistantMessageCount,
    model: summary.model,
    lifecycle: "active",
    sourcePresence: present ? "present" : "missing",
    sessionKind: "main",
    path: toPathRef(filePath),
    metadata: {
      root: toPathRef(root.globalDir),
      sessionRoot: toPathRef(root.sessionRoot),
      workspaceDirectory: summary.workspaceDirectory,
      historyItemCount: summary.historyItemCount,
      assistantMessageCount: summary.assistantMessageCount,
      indexedMessageCount: indexEntry?.messageCount,
      firstUserMessage: summary.firstUserText,
    },
  };
}

function emptySummary(nativeId: string, root: ContinueRoot, indexEntry: ContinueIndexEntry): SessionSummary {
  const created = isoTimestamp(indexEntry.dateCreated, Date.now());
  return {
    id: `continue:${nativeId}`,
    nativeId,
    title: indexEntry.title || nativeId,
    projectRef: {
      stableProjectKey: projectKey(indexEntry.workspaceDirectory, nativeId),
      ...(indexEntry.workspaceDirectory ? { name: path.basename(indexEntry.workspaceDirectory) } : {}),
    },
    createdAt: created,
    updatedAt: created,
    messageCount: indexEntry.messageCount ?? 0,
    lifecycle: "active",
    sourcePresence: "missing",
    sessionKind: "main",
    path: toPathRef(path.join(root.sessionRoot, `${nativeId}.json`)),
    metadata: {
      root: toPathRef(root.globalDir),
      sessionRoot: toPathRef(root.sessionRoot),
      workspaceDirectory: indexEntry.workspaceDirectory,
      indexedMessageCount: indexEntry.messageCount,
    },
  };
}

async function loadSessionFile(ctx: PluginContext, filePath: string, dateCreated?: string): Promise<{ parsed: ParsedContinueSession; bytes: Buffer; mtime: number }> {
  const signal = operationSignal(ctx);
  const source = await readSourceFile(filePath, manifest.limits.maxSessionBytes, signal);
  const parsed = parseContinueSession(filePath, source.bytes, { dateCreated, mtime: source.mtime });
  return { parsed, bytes: source.bytes, mtime: source.mtime };
}

async function indexEntryFor(ctx: PluginContext, root: ContinueRoot, nativeId: string): Promise<ContinueIndexEntry | undefined> {
  try {
    const { entries } = await readContinueIndexBaseline(path.join(root.sessionRoot, "sessions.json"), operationSignal(ctx));
    return entries.find((entry) => entry.sessionId === nativeId);
  } catch (error) {
    ctx.log?.warn("continue.index.read.skip", { nativeId, error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

async function locateSession(ctx: PluginContext, ref: SessionRef): Promise<{ root: ContinueRoot; filePath: string; parsed: ParsedContinueSession; bytes: Buffer; mtime: number; indexEntry?: ContinueIndexEntry }> {
  const override = refRoot(ref);
  const root = await discoverContinueRoot(ctx, typeof override === "string" ? override : override?.absolutePath);
  const explicitPath = ref.path ? pathRefToNative(ref.path, ctx) : undefined;
  if (explicitPath && !isPathInside(root.sessionRoot, explicitPath)) {
    throw new PluginError(DomainCode.PERMISSION_DENIED, "Continue session path is outside the resolved session root", {
      details: { root: root.sessionRoot, path: explicitPath },
    });
  }
  if (ref.nativeId) assertContinueSessionId(ref.nativeId);
  if (!explicitPath && !ref.nativeId) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Continue session reference has neither a readable path nor nativeId", { details: { ref } });
  }
  const filePath = explicitPath ?? path.join(root.sessionRoot, `${ref.nativeId}.json`);
  if (!(await isFile(filePath))) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Continue session was not found", {
      details: { nativeId: ref.nativeId, root: root.sessionRoot, explicitPath, filePath },
    });
  }
  const indexEntry = ref.nativeId ? await indexEntryFor(ctx, root, ref.nativeId) : undefined;
  const loaded = await loadSessionFile(ctx, filePath, indexEntry?.dateCreated);
  if (ref.nativeId && loaded.parsed.summary.nativeId !== ref.nativeId) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Continue session id does not match the requested reference", {
      details: { expected: ref.nativeId, actual: loaded.parsed.summary.nativeId, filePath },
    });
  }
  return { root, filePath, ...loaded, indexEntry };
}

function sessionRefFromIR(ir: IR): SessionRef {
  const locator = ir.session.source.locator;
  return {
    pluginId: ir.session.source.pluginId,
    instanceId: ir.session.source.sourceInstanceId,
    nativeId: ir.session.source.nativeId,
    projectId: ir.session.projectRef?.stableProjectKey,
    path: typeof locator.filePath === "string" ? toPathRef(locator.filePath) : ir.session.source.sourceRoot,
    metadata: {
      root: ir.extensions?.root,
      cwd: ir.extensions?.cwd,
      sessionRoot: ir.extensions?.sessionRoot,
    },
  };
}

async function assertSourceForPlan(plan: WritePlan, signal?: AbortSignal): Promise<void> {
  if (plan.source.pluginId !== PLUGIN_ID) {
    if (typeof plan.extensions?.sourceRevisionHash !== "string" || !plan.extensions.sourceRevisionHash) {
      throw new PluginError(DomainCode.INVALID_IR, "Continue cross-plugin write is missing the Core source fingerprint");
    }
    return;
  }
  await assertContinueSourceUnchanged(plan, manifest.limits.maxSessionBytes, signal);
}

function layoutFromPlan(plan: WritePlan): ContinueWriteLayout {
  const ext = plan.extensions ?? {};
  const layout: ContinueWriteLayout = {
    globalDir: String(ext.globalDir ?? ""),
    sessionRoot: String(ext.sessionRoot ?? ""),
    targetPath: String(ext.targetPath ?? ""),
    indexPath: String(ext.indexPath ?? ""),
    manifestPath: String(ext.manifestPath ?? ""),
    nativeId: String(ext.nativeId ?? ""),
    cwd: String(ext.cwd ?? ""),
    title: String(ext.title ?? ""),
    sourceFilePath: String(ext.sourceFilePath ?? ""),
    dateCreated: String(ext.dateCreated ?? ""),
  };
  if (!layout.globalDir || !layout.sessionRoot || !layout.targetPath || !layout.indexPath || !layout.manifestPath || !layout.nativeId) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Continue write plan is missing native layout fields");
  }
  for (const candidate of [layout.sessionRoot, layout.targetPath, layout.indexPath, layout.manifestPath]) {
    if (!isPathInside(layout.globalDir, candidate)) {
      throw new PluginError(DomainCode.PERMISSION_DENIED, "Continue write plan path escapes the global root", {
        details: { globalDir: layout.globalDir, candidate },
      });
    }
  }
  return layout;
}

function journalPathFor(root: string, operationId: string): string {
  assertOperationId(operationId);
  return path.join(root, ".harnessbridge", "operations", `${operationId}.json`);
}

async function findJournalPath(ctx: PluginContext, operationId: string): Promise<string | undefined> {
  const stored = operations.get(operationId);
  if (stored) return stored.operation.journalToken;
  const root = await discoverContinueRoot(ctx);
  const candidate = journalPathFor(root.globalDir, operationId);
  return await pathExists(candidate) ? candidate : undefined;
}

async function operationFromJournal(journalPath: string, plan: WritePlan, journal: Json): Promise<WriteOperation> {
  return {
    operationId: String(journal.operationId),
    journalToken: journalPath,
    state: journal.state === "COMMIT_UNKNOWN" ? "COMMIT_UNKNOWN" : journal.state === "FAILED" ? "FAILED" : journal.state === "CANCELLED" ? "CANCELLED" : "STAGED",
    target: plan.target,
    createdAt: String(journal.createdAt),
  };
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    let root: ContinueRoot;
    try {
      root = await discoverContinueRoot(ctx);
    } catch (error) {
      return {
        installed: false,
        healthy: false,
        harnessId: "continue",
        executable: "cn",
        storageRoots: [],
        limitations: [`Continue storage discovery failed: ${error instanceof Error ? error.message : String(error)}`],
        metadata: { readOnly: false, nativeWrite: true, nativeCliAvailable: false },
      };
    }
    const limitations = [
      "Native write uses Continue's official session JSON field order and sessions.json index with same-directory fsync + rename, an embedded index backup, and exact rollback.",
      "Native resume uses `cn --resume` for the latest session. A specific older session uses official `cn --fork <sessionId>`, which preserves history and creates a new session id.",
    ];
    if (root.customOutsideDefault) {
      limitations.push("CONTINUE_GLOBAL_DIR points outside ~/.continue; the packaged runtime must explicitly grant that read/write root.");
    }
    return {
      installed: root.exists || Boolean(root.version) || Boolean(root.executable),
      healthy: root.exists,
      harnessId: "continue",
      version: root.version,
      executable: root.executable ? "cn" : "cn",
      storageRoots: [rootPathRef(root)],
      limitations,
      metadata: {
        readOnly: false,
        nativeWrite: true,
        writeStrategy: "official-session-json-atomic-index",
        root: toPathRef(root.globalDir),
        sessionRoot: toPathRef(root.sessionRoot),
        rootSource: root.source,
        customOutsideDefault: root.customOutsideDefault,
        nativeCliAvailable: Boolean(root.executable),
        nativeCliPath: root.executable,
        officialCommit: "5522c6f44ca0ac3528b37244818fbfa39b5af470",
      },
    };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    const root = await discoverContinueRoot(ctx, queryRoot(query));
    if (!root.exists) return { sessions: [], nextCursor: null, total: 0, snapshotId: hashCanonical({ total: 0, ids: [] }) };
    const { entries } = await readContinueIndexBaseline(path.join(root.sessionRoot, "sessions.json"), operationSignal(ctx));
    const summaries: SessionSummary[] = [];
    for (const entry of [...entries].reverse()) {
      if (typeof entry.session_id === "string") continue;
      if (typeof entry.sessionId !== "string" || !entry.sessionId) continue;
      try {
        assertContinueSessionId(entry.sessionId);
      } catch {
        ctx.log?.warn("continue.list.skip", { sessionId: entry.sessionId, reason: "invalid session id" });
        continue;
      }
      const filePath = path.join(root.sessionRoot, `${entry.sessionId}.json`);
      let summary: SessionSummary;
      if (await isFile(filePath)) {
        try {
          const { parsed } = await loadSessionFile(ctx, filePath, entry.dateCreated);
          summary = summaryFromParsed(parsed, filePath, root, entry, true);
        } catch (error) {
          ctx.log?.warn("continue.list.skip", { filePath, error: error instanceof Error ? error.message : String(error) });
          continue;
        }
      } else {
        summary = emptySummary(entry.sessionId, root, entry);
      }
      if (query?.search) {
        const needle = query.search.toLowerCase();
        const haystack = `${summary.title ?? ""} ${summary.nativeId} ${summary.metadata?.firstUserMessage ?? ""}`.toLowerCase();
        if (!haystack.includes(needle)) continue;
      }
      if (query?.projectId && summary.projectRef?.stableProjectKey !== query.projectId) continue;
      const activity = Date.parse(summary.updatedAt ?? summary.createdAt);
      if (query?.since && activity < Date.parse(query.since)) continue;
      if (query?.until && activity > Date.parse(query.until)) continue;
      summaries.push(summary);
    }
    const total = summaries.length;
    const offset = Math.max(0, Number.parseInt(query?.cursor?.replace(/^offset:/, "") ?? "0", 10) || 0);
    const limit = Math.min(1000, Math.max(1, query?.limit ?? 100));
    const page = summaries.slice(offset, offset + limit);
    return {
      sessions: page,
      nextCursor: offset + limit < total ? `offset:${offset + limit}` : null,
      snapshotId: hashCanonical({ total, ids: page.map((summary) => summary.id) }),
      total,
    };
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    const located = await locateSession(ctx, ref);
    const ir = IRSchema.parse(buildContinueIR(located.parsed, {
      pluginId: PLUGIN_ID,
      pluginVersion: manifest.version,
      nativeVersion: located.root.version,
      filePath: located.filePath,
      globalDir: located.root.globalDir,
      sessionRoot: located.root.sessionRoot,
      bytes: located.bytes,
      mtime: located.mtime,
      dateCreated: located.indexEntry?.dateCreated,
    }));
    ctx.log?.debug("continue.read", {
      nativeId: ir.session.source.nativeId,
      entries: ir.entries.length,
      assets: ir.assets.length,
      degradations: ir.degradations.length,
      historyItemCount: located.parsed.summary.historyItemCount,
      assistantMessageCount: located.parsed.summary.assistantMessageCount,
    });
    return {
      ir,
      degradations: ir.degradations,
      extensions: {
        filePath: toPathRef(located.filePath),
        root: toPathRef(located.root.globalDir),
        sessionRoot: toPathRef(located.root.sessionRoot),
        historyItemCount: located.parsed.summary.historyItemCount,
        assistantMessageCount: located.parsed.summary.assistantMessageCount,
        indexedMessageCount: located.indexEntry?.messageCount,
      },
    };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(operationSignal(ctx));
    const ir = IRSchema.parse(input.ir);
    const layout = await resolveContinueWriteLayout(ctx, ir, input.target, input.options);
    const { baseline, entries } = await readContinueIndexBaseline(layout.indexPath, operationSignal(ctx));
    if (input.targetBaselineHash && input.targetBaselineHash !== baseline.sha256) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "Continue target index changed after the caller captured its baseline", {
        details: { indexPath: layout.indexPath, expected: input.targetBaselineHash, actual: baseline.sha256 },
      });
    }
    if (await pathExists(layout.targetPath) || entries.some((entry) => entry.sessionId === layout.nativeId)) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Continue target already exists: ${layout.nativeId}`, {
        details: { targetPath: layout.targetPath, indexPath: layout.indexPath },
      });
    }
    const serialized = serializeContinueSession(ir, layout, entries);
    let sourceRevisionHash = input.sourceRevisionHash ?? ir.session.source.fingerprint?.value ?? ir.session.source.sourceRevision?.value;
    if (!sourceRevisionHash) {
      if (ir.session.source.pluginId !== PLUGIN_ID) {
        throw new PluginError(DomainCode.INVALID_IR, "Continue cross-plugin write requires a source fingerprint from Core");
      }
      const source = await readSourceFile(layout.sourceFilePath, manifest.limits.maxSessionBytes, operationSignal(ctx));
      sourceRevisionHash = sha256Bytes(source.bytes);
    }
    const target: SessionRef = {
      ...input.target,
      pluginId: PLUGIN_ID,
      nativeId: layout.nativeId,
      projectId: input.target.projectId ?? ir.session.projectRef?.stableProjectKey,
      path: toPathRef(layout.targetPath),
      metadata: {
        ...(input.target.metadata ?? {}),
        root: toPathRef(layout.globalDir),
        sessionRoot: toPathRef(layout.sessionRoot),
        cwd: layout.cwd,
        workspaceDirectory: layout.cwd,
        title: layout.title,
        nativeWrite: true,
      },
    };
    const losses: WritePlan["losses"] = serialized.degradations.map((degradation) => ({
      path: degradation.path,
      field: degradation.capability ?? "native",
      status: degradation.severity === "error" ? "degraded" : degradation.strategy === "skip" ? "omitted" : "transformed",
      reason: degradation.message,
      sourceCapability: degradation.capability as any,
    }));
    const plan: WritePlan = {
      id: `plan-${randomUUID()}`,
      mode: "native",
      source: sessionRefFromIR(ir),
      target,
      losses,
      degradations: serialized.degradations,
      requiredCapabilities: ["write", "atomic_write", "source_fingerprint"],
      assetRequirements: ir.assets.map((asset) => ({ assetId: asset.id, sha256: asset.sha256, size: asset.size })),
      sourceFingerprint: input.sourceFingerprint,
      estimatedBytes: Buffer.byteLength(serialized.text, "utf8") + Buffer.byteLength(serialized.indexText, "utf8"),
      dryRun: input.options?.dryRun,
      extensions: {
        adapterId: PLUGIN_ID,
        ir,
        nativeWrite: true,
        writeSupport: "official-session-json-atomic-index",
        globalDir: layout.globalDir,
        sessionRoot: layout.sessionRoot,
        targetPath: layout.targetPath,
        indexPath: layout.indexPath,
        manifestPath: layout.manifestPath,
        nativeId: layout.nativeId,
        cwd: layout.cwd,
        title: layout.title,
        dateCreated: layout.dateCreated,
        sourceFilePath: layout.sourceFilePath,
        sourceRevisionHash,
        transformerVersion: input.options?.transformerVersion ?? manifest.version,
        conflictPolicy: input.options?.conflictPolicy ?? "skip",
        indexBaseline: { existed: baseline.existed, sha256: baseline.sha256, size: baseline.size },
        serializedSession: serialized.session,
        sessionText: serialized.text,
        indexText: serialized.indexText,
        indexEntry: serialized.indexEntry,
        counts: continueCounts(ir, serialized),
      },
    };
    const planHash = computeContinuePlanHash(plan);
    plan.extensions = { ...(plan.extensions ?? {}), planHash, adapterPlanHash: planHash };
    return plan;
  },

  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    const signal = operationSignal(ctx, options.signal);
    throwIfAborted(signal);
    assertContinuePlanHash(plan, options.planHash);
    if (plan.mode !== "native" || plan.extensions?.nativeWrite !== true) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Continue beginWrite requires a native write plan");
    }
    assertOperationId(options.operationId);
    await assertSourceForPlan(plan, signal);
    const layout = layoutFromPlan(plan);
    const current = await readContinueIndexBaseline(layout.indexPath, signal);
    const plannedBaseline = plan.extensions?.indexBaseline as Json | undefined;
    if (!plannedBaseline || current.baseline.sha256 !== plannedBaseline.sha256 || current.baseline.existed !== plannedBaseline.existed) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Continue target index changed after planning", {
        details: { indexPath: layout.indexPath, expected: plannedBaseline, actual: { existed: current.baseline.existed, sha256: current.baseline.sha256, size: current.baseline.size } },
      });
    }
    if (await pathExists(layout.targetPath) || await pathExists(layout.manifestPath) || current.entries.some((entry) => entry.sessionId === layout.nativeId)) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Continue target appeared while planning: ${layout.nativeId}`);
    }
    const existing = operations.get(options.operationId);
    if (existing) {
      if (existing.plan.extensions?.planHash !== options.planHash) {
        throw new PluginError(DomainCode.SOURCE_CHANGED, "Continue operation id was reused with a different plan hash");
      }
      if (existing.idempotencyKey !== options.idempotencyKey) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Continue operation id was reused with a different idempotency key");
      }
      return existing.operation;
    }
    const journalPath = journalPathFor(layout.globalDir, options.operationId);
    if (await pathExists(journalPath)) {
      const journal = await readJsonFile<Json>(journalPath, signal);
      if (journal.idempotencyKey === options.idempotencyKey) {
        if (journal.planHash !== options.planHash) {
          throw new PluginError(DomainCode.SOURCE_CHANGED, "Continue idempotency key was reused with a different plan hash");
        }
        const operation = await operationFromJournal(journalPath, plan, journal);
        operations.set(options.operationId, { operation, plan, updatedAt: String(journal.updatedAt ?? journal.createdAt), idempotencyKey: options.idempotencyKey });
        return operation;
      }
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Continue operation id already exists with a different idempotency key");
    }
    const operationsDir = path.dirname(journalPath);
    if (await pathExists(operationsDir)) {
      for (const name of await fs.readdir(operationsDir)) {
        if (!name.endsWith(".json")) continue;
        const candidatePath = path.join(operationsDir, name);
        const candidate = await readJsonFile<Json>(candidatePath, signal).catch(() => undefined);
        if (candidate?.idempotencyKey === options.idempotencyKey) {
          if (candidate.planHash !== options.planHash) {
            throw new PluginError(DomainCode.SOURCE_CHANGED, "Continue idempotency key was reused with a different plan hash");
          }
          const operation = await operationFromJournal(candidatePath, plan, candidate);
          operations.set(operation.operationId, { operation, plan, updatedAt: String(candidate.updatedAt ?? candidate.createdAt), idempotencyKey: options.idempotencyKey });
          return operation;
        }
      }
    }

    const sessionText = String(plan.extensions?.sessionText ?? "");
    const indexText = String(plan.extensions?.indexText ?? "");
    if (!sessionText || !indexText) {
      throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Continue write plan has no serialized session or index");
    }
    const sessionBytes = Buffer.from(sessionText, "utf8");
    const indexBytes = Buffer.from(indexText, "utf8");
    const counts = plan.extensions?.counts as Json;
    const degradations = (plan.extensions?.serializedDegradations ?? plan.degradations ?? []) as Degradation[];
    const createdAt = new Date().toISOString();
    const manifestValue = buildContinueManifest({
      operationId: options.operationId,
      plan,
      layout,
      sessionSha256: sha256Bytes(sessionBytes),
      sessionSize: sessionBytes.length,
      indexSha256: sha256Bytes(indexBytes),
      indexSize: indexBytes.length,
      counts: counts as any,
      degradations,
      createdAt,
    });
    const manifestText = `${JSON.stringify(manifestValue, null, 2)}\n`;
    const stagedSession = await atomicStage(layout.targetPath, sessionText, signal);
    let stagedIndex: Awaited<ReturnType<typeof atomicStage>> | undefined;
    let stagedManifest: Awaited<ReturnType<typeof atomicStage>> | undefined;
    try {
      stagedIndex = await atomicStage(layout.indexPath, indexText, signal);
      stagedManifest = await atomicStage(layout.manifestPath, manifestText, signal);
      const manifestBytes = Buffer.from(manifestText, "utf8");
      const journal: Json = {
        operationId: options.operationId,
        idempotencyKey: options.idempotencyKey,
        planHash: options.planHash,
        adapterPlanHash: plan.extensions?.adapterPlanHash,
        state: "STAGED",
        createdAt,
        updatedAt: createdAt,
        plan,
        layout,
        targetPath: layout.targetPath,
        indexPath: layout.indexPath,
        manifestPath: layout.manifestPath,
        stagedSessionPath: stagedSession.tempPath,
        stagedSessionSha256: stagedSession.sha256,
        stagedSessionSize: stagedSession.size,
        stagedIndexPath: stagedIndex.tempPath,
        stagedIndexSha256: stagedIndex.sha256,
        stagedIndexSize: stagedIndex.size,
        stagedManifestPath: stagedManifest.tempPath,
        stagedManifestSha256: stagedManifest.sha256,
        stagedManifestSize: stagedManifest.size,
        sessionSha256: stagedSession.sha256,
        sessionSize: stagedSession.size,
        finalIndexSha256: stagedIndex.sha256,
        finalIndexSize: stagedIndex.size,
        manifestSha256: sha256Bytes(manifestBytes),
        manifestSize: manifestBytes.length,
        targetExisted: false,
        manifestExisted: false,
        indexBaseline: { existed: current.baseline.existed, sha256: current.baseline.sha256, size: current.baseline.size },
        backups: {
          index: current.baseline.existed && current.baseline.bytes
            ? { path: layout.indexPath, sha256: current.baseline.sha256, size: current.baseline.size, base64: current.baseline.bytes.toString("base64") }
            : null,
        },
        counts,
        writeDegradations: degradations,
      };
      await writeJsonAtomic(journalPath, journal, signal);
      const operation: WriteOperation = {
        operationId: options.operationId,
        journalToken: journalPath,
        state: "STAGED",
        target: plan.target,
        createdAt,
      };
      operations.set(options.operationId, { operation, plan, updatedAt: createdAt, idempotencyKey: options.idempotencyKey });
      return operation;
    } catch (error) {
      await fs.rm(stagedSession.tempPath, { force: true }).catch(() => undefined);
      if (stagedIndex) await fs.rm(stagedIndex.tempPath, { force: true }).catch(() => undefined);
      if (stagedManifest) await fs.rm(stagedManifest.tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    const signal = operationSignal(ctx, options?.signal);
    throwIfAborted(signal);
    let journal: Json;
    try {
      journal = await readJsonFile<Json>(operation.journalToken, signal);
    } catch (error) {
      throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Continue staged operation journal was not found", {
        details: { operationId: operation.operationId, journalToken: operation.journalToken },
      });
    }
    const expected = String(journal.planHash ?? "");
    if (options?.planHash && options.planHash !== expected) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "Continue write plan hash mismatch", { details: { expected, actual: options.planHash } });
    }
    if (journal.state === "COMMITTED") return journal.result as WriteResult;
    if (journal.state === "ROLLED_BACK" || journal.state === "FAILED" || journal.state === "CANCELLED") {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Continue operation is not staged: ${journal.state}`);
    }
    const plan = journal.plan as WritePlan;
    assertContinuePlanHash(plan, expected);
    await assertSourceForPlan(plan, signal);
    const layout = layoutFromPlan(plan);
    const baseline = journal.indexBaseline as Json;
    const indexState = await currentFileState(layout.indexPath);
    const allowedIndexHashes = new Set([String(baseline.sha256), String(journal.finalIndexSha256)]);
    if ((indexState.existed && !allowedIndexHashes.has(indexState.sha256)) || (!indexState.existed && baseline.existed === true)) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Continue sessions index changed after staging", {
        details: { indexPath: layout.indexPath, expected: [...allowedIndexHashes], actual: indexState },
      });
    }
    const targetState = await currentFileState(layout.targetPath);
    if (targetState.existed && targetState.sha256 !== journal.sessionSha256) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Continue session target changed after staging", {
        details: { targetPath: layout.targetPath, expected: journal.sessionSha256, actual: targetState.sha256 },
      });
    }
    const manifestState = await currentFileState(layout.manifestPath);
    if (manifestState.existed && manifestState.sha256 !== journal.manifestSha256) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Continue manifest target changed after staging", {
        details: { manifestPath: layout.manifestPath, expected: journal.manifestSha256, actual: manifestState.sha256 },
      });
    }
    for (const [stagedPath, hash, size] of [
      [String(journal.stagedSessionPath), String(journal.sessionSha256), Number(journal.sessionSize)],
      [String(journal.stagedIndexPath), String(journal.finalIndexSha256), Number(journal.finalIndexSize)],
      [String(journal.stagedManifestPath), String(journal.manifestSha256), Number(journal.manifestSize)],
    ] as Array<[string, string, number]>) {
      if (await pathExists(stagedPath)) {
        await assertFileHash(stagedPath, hash, size, signal);
      }
    }
    const committedAt = new Date().toISOString();
    journal.state = "COMMIT_UNKNOWN";
    journal.updatedAt = committedAt;
    journal.committedAt = committedAt;
    await writeJsonAtomic(operation.journalToken, journal, signal);
    try {
      await publishStaged(String(journal.stagedSessionPath), layout.targetPath, String(journal.sessionSha256), Number(journal.sessionSize), signal);
      await publishContinueIndex(
        String(journal.stagedIndexPath),
        layout.indexPath,
        String(baseline.sha256),
        String(journal.finalIndexSha256),
        Number(journal.finalIndexSize),
        signal,
      );
      await publishStaged(String(journal.stagedManifestPath), layout.manifestPath, String(journal.manifestSha256), Number(journal.manifestSize), signal);
      const verification = await this.verifySession(ctx, plan.target, { planHash: expected });
      if (!verification.ok) {
        throw new PluginError(DomainCode.VERIFICATION_FAILED, "Continue target verification failed", { details: { checks: verification.checks } });
      }
      const result: WriteResult = {
        operationId: operation.operationId,
        state: "COMMITTED",
        target: plan.target,
        manifestId: `manifest-${operation.operationId}`,
        committedAt,
        verification,
      };
      journal.state = "COMMITTED";
      journal.result = result;
      journal.updatedAt = committedAt;
      await writeJsonAtomic(operation.journalToken, journal, signal);
      const stored = operations.get(operation.operationId);
      if (stored) stored.updatedAt = committedAt;
      return result;
    } catch (error) {
      await rollbackContinueJournal(operation.journalToken, signal).catch((rollbackError) => {
        journal.rollbackError = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      });
      journal.error = error instanceof Error ? error.message : String(error);
      journal.updatedAt = new Date().toISOString();
      await writeJsonAtomic(operation.journalToken, journal, signal).catch(() => undefined);
      throw error;
    }
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    const checks: VerificationReport["checks"] = [];
    const degradations: Degradation[] = [];
    let filePath = "";
    let globalDir = "";
    try {
      const read = await this.readSession(ctx, ref);
      const ir = read.ir;
      filePath = String(read.extensions?.filePath && typeof read.extensions.filePath === "object" ? (read.extensions.filePath as PathRef).absolutePath : ir.session.source.locator.filePath ?? "");
      globalDir = String(read.extensions?.root && typeof read.extensions.root === "object" ? (read.extensions.root as PathRef).absolutePath : ir.extensions?.root ?? "");
      const nativeId = ir.session.source.nativeId;
      const assistantMessageCount = Number(read.extensions?.assistantMessageCount ?? 0);
      checks.push({ name: "source-readable", ok: true, actual: { entries: ir.entries.length, assets: ir.assets.length, historyItemCount: read.extensions?.historyItemCount, assistantMessageCount } });
      checks.push({
        name: "source-revision",
        ok: !expected?.sourceRevisionHash || Boolean(expected?.planHash) || ir.session.source.sourceRevision?.value === expected.sourceRevisionHash,
        expected: expected?.sourceRevisionHash,
        actual: ir.session.source.sourceRevision?.value,
      });
      const { entries } = await readContinueIndexBaseline(path.join(path.dirname(filePath), "sessions.json"), operationSignal(ctx));
      const indexEntry = entries.find((entry) => entry.sessionId === nativeId);
      checks.push({
        name: "index-entry",
        ok: Boolean(indexEntry),
        expected: { sessionId: nativeId },
        actual: indexEntry ?? null,
      });
      checks.push({
        name: "index-synchronized",
        ok: Boolean(indexEntry) && indexEntry?.title === ir.session.title && indexEntry?.workspaceDirectory === (ir.session.cwd?.absolutePath ?? "") && indexEntry?.messageCount === assistantMessageCount,
        expected: { title: ir.session.title, workspaceDirectory: ir.session.cwd?.absolutePath ?? "", messageCount: assistantMessageCount },
        actual: indexEntry ? { title: indexEntry.title, workspaceDirectory: indexEntry.workspaceDirectory, messageCount: indexEntry.messageCount } : null,
      });
      checks.push({
        name: "role-preservation",
        ok: ir.entries.every((entry) => ["user", "assistant", "system"].includes(entry.role)),
        actual: ir.entries.map((entry) => entry.role),
      });
      if (expected?.planHash) {
        if (!globalDir) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Continue global root is unavailable for manifest verification");
        const manifestPath = path.join(globalDir, ".harnessbridge", "manifests", `${nativeId}.json`);
        const manifestValue = await readJsonFile<Json>(manifestPath, operationSignal(ctx));
        const sessionState = await currentFileState(filePath);
        const indexState = await currentFileState(path.join(path.dirname(filePath), "sessions.json"));
        checks.push({
          name: "native-write-committed",
          ok: manifestValue.state === "COMMITTED" && manifestValue.planHash === expected.planHash,
          expected: expected.planHash,
          actual: manifestValue.planHash,
        });
        checks.push({
          name: "manifest-session-artifact",
          ok: manifestValue.artifacts?.session?.sha256 === sessionState.sha256 && manifestValue.artifacts?.session?.size === sessionState.size,
          expected: manifestValue.artifacts?.session,
          actual: sessionState,
        });
        checks.push({
          name: "manifest-index-artifact",
          ok: manifestValue.artifacts?.index?.sha256 === indexState.sha256 && manifestValue.artifacts?.index?.size === indexState.size,
          expected: manifestValue.artifacts?.index,
          actual: indexState,
        });
        checks.push({
          name: "manifest-target-id",
          ok: manifestValue.target?.nativeId === nativeId,
          expected: manifestValue.target?.nativeId,
          actual: nativeId,
        });
        checks.push({
          name: "manifest-counts",
          ok: manifestValue.counts?.assistantMessageCount === assistantMessageCount,
          expected: manifestValue.counts?.assistantMessageCount,
          actual: assistantMessageCount,
        });
        if (Array.isArray(manifestValue.degradations)) degradations.push(...manifestValue.degradations as Degradation[]);
      }
      degradations.push(...(read.degradations ?? []));
    } catch (error) {
      checks.push({ name: "source-readable", ok: false, message: error instanceof Error ? error.message : String(error) });
      if (expected?.planHash) checks.push({ name: "native-write-committed", ok: false, expected: expected.planHash, actual: null, message: error instanceof Error ? error.message : String(error) });
    }
    return { ok: checks.every((check) => check.ok), checks, degradations, verifiedAt: new Date().toISOString(), target: ref, extensions: { filePath, globalDir } };
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    if (!(await pathExists(operation.journalToken))) {
      operations.delete(operation.operationId);
      return { ok: true, operationId: operation.operationId };
    }
    await rollbackContinueJournal(operation.journalToken, operationSignal(ctx));
    operations.delete(operation.operationId);
    return { ok: true, operationId: operation.operationId };
  },

  async operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    const journalPath = await findJournalPath(ctx, operationId);
    if (!journalPath) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Continue operation was not found", { details: { operationId } });
    const journal = await readJsonFile<Json>(journalPath, operationSignal(ctx));
    let state: OperationStatus["state"] = "STAGED";
    let progress = 0.25;
    let message = "Continue native write staged";
    let result: unknown;
    if (journal.state === "COMMITTED") {
      state = "COMMITTED";
      progress = 1;
      message = "Continue native write committed";
      result = journal.result;
    } else if (journal.state === "COMMIT_UNKNOWN") {
      state = "COMMIT_UNKNOWN";
      progress = 0.75;
      message = "Continue publication outcome requires reconciliation; retry commitWrite or rollbackWrite";
    } else if (journal.state === "ROLLED_BACK") {
      state = "ROLLED_BACK";
      progress = 1;
      message = "Continue native write rolled back";
    } else if (journal.state === "FAILED") {
      state = "FAILED";
      progress = 1;
      message = "Continue native write failed";
    } else if (journal.state === "CANCELLED") {
      state = "CANCELLED";
      progress = 1;
      message = "Continue native write cancelled";
    }
    return { operationId, state, progress, message, updatedAt: String(journal.updatedAt ?? journal.createdAt), ...(result ? { result } : {}) };
  },

  async cancelOperation(ctx: PluginContext, operationId: string) {
    const journalPath = await findJournalPath(ctx, operationId);
    if (!journalPath) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Continue operation was not found", { details: { operationId } });
    const journal = await readJsonFile<Json>(journalPath, operationSignal(ctx));
    if (journal.state === "COMMITTED") {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Continue operation is already committed; use rollbackWrite to reverse it");
    }
    if (journal.state === "STAGED" || journal.state === "COMMIT_UNKNOWN") {
      await rollbackContinueJournal(journalPath, operationSignal(ctx));
    }
    operations.delete(operationId);
    return { ok: true, operationId };
  },

  async resumePlan(ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
    const read = await this.readSession(ctx, ref);
    const nativeId = read.ir.session.source.nativeId;
    if (options?.mode === "handoff" || options?.mode === "archive") {
      return {
        mode: "handoff",
        pluginId: PLUGIN_ID,
        nativeId,
        handoff: { content: handoffMarkdown(read.ir) },
        dryRun: options?.dryRun,
        extensions: { nativeResume: false, nativeWrite: true, reason: "Handoff explicitly requested; native Continue write remains available." },
      };
    }
    const filePath = String(read.ir.session.source.locator.filePath ?? "");
    if (!filePath) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Continue session file path is unavailable for native resume", { details: { nativeId } });
    const globalDir = String(read.ir.extensions?.root ?? "");
    const sessionRoot = String(read.ir.extensions?.sessionRoot ?? path.dirname(filePath));
    let latestId: string | undefined;
    let latestMtime = -1;
    if (await pathExists(sessionRoot)) {
      for (const entry of await fs.readdir(sessionRoot, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === "sessions.json") continue;
        const candidate = path.join(sessionRoot, entry.name);
        const stat = await fs.stat(candidate).catch(() => undefined);
        if (stat && stat.mtimeMs > latestMtime) {
          latestMtime = stat.mtimeMs;
          latestId = entry.name.slice(0, -5);
        }
      }
    }
    const isLatest = latestId === nativeId;
    const workspaceDirectory = String(read.ir.extensions?.cwd ?? "");
    return {
      mode: "native",
      pluginId: PLUGIN_ID,
      nativeId,
      command: {
        executableId: "cn",
        argv: isLatest ? ["--resume"] : ["--fork", nativeId],
        cwd: workspaceDirectory ? toPathRef(workspaceDirectory) : undefined,
        env: { CONTINUE_GLOBAL_DIR: globalDir },
      },
      dryRun: options?.dryRun,
      extensions: {
        nativeResume: true,
        nativeWrite: true,
        nativeOracleExecuted: false,
        resumeStrategy: isLatest ? "latest-session" : "specific-session-fork",
        exactNativeResume: isLatest,
        createsNewSession: !isLatest,
        latestSessionId: latestId,
        evidence: "Official Continue CLI bin is cn. `cn --resume` loads the most recent session file; `cn --fork <sessionId>` loads a specific session history and creates a new session id.",
        officialCommit: "5522c6f44ca0ac3528b37244818fbfa39b5af470",
      },
    };
  },

  dispose() {
    operations.clear();
  },
});

export default adapter;
