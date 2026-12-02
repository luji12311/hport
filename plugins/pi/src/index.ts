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
  makeDegradation,
  pathExists,
  pathRefToNative,
  readSourceFile,
  sha256Bytes,
  throwIfAborted,
  toPathRef,
  walkFiles,
} from "./common.js";
import { discoverPiRoot, rootPathRef, type PiRoot } from "./discovery.js";
import { buildPiIR, parsePiSession, type ParsedPiSession } from "./parser.js";
import {
  assertFileHash,
  assertPiPlanHash,
  assertPiSourceUnchanged,
  atomicStage,
  buildPiManifest,
  computePiPlanHash,
  piCounts,
  removeFileIfExists,
  resolvePiWriteLayout,
  rollbackPiJournal,
  serializePiSession,
  writeJsonAtomic,
  type PiWriteLayout,
} from "./native-write.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.pi",
  version: "0.2.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Pi 原生会话", en: "Pi Native Sessions" },
  description: {
    "zh-CN": "发现、读取并以官方 Pi v3 JSONL schema 原子写入可恢复会话，支持 manifest、journal 与精确回滚",
    en: "Discover, read, and atomically write resumable sessions using the official Pi v3 JSONL schema with manifests, journals, and exact rollback",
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
    "branching",
    "tool.calls",
    "tool.results",
    "reasoning.plaintext",
    "reasoning.opaque",
    "images.inline",
    "timestamps.message",
    "timestamps.event",
    "usage.tokens",
    "compaction",
    "lineage",
    "handoff.markdown",
    "handoff.prompt",
    "atomic_write",
    "source_fingerprint",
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
  compatibility: { core: ">=0.1.0", harnessVersions: [">=0.73.1"], testedHarnessVersions: ["1.7.0"] },
  handoff: { markdown: true, prompt: true, referenceFile: false, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: ["~/.pi/agent/sessions"],
    format: ["pi-session-jsonl-v1", "pi-session-jsonl-v2", "pi-session-jsonl-v3"],
    nativeWrite: "official-jsonl-v3-atomic",
    readOnly: false,
    official: {
      repository: "https://github.com/earendil-works/pi",
      package: "@earendil-works/pi-coding-agent",
      documentation: "https://docs.pi.dev/latest",
      sessionFormat: "https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/session-format.md",
    },
    parserProfiles: [
      { id: "pi-session-jsonl-v1", version: 1, verification: "schema-verified" },
      { id: "pi-session-jsonl-v2", version: 2, verification: "schema-verified" },
      { id: "pi-session-jsonl-v3", version: 3, verification: "local-verified" },
    ],
    runtime: {
      env: ["PI_CODING_AGENT_SESSION_DIR", "PI_CODING_AGENT_DIR"],
      fs: { read: ["~/.pi/agent"], write: ["~/.pi/agent"] },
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
  const value = filters?.root ?? filters?.storageRoot ?? (query as SessionQuery & { root?: string } | undefined)?.root;
  return typeof value === "string" ? value : undefined;
}

function refRoot(ref: SessionRef): string | PathRef | undefined {
  const value = ref.metadata?.root;
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as PathRef).absolutePath === "string") return value as PathRef;
  return undefined;
}

function projectKey(cwd: string, nativeId: string): string {
  return cwd ? `pi:${process.platform === "win32" ? cwd.toLowerCase() : cwd}` : `pi:${nativeId}`;
}

function summaryFromParsed(parsed: ParsedPiSession, filePath: string, root: PiRoot): SessionSummary {
  const summary = parsed.summary;
  return {
    id: `pi:${summary.nativeId}`,
    nativeId: summary.nativeId,
    title: summary.title,
    projectRef: {
      stableProjectKey: projectKey(summary.cwd, summary.nativeId),
      ...(summary.cwd ? { name: path.basename(summary.cwd) } : {}),
    },
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messageCount: summary.messageCount,
    model: summary.model,
    lifecycle: "active",
    sourcePresence: "present",
    sessionKind: summary.parentSession ? "fork" : "main",
    path: toPathRef(filePath),
    metadata: {
      root: toPathRef(root.root),
      cwd: summary.cwd,
      leafId: parsed.leafId,
      sessionVersion: summary.normalizedVersion,
      sourceSessionVersion: summary.sourceVersion,
      activeMessageCount: summary.activeMessageCount,
      branchCount: summary.branchCount,
      parentSession: summary.parentSession,
    },
  };
}

async function assertPiSourceForPlan(plan: WritePlan, maxBytes: number, signal?: AbortSignal): Promise<void> {
  if (plan.source.pluginId !== PLUGIN_ID) {
    if (typeof plan.extensions?.sourceRevisionHash !== "string" || !plan.extensions.sourceRevisionHash) {
      throw new PluginError(DomainCode.INVALID_IR, "Pi cross-plugin write is missing the Core source fingerprint");
    }
    return;
  }
  await assertPiSourceUnchanged(plan, maxBytes, signal);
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
      leafId: ir.extensions?.leafId,
      sessionVersion: ir.extensions?.sessionVersion,
    },
  };
}

async function loadSessionFile(ctx: PluginContext, root: PiRoot, filePath: string): Promise<{ parsed: ParsedPiSession; bytes: Buffer; mtime: number }> {
  const signal = operationSignal(ctx);
  const source = await readSourceFile(filePath, manifest.limits.maxSessionBytes, signal);
  const parsed = parsePiSession(filePath, source.bytes);
  return { parsed, bytes: source.bytes, mtime: source.mtime };
}

async function locateSession(ctx: PluginContext, ref: SessionRef): Promise<{ root: PiRoot; filePath: string; parsed: ParsedPiSession; bytes: Buffer; mtime: number }> {
  const override = refRoot(ref);
  const root = await discoverPiRoot(ctx, typeof override === "string" ? override : override?.absolutePath);
  const explicitPath = ref.path ? pathRefToNative(ref.path, ctx) : undefined;
  if (explicitPath && !isPathInside(root.root, explicitPath)) {
    throw new PluginError(DomainCode.PERMISSION_DENIED, "Pi session path is outside the resolved session root", {
      details: { root: root.root, path: explicitPath },
    });
  }
  if (explicitPath && await isFile(explicitPath)) {
    const loaded = await loadSessionFile(ctx, root, explicitPath);
    return { root, filePath: explicitPath, ...loaded };
  }
  if (!ref.nativeId) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Pi session reference has neither a readable path nor nativeId", { details: { ref } });
  }
  const files = await walkFiles(root.root, operationSignal(ctx));
  for (const filePath of files) {
    try {
      const loaded = await loadSessionFile(ctx, root, filePath);
      if (loaded.parsed.summary.nativeId === ref.nativeId || path.basename(filePath).includes(ref.nativeId)) {
        return { root, filePath, ...loaded };
      }
    } catch (error) {
      if (error instanceof PluginError && error.domainCode === DomainCode.OPERATION_CANCELLED) throw error;
      ctx.log?.warn("pi.locate.skip", { filePath, error: error instanceof Error ? error.message : String(error) });
    }
  }
  throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Pi session was not found", { details: { nativeId: ref.nativeId, root: root.root, explicitPath, explicitExists: explicitPath ? await pathExists(explicitPath) : false, refPath: ref.path } });
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    let root: PiRoot;
    try {
      root = await discoverPiRoot(ctx);
    } catch (error) {
      return {
        installed: false,
        healthy: false,
        harnessId: "pi",
        executable: "pi",
        storageRoots: [],
        limitations: [`Pi storage discovery failed: ${error instanceof Error ? error.message : String(error)}`],
        metadata: { readOnly: false, nativeWrite: false },
      };
    }
    const limitations = [
      "Native write uses the official Pi v3 JSONL schema with same-directory fsync + rename publication, manifest, journal, and rollback.",
      "Native resume uses the official `pi --session <path>` command.",
    ];
    if (root.customOutsideDefault) {
      limitations.push("PI_CODING_AGENT_SESSION_DIR points outside ~/.pi/agent; the packaged runtime must explicitly grant that read/write root.");
    }
    return {
      installed: root.exists || Boolean(root.version),
      healthy: root.exists,
      harnessId: "pi",
      version: root.version,
      executable: "pi",
      storageRoots: [rootPathRef(root)],
      limitations,
      metadata: {
        readOnly: false,
        nativeWrite: true,
        writeStrategy: "official-jsonl-v3-atomic",
        root: toPathRef(root.root),
        rootSource: root.source,
        customOutsideDefault: root.customOutsideDefault,
        packageName: root.packageName,
        supportedSessionVersions: [1, 2, 3],
      },
    };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    const root = await discoverPiRoot(ctx, queryRoot(query));
    if (!root.exists) return { sessions: [], nextCursor: null, total: 0, snapshotId: hashCanonical({ total: 0, ids: [] }) };
    const files = await walkFiles(root.root, operationSignal(ctx));
    const summaries: SessionSummary[] = [];
    for (const filePath of files) {
      try {
        const { parsed } = await loadSessionFile(ctx, root, filePath);
        const summary = summaryFromParsed(parsed, filePath, root);
        if (query?.search) {
          const needle = query.search.toLowerCase();
          const haystack = `${summary.title ?? ""} ${summary.nativeId} ${parsed.summary.allMessagesText}`.toLowerCase();
          if (!haystack.includes(needle)) continue;
        }
        if (query?.projectId && summary.projectRef?.stableProjectKey !== query.projectId) continue;
        if (query?.since && Date.parse(summary.updatedAt ?? summary.createdAt) < Date.parse(query.since)) continue;
        if (query?.until && Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(query.until)) continue;
        summaries.push(summary);
      } catch (error) {
        if (error instanceof PluginError && error.domainCode === DomainCode.OPERATION_CANCELLED) throw error;
        ctx.log?.warn("pi.list.skip", { filePath, error: error instanceof Error ? error.message : String(error) });
      }
    }
    summaries.sort((left, right) => Date.parse(right.updatedAt ?? right.createdAt) - Date.parse(left.updatedAt ?? left.createdAt));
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
    const ir = IRSchema.parse(buildPiIR(located.parsed, {
      pluginId: PLUGIN_ID,
      pluginVersion: manifest.version,
      nativeVersion: located.root.version,
      filePath: located.filePath,
      root: located.root.root,
      bytes: located.bytes,
      mtime: located.mtime,
    }));
    ctx.log?.debug("pi.read", {
      nativeId: ir.session.source.nativeId,
      entries: ir.entries.length,
      assets: ir.assets.length,
      degradations: ir.degradations.length,
      leafId: located.parsed.leafId,
    });
    return {
      ir,
      degradations: ir.degradations,
      extensions: {
        filePath: toPathRef(located.filePath),
        root: toPathRef(located.root.root),
        leafId: located.parsed.leafId,
        sessionVersion: located.parsed.summary.normalizedVersion,
        activeBranchEntryCount: located.parsed.activeBranch.length,
        rawEntryCount: located.parsed.entries.length,
      },
    };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(operationSignal(ctx));
    const ir = IRSchema.parse(input.ir);
    if (input.options?.conflictPolicy === "overwrite") {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Pi native write currently creates a new session and does not overwrite existing sessions");
    }
    const layout = await resolvePiWriteLayout(ctx, ir, input.target, input.options);
    const serialized = serializePiSession(ir, layout);
    let sourceRevisionHash = input.sourceRevisionHash ?? ir.session.source.fingerprint?.value ?? ir.session.source.sourceRevision?.value;
    if (!sourceRevisionHash) {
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
        root: toPathRef(layout.root),
        cwd: toPathRef(layout.cwd),
        targetDir: toPathRef(layout.targetDir),
        title: layout.title,
        nativeWrite: true,
      },
    };
    const losses: WritePlan["losses"] = serialized.degradations.map((degradation) => ({
      path: degradation.path,
      field: degradation.capability ?? "native",
      status: degradation.severity === "error" ? "degraded" : "transformed",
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
      estimatedBytes: Buffer.byteLength(serialized.text, "utf8"),
      dryRun: input.options?.dryRun,
      extensions: {
        adapterId: PLUGIN_ID,
        ir,
        nativeWrite: true,
        writeSupport: "official-jsonl-v3-atomic",
        targetRoot: layout.root,
        targetDir: layout.targetDir,
        targetPath: layout.targetPath,
        manifestPath: layout.manifestPath,
        nativeId: layout.nativeId,
        cwd: layout.cwd,
        title: layout.title,
        sourceFilePath: layout.sourceFilePath,
        sourceRevisionHash,
        transformerVersion: input.options?.transformerVersion ?? manifest.version,
        conflictPolicy: input.options?.conflictPolicy ?? "skip",
        counts: piCounts(ir, serialized),
      },
    };
    plan.extensions = { ...(plan.extensions ?? {}), planHash: computePiPlanHash(plan) };
    return plan;
  },

  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    const signal = operationSignal(ctx, options.signal);
    throwIfAborted(signal);
    assertPiPlanHash(plan, options.planHash);
    if (plan.mode !== "native" || plan.extensions?.nativeWrite !== true) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Pi beginWrite requires a native write plan");
    }
    await assertPiSourceForPlan(plan, manifest.limits.maxSessionBytes, signal);
    const ext = plan.extensions ?? {};
    const layout: PiWriteLayout = {
      root: String(ext.targetRoot),
      targetDir: String(ext.targetDir),
      targetPath: String(ext.targetPath),
      manifestPath: String(ext.manifestPath),
      nativeId: String(ext.nativeId),
      cwd: String(ext.cwd),
      title: String(ext.title),
      sourceFilePath: String(ext.sourceFilePath),
    };
    if (!layout.root || !layout.targetPath || !layout.manifestPath || !layout.nativeId || !layout.cwd) {
      throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Pi write plan is missing native layout fields");
    }
    const safeOperationId = options.operationId.replace(/[^A-Za-z0-9._-]/g, "_");
    if (!safeOperationId) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Pi operation id is invalid");
    const journalPath = path.join(layout.root, ".harnessbridge", "operations", `${safeOperationId}.json`);
    if (!isPathInside(layout.root, journalPath)) {
      throw new PluginError(DomainCode.PERMISSION_DENIED, "Pi journal path escapes the session root");
    }
    const existing = operations.get(options.operationId);
    if (existing) {
      if (existing.plan.extensions?.planHash !== options.planHash) {
        throw new PluginError(DomainCode.SOURCE_CHANGED, "Pi operation id was reused with a different plan hash");
      }
      if (existing.idempotencyKey !== options.idempotencyKey) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Pi operation id was reused with a different idempotency key");
      }
      return existing.operation;
    }
    if (await pathExists(journalPath)) {
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as Record<string, any>;
      if (journal.idempotencyKey === options.idempotencyKey) {
        if (journal.planHash !== options.planHash) {
          throw new PluginError(DomainCode.SOURCE_CHANGED, "Pi idempotency key was reused with a different plan hash");
        }
        const operation: WriteOperation = {
          operationId: options.operationId,
          journalToken: journalPath,
          state: journal.state,
          target: plan.target,
          createdAt: journal.createdAt,
        };
        operations.set(options.operationId, { operation, plan, updatedAt: journal.updatedAt ?? journal.createdAt, idempotencyKey: options.idempotencyKey });
        return operation;
      }
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Pi operation id already exists with a different idempotency key");
    }
    if ((await pathExists(layout.targetPath)) || (await pathExists(layout.manifestPath))) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Pi target already exists: ${layout.targetPath}`);
    }
    const serialized = serializePiSession(ext.ir as IR, layout);
    const counts = piCounts(ext.ir as IR, serialized);
    const staged = await atomicStage(layout.targetPath, serialized.text, signal);
    let stagedManifest: Awaited<ReturnType<typeof atomicStage>> | undefined;
    try {
      await assertFileHash(staged.tempPath, staged.sha256, staged.size, signal);
      const createdAt = new Date().toISOString();
      const manifestValue = buildPiManifest({
        operationId: options.operationId,
        plan,
        layout,
        sha256: staged.sha256,
        size: staged.size,
        state: "STAGED",
        counts,
        degradations: serialized.degradations,
        createdAt,
      });
      stagedManifest = await atomicStage(layout.manifestPath, `${JSON.stringify(manifestValue, null, 2)}\n`, signal);
      await assertFileHash(stagedManifest.tempPath, stagedManifest.sha256, stagedManifest.size, signal);
      const journal = {
        operationId: options.operationId,
        idempotencyKey: options.idempotencyKey,
        planHash: options.planHash,
        state: "STAGED",
        createdAt,
        updatedAt: createdAt,
        plan,
        layout,
        targetPath: layout.targetPath,
        manifestPath: layout.manifestPath,
        stagedPath: staged.tempPath,
        stagedSha256: staged.sha256,
        stagedSize: staged.size,
        stagedManifestPath: stagedManifest.tempPath,
        stagedManifestSha256: stagedManifest.sha256,
        stagedManifestSize: stagedManifest.size,
        targetExisted: false,
        manifestExisted: false,
        counts,
        writeDegradations: serialized.degradations,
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
      await fs.rm(staged.tempPath, { force: true }).catch(() => undefined);
      if (stagedManifest) await fs.rm(stagedManifest.tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    const signal = operationSignal(ctx, options?.signal);
    throwIfAborted(signal);
    const journalPath = operation.journalToken;
    let journal: Record<string, any>;
    try {
      journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as Record<string, any>;
    } catch (error) {
      throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Pi staged operation journal was not found", {
        details: { operationId: operation.operationId, journalPath },
      });
    }
    const expected = String(journal.planHash ?? "");
    if (options?.planHash && options.planHash !== expected) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "Pi write plan hash mismatch", { details: { expected, actual: options.planHash } });
    }
    if (journal.state === "COMMITTED") return journal.result as WriteResult;
    if (journal.state !== "STAGED") {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Pi operation is not staged: ${journal.state}`);
    }
    const plan = journal.plan as WritePlan;
    assertPiPlanHash(plan, expected);
    await assertPiSourceForPlan(plan, manifest.limits.maxSessionBytes, signal);
    await assertFileHash(String(journal.stagedPath), String(journal.stagedSha256), Number(journal.stagedSize), signal);
    await assertFileHash(String(journal.stagedManifestPath), String(journal.stagedManifestSha256), Number(journal.stagedManifestSize), signal);
    const targetPath = String(journal.targetPath);
    const manifestPath = String(journal.manifestPath);
    if ((await pathExists(targetPath)) || (await pathExists(manifestPath))) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Pi target appeared while staging: ${targetPath}`);
    }
    const committedAt = new Date().toISOString();
    const layout = journal.layout as PiWriteLayout;
    const manifestValue = buildPiManifest({
      operationId: operation.operationId,
      plan,
      layout,
      sha256: String(journal.stagedSha256),
      size: Number(journal.stagedSize),
      state: "COMMITTED",
      counts: journal.counts,
      degradations: journal.writeDegradations ?? [],
      createdAt: committedAt,
    });
    const finalManifest = await atomicStage(manifestPath, `${JSON.stringify(manifestValue, null, 2)}\n`, signal);
    await assertFileHash(finalManifest.tempPath, finalManifest.sha256, finalManifest.size, signal);
    journal.state = "COMMIT_UNKNOWN";
    journal.finalManifestPath = finalManifest.tempPath;
    journal.finalManifestSha256 = finalManifest.sha256;
    journal.finalManifestSize = finalManifest.size;
    journal.targetExisted = false;
    journal.manifestExisted = false;
    journal.updatedAt = new Date().toISOString();
    await writeJsonAtomic(journalPath, journal, signal);
    try {
      throwIfAborted(signal);
      await fs.rename(String(journal.stagedPath), targetPath);
      throwIfAborted(signal);
      await fs.rename(finalManifest.tempPath, manifestPath);
      await removeFileIfExists(String(journal.stagedManifestPath), signal).catch(() => undefined);
      const verification = await this.verifySession(ctx, plan.target, { planHash: expected });
      if (!verification.ok) {
        throw new PluginError(DomainCode.VERIFICATION_FAILED, "Pi target verification failed", { details: { checks: verification.checks } });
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
      await writeJsonAtomic(journalPath, journal, signal);
      const stored = operations.get(operation.operationId);
      if (stored) {
        stored.operation = { ...stored.operation, state: "COMMIT_UNKNOWN" };
        stored.updatedAt = committedAt;
      }
      return result;
    } catch (error) {
      await rollbackPiJournal(journalPath, signal).catch((rollbackError) => {
        journal.rollbackError = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      });
      journal.error = error instanceof Error ? error.message : String(error);
      journal.updatedAt = new Date().toISOString();
      await writeJsonAtomic(journalPath, journal, signal).catch(() => undefined);
      throw error;
    }
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    const checks: VerificationReport["checks"] = [];
    const degradations: Degradation[] = [];
    let filePath = "";
    try {
      const read = await this.readSession(ctx, ref);
      filePath = String(read.ir.session.source.locator.filePath ?? "");
      checks.push({ name: "source-readable", ok: true, actual: { entries: read.ir.entries.length, assets: read.ir.assets.length } });
      const actualRevision = read.ir.session.source.sourceRevision?.value;
      checks.push({
        name: "source-revision",
        ok: !expected?.sourceRevisionHash || Boolean(expected?.planHash) || actualRevision === expected.sourceRevisionHash,
        expected: expected?.sourceRevisionHash,
        actual: actualRevision,
      });
      checks.push({
        name: "active-branch",
        ok: typeof read.ir.extensions?.leafId === "string" || read.ir.extensions?.leafId === null,
        actual: { leafId: read.ir.extensions?.leafId, activeBranchEntryCount: read.ir.extensions?.activeBranchEntryCount },
      });
      if (expected?.planHash) {
        const manifestPath = `${filePath}.harnessbridge.manifest.json`;
        const manifestValue = JSON.parse(await fs.readFile(manifestPath, "utf8")) as Record<string, any>;
        const bytes = await fs.readFile(filePath);
        const actualHash = sha256Bytes(bytes);
        checks.push({
          name: "native-write-committed",
          ok: manifestValue.state === "COMMITTED" && manifestValue.planHash === expected.planHash,
          expected: expected.planHash,
          actual: manifestValue.planHash,
        });
        checks.push({
          name: "manifest-artifact-hash",
          ok: manifestValue.artifact?.sha256 === actualHash && manifestValue.artifact?.size === bytes.length,
          expected: { sha256: manifestValue.artifact?.sha256, size: manifestValue.artifact?.size },
          actual: { sha256: actualHash, size: bytes.length },
        });
        checks.push({
          name: "manifest-target-id",
          ok: manifestValue.target?.nativeId === read.ir.session.source.nativeId,
          expected: manifestValue.target?.nativeId,
          actual: read.ir.session.source.nativeId,
        });
        checks.push({
          name: "manifest-target-title",
          ok: manifestValue.target?.title === read.ir.session.title,
          expected: manifestValue.target?.title,
          actual: read.ir.session.title,
        });
      }
      degradations.push(...(read.degradations ?? []));
    } catch (error) {
      checks.push({ name: "source-readable", ok: false, message: error instanceof Error ? error.message : String(error) });
      if (expected?.planHash) {
        checks.push({ name: "native-write-committed", ok: false, expected: expected.planHash, actual: null, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { ok: checks.every((check) => check.ok), checks, degradations, verifiedAt: new Date().toISOString(), target: ref, extensions: { filePath } };
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    if (!(await pathExists(operation.journalToken))) {
      operations.delete(operation.operationId);
      return { ok: true, operationId: operation.operationId, alreadyAbsent: true };
    }
    await rollbackPiJournal(operation.journalToken, operationSignal(ctx));
    operations.delete(operation.operationId);
    return { ok: true, operationId: operation.operationId };
  },

  async operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    const stored = operations.get(operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Pi operation was not found", { details: { operationId } });
    let state: OperationStatus["state"] = "STAGED";
    let progress = 0;
    let message = "Pi native write staged";
    let result: unknown;
    try {
      const journal = JSON.parse(await fs.readFile(stored.operation.journalToken, "utf8")) as Record<string, any>;
      if (journal.state === "COMMITTED") {
        state = "COMMITTED";
        progress = 1;
        message = "Pi native write committed";
        result = journal.result;
      } else if (journal.state === "COMMIT_UNKNOWN") {
        state = "COMMIT_UNKNOWN";
        progress = 0.75;
        message = "Pi native write publication outcome requires reconciliation";
      } else if (journal.state === "ROLLED_BACK") {
        state = "ROLLED_BACK";
        progress = 1;
        message = "Pi native write rolled back";
      }
      stored.updatedAt = journal.updatedAt ?? stored.updatedAt;
    } catch {
      state = "FAILED";
      message = "Pi native write journal is unavailable";
    }
    return { operationId, state, progress, message, updatedAt: stored.updatedAt, ...(result ? { result } : {}) };
  },

  async cancelOperation(ctx: PluginContext, operationId: string) {
    const stored = operations.get(operationId);
    if (stored && await pathExists(stored.operation.journalToken)) {
      const journal = JSON.parse(await fs.readFile(stored.operation.journalToken, "utf8")) as Record<string, any>;
      if (journal.state === "STAGED") await rollbackPiJournal(stored.operation.journalToken, operationSignal(ctx));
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
        extensions: { nativeResume: false, nativeWrite: true, reason: "Handoff explicitly requested; native Pi write remains available." },
      };
    }
    const filePath = String(read.ir.session.source.locator.filePath ?? "");
    if (!filePath) {
      throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Pi session file path is unavailable for native resume", { details: { nativeId } });
    }
    return {
      mode: "native",
      pluginId: PLUGIN_ID,
      nativeId,
      command: {
        executableId: "pi",
        argv: ["--session", filePath],
        cwd: read.ir.session.cwd,
        env: {},
      },
      dryRun: options?.dryRun,
      extensions: {
        nativeResume: true,
        nativeWrite: true,
        evidence: "Official Pi CLI supports `pi --session <path|id>`; the full path avoids cwd-dependent partial-id lookup.",
      },
    };
  },

  dispose() {
    operations.clear();
  },
});

export default adapter;
