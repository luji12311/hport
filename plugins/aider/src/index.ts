import { randomUUID } from "node:crypto";
import { promises as fs, statSync } from "node:fs";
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
  getEnv,
  getHome,
  handoffMarkdown,
  isDirectory,
  isFile,
  isPathInside,
  pathExists,
  pathRefToNative,
  readSourceFile,
  sha256Bytes,
  throwIfAborted,
  toPathRef,
} from "./common.js";
import { buildAiderIR, parseAiderFile, type AiderSessionSegment, type ParsedAiderFile } from "./parser.js";
import {
  aiderCounts,
  assertAiderPlanHash,
  assertAiderSourceUnchanged,
  assertFileHash,
  atomicStage,
  buildAiderManifest,
  computeAiderPlanHash,
  removeFileIfExists,
  resolveAiderWriteLayout,
  rollbackAiderJournal,
  serializeAiderSession,
  writeJsonAtomic,
  type AiderWriteLayout,
} from "./native-write.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.aider",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Aider 原生会话", en: "Aider Native Sessions" },
  description: {
    "zh-CN": "发现、读取并以 Aider 官方 Markdown 历史格式原子写入可恢复会话，支持 journal、manifest 与精确回滚",
    en: "Discover, read, and atomically write resumable sessions using Aider's official Markdown history format with journals, manifests, and exact rollback",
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
    "timestamps.message",
    "handoff.markdown",
    "handoff.prompt",
    "atomic_write",
    "source_fingerprint",
    "native_version_pinning",
  ],
  permissions: ["session.discover", "session.read", "session.write", "fs.read", "fs.write", "env.read"],
  limits: {
    maxRpcFrameBytes: 16_777_216,
    maxSessionBytes: 268_435_456,
    maxAssetBytes: 104_857_600,
    maxAssetsPerSession: 1_000,
    maxEntriesPerRead: 100_000,
    operationTimeoutMs: 300_000,
    maxConcurrentOperations: 2,
  },
  compatibility: { core: ">=0.1.0", harnessVersions: [">=0.47.2"], testedHarnessVersions: ["0.47.2-dev"] },
  handoff: { markdown: true, prompt: true, referenceFile: false, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: ["~/.aider", "~/.aider.chat.history.md", "$AIDER_CHAT_HISTORY_FILE"],
    format: ["aider-chat-history-markdown-v1"],
    nativeWrite: "official-markdown-custom-file-atomic",
    readOnly: false,
    official: {
      repository: "https://github.com/Aider-AI/aider",
      documentation: "https://aider.chat/docs/config/options.html",
      parser: "https://github.com/Aider-AI/aider/blob/main/aider/utils.py#split_chat_history_markdown",
    },
    parserProfiles: [
      { id: "aider-chat-history-markdown-v1", version: 1, verification: "official-source-verified" },
    ],
    runtime: {
      env: ["AIDER_CHAT_HISTORY_FILE", "AIDER_VERSION"],
      fs: { read: ["~"], write: ["~/.aider"] },
    },
  },
};

ManifestSchema.parse(manifest);

const PLUGIN_ID = manifest.id;
const operations = new Map<string, { operation: WriteOperation; plan: WritePlan; updatedAt: string; idempotencyKey: string }>();

interface AiderRoot {
  root: string;
  defaultRoot: string;
  aiderHome: string;
  home: string;
  envFile?: string;
  source: "default" | "env" | "override";
  exists: boolean;
  version?: string;
  executable?: string;
}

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

function findExecutable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory.trim()) continue;
    for (const candidate of [name, `${name}.cmd`, `${name}.exe`]) {
      const fullPath = path.join(directory, candidate);
      try {
        if (statSync(fullPath).isFile()) return fullPath;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return undefined;
}

async function discoverAiderRoot(ctx: PluginContext, override?: string): Promise<AiderRoot> {
  const env = getEnv(ctx);
  const home = getHome(ctx);
  const aiderHome = path.join(home, ".aider");
  const defaultRoot = path.join(aiderHome, "harnessbridge");
  const envFile = env.AIDER_CHAT_HISTORY_FILE?.trim() ? path.resolve(env.AIDER_CHAT_HISTORY_FILE.trim()) : undefined;
  const requested = override?.trim() || envFile;
  const root = requested ? path.resolve(requested) : defaultRoot;
  const source: AiderRoot["source"] = override?.trim() ? "override" : envFile ? "env" : "default";
  const executable = findExecutable("aider", env);
  return {
    root,
    defaultRoot,
    aiderHome,
    home,
    envFile,
    source,
    exists: await pathExists(root),
    version: env.AIDER_VERSION?.trim() || undefined,
    executable,
  };
}

async function markdownFiles(directory: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
      .map((entry) => path.join(directory, entry.name))
      .sort();
  } catch {
    return [];
  }
}

async function candidateHistoryFiles(ctx: PluginContext, override?: string): Promise<string[]> {
  const root = await discoverAiderRoot(ctx, override);
  const files: string[] = [];
  if (override) {
    if (await isFile(root.root)) files.push(root.root);
    else if (await isDirectory(root.root)) {
      files.push(path.join(root.root, ".aider.chat.history.md"));
      files.push(...await markdownFiles(path.join(root.root, ".aider", "harnessbridge")));
      files.push(...await markdownFiles(path.join(root.root, "harnessbridge")));
    }
  } else {
    if (root.envFile) files.push(root.envFile);
    files.push(path.join(root.home, ".aider.chat.history.md"));
    files.push(...await markdownFiles(root.defaultRoot));
  }
  const resolved = [...new Set(files.map((file) => path.resolve(file)))];
  const existing: string[] = [];
  for (const file of resolved) if (await isFile(file)) existing.push(file);
  return existing;
}

async function loadHistoryFile(ctx: PluginContext, filePath: string, root: string): Promise<{ parsed: ParsedAiderFile; bytes: Buffer; mtime: number }> {
  const source = await readSourceFile(filePath, manifest.limits.maxSessionBytes, operationSignal(ctx));
  const parsed = parseAiderFile(filePath, source.bytes, root, source.mtime);
  return { parsed, bytes: source.bytes, mtime: source.mtime };
}

function summaryFromSegment(segment: AiderSessionSegment, root: string): SessionSummary {
  return {
    id: `aider:${segment.nativeId}`,
    nativeId: segment.nativeId,
    title: segment.title,
    projectRef: {
      stableProjectKey: `aider:${process.platform === "win32" ? segment.cwd.toLowerCase() : segment.cwd}`,
      name: path.basename(segment.cwd),
    },
    createdAt: segment.createdAt,
    updatedAt: segment.updatedAt,
    messageCount: segment.messages.filter((message) => message.role === "user" || message.role === "assistant").length,
    lifecycle: "active",
    sourcePresence: "present",
    sessionKind: "main",
    path: toPathRef(segment.filePath),
    metadata: {
      root: toPathRef(root),
      cwd: segment.cwd,
      segmentStartLine: segment.startLine,
      segmentEndLine: segment.endLine,
      segmentSha256: segment.segmentSha256,
      rawMessageCount: segment.messages.length,
    },
  };
}

async function locateSession(ctx: PluginContext, ref: SessionRef): Promise<{ root: AiderRoot; filePath: string; parsed: ParsedAiderFile; bytes: Buffer; mtime: number; segment: AiderSessionSegment }> {
  const overrideValue = refRoot(ref);
  const override = typeof overrideValue === "string" ? overrideValue : overrideValue?.absolutePath;
  const root = await discoverAiderRoot(ctx, override);
  const explicitPath = ref.path ? pathRefToNative(ref.path, ctx) : undefined;
  if (explicitPath && !isPathInside(root.home, explicitPath)) {
    throw new PluginError(DomainCode.PERMISSION_DENIED, "Aider session path is outside the home read root", {
      details: { home: root.home, path: explicitPath },
    });
  }
  if (explicitPath && await isFile(explicitPath)) {
    const loaded = await loadHistoryFile(ctx, explicitPath, root.root);
    const segment = loaded.parsed.segments.find((item) => item.nativeId === ref.nativeId);
    if (segment) return { root, filePath: explicitPath, ...loaded, segment };
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Aider session was not found in the explicit history file", {
      details: { nativeId: ref.nativeId, filePath: explicitPath },
    });
  }
  const files = await candidateHistoryFiles(ctx, override);
  for (const filePath of files) {
    try {
      const loaded = await loadHistoryFile(ctx, filePath, root.root);
      const segment = loaded.parsed.segments.find((item) => item.nativeId === ref.nativeId);
      if (segment) return { root, filePath, ...loaded, segment };
    } catch (error) {
      if (error instanceof PluginError && error.domainCode === DomainCode.OPERATION_CANCELLED) throw error;
      ctx.log?.warn("aider.locate.skip", { filePath, error: error instanceof Error ? error.message : String(error) });
    }
  }
  throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Aider session was not found", {
    details: { nativeId: ref.nativeId, root: root.root, explicitPath },
  });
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
      cwd: ir.session.cwd,
      segmentStartLine: ir.extensions?.segmentStartLine,
      segmentEndLine: ir.extensions?.segmentEndLine,
      segmentSha256: ir.extensions?.segmentSha256,
    },
  };
}

async function assertAiderSourceForPlan(plan: WritePlan, signal?: AbortSignal): Promise<void> {
  if (plan.source.pluginId !== PLUGIN_ID) {
    if (typeof plan.extensions?.sourceRevisionHash !== "string" || !plan.extensions.sourceRevisionHash) {
      throw new PluginError(DomainCode.INVALID_IR, "Aider cross-plugin write is missing the Core source fingerprint");
    }
    return;
  }
  await assertAiderSourceUnchanged(plan, manifest.limits.maxSessionBytes, signal);
}
export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const root = await discoverAiderRoot(ctx);
    const installed = root.exists || await pathExists(root.aiderHome) || Boolean(root.executable) || Boolean(root.envFile);
    const healthy = root.exists || Boolean(root.executable) || Boolean(root.envFile);
    const limitations = [
      "Native write creates an independent Markdown history file under ~/.aider/harnessbridge and resumes it with the official --chat-history-file/--restore-chat-history flags.",
      "Aider Markdown has no stable tool-call IDs; tool output and linkage are preserved as degraded text.",
    ];
    if (root.source === "env" && root.envFile && !isPathInside(root.home, root.envFile)) {
      limitations.push("AIDER_CHAT_HISTORY_FILE points outside the home read root; the packaged runtime must explicitly grant that path.");
    }
    return {
      installed,
      healthy,
      harnessId: "aider",
      version: root.version,
      executable: root.executable ?? "aider",
      storageRoots: [toPathRef(root.aiderHome), ...(root.envFile ? [toPathRef(root.envFile)] : [])],
      limitations,
      metadata: {
        readOnly: false,
        nativeWrite: true,
        writeStrategy: "official-markdown-custom-file-atomic",
        root: toPathRef(root.root),
        rootSource: root.source,
        executableFound: Boolean(root.executable),
        parserProfile: "aider-chat-history-markdown-v1",
      },
    };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    const root = await discoverAiderRoot(ctx, queryRoot(query));
    const files = await candidateHistoryFiles(ctx, queryRoot(query));
    const summaries: SessionSummary[] = [];
    for (const filePath of files) {
      try {
        const { parsed } = await loadHistoryFile(ctx, filePath, root.root);
        for (const segment of parsed.segments) {
          const summary = summaryFromSegment(segment, root.root);
          if (query?.search) {
            const needle = query.search.toLowerCase();
            const haystack = `${summary.title ?? ""} ${summary.nativeId} ${segment.messages.map((message) => message.content).join(" ")}`.toLowerCase();
            if (!haystack.includes(needle)) continue;
          }
          if (query?.projectId && summary.projectRef?.stableProjectKey !== query.projectId) continue;
          if (query?.since && Date.parse(summary.updatedAt ?? summary.createdAt) < Date.parse(query.since)) continue;
          if (query?.until && Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(query.until)) continue;
          summaries.push(summary);
        }
      } catch (error) {
        if (error instanceof PluginError && error.domainCode === DomainCode.OPERATION_CANCELLED) throw error;
        ctx.log?.warn("aider.list.skip", { filePath, error: error instanceof Error ? error.message : String(error) });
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
    const ir = IRSchema.parse(buildAiderIR(located.parsed, located.segment, {
      pluginId: PLUGIN_ID,
      pluginVersion: manifest.version,
      nativeVersion: located.root.version,
      filePath: located.filePath,
      root: located.root.root,
      bytes: located.bytes,
      mtime: located.mtime,
      segment: located.segment,
    }));
    ctx.log?.debug("aider.read", {
      nativeId: ir.session.source.nativeId,
      entries: ir.entries.length,
      degradations: ir.degradations.length,
      segmentStartLine: located.segment.startLine,
      segmentEndLine: located.segment.endLine,
    });
    return {
      ir,
      degradations: ir.degradations,
      extensions: {
        filePath: toPathRef(located.filePath),
        root: toPathRef(located.root.root),
        nativeId: located.segment.nativeId,
        segmentStartLine: located.segment.startLine,
        segmentEndLine: located.segment.endLine,
        segmentSha256: located.segment.segmentSha256,
        rawMessageCount: located.segment.messages.length,
      },
    };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(operationSignal(ctx));
    const ir = IRSchema.parse(input.ir);
    if (input.options?.conflictPolicy === "overwrite") {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Aider native write currently creates a new history file and does not overwrite existing files");
    }
    const layout = await resolveAiderWriteLayout(ctx, ir, input.target, input.options);
    const serialized = serializeAiderSession(ir, layout);
    let sourceRevisionHash = input.sourceRevisionHash ?? ir.session.source.fingerprint?.value ?? ir.session.source.sourceRevision?.value;
    if (!sourceRevisionHash && ir.session.source.pluginId === PLUGIN_ID) {
      const source = await readSourceFile(layout.sourceFilePath, manifest.limits.maxSessionBytes, operationSignal(ctx));
      sourceRevisionHash = sha256Bytes(source.bytes);
    }
    if (!sourceRevisionHash) {
      throw new PluginError(DomainCode.INVALID_IR, "Aider write plan is missing a source fingerprint");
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
        writeSupport: "official-markdown-custom-file-atomic",
        targetRoot: layout.root,
        targetPath: layout.targetPath,
        manifestPath: layout.manifestPath,
        nativeId: layout.nativeId,
        cwd: layout.cwd,
        title: layout.title,
        sourceFilePath: layout.sourceFilePath,
        sourceRevisionHash,
        transformerVersion: input.options?.transformerVersion ?? manifest.version,
        conflictPolicy: input.options?.conflictPolicy ?? "skip",
        counts: aiderCounts(ir, serialized),
      },
    };
    plan.extensions = { ...(plan.extensions ?? {}), planHash: computeAiderPlanHash(plan) };
    return plan;
  },
  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    const signal = operationSignal(ctx, options.signal);
    throwIfAborted(signal);
    assertAiderPlanHash(plan, options.planHash);
    if (plan.mode !== "native" || plan.extensions?.nativeWrite !== true) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Aider beginWrite requires a native write plan");
    }
    await assertAiderSourceForPlan(plan, signal);
    const ext = plan.extensions ?? {};
    const layout: AiderWriteLayout = {
      root: String(ext.targetRoot),
      targetPath: String(ext.targetPath),
      manifestPath: String(ext.manifestPath),
      nativeId: String(ext.nativeId),
      cwd: String(ext.cwd),
      title: String(ext.title),
      sourceFilePath: String(ext.sourceFilePath),
    };
    if (!layout.root || !layout.targetPath || !layout.manifestPath || !layout.nativeId || !layout.cwd) {
      throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Aider write plan is missing native layout fields");
    }
    const safeOperationId = options.operationId.replace(/[^A-Za-z0-9._-]/g, "_");
    if (!safeOperationId) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Aider operation id is invalid");
    const journalPath = path.join(layout.root, ".harnessbridge", "operations", `${safeOperationId}.json`);
    if (!isPathInside(layout.root, journalPath)) {
      throw new PluginError(DomainCode.PERMISSION_DENIED, "Aider journal path escapes the session root");
    }
    const existing = operations.get(options.operationId);
    if (existing) {
      if (existing.plan.extensions?.planHash !== options.planHash) {
        throw new PluginError(DomainCode.SOURCE_CHANGED, "Aider operation id was reused with a different plan hash");
      }
      if (existing.idempotencyKey !== options.idempotencyKey) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Aider operation id was reused with a different idempotency key");
      }
      return existing.operation;
    }
    if (await pathExists(journalPath)) {
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as Record<string, any>;
      if (journal.idempotencyKey === options.idempotencyKey) {
        if (journal.planHash !== options.planHash) {
          throw new PluginError(DomainCode.SOURCE_CHANGED, "Aider idempotency key was reused with a different plan hash");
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
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Aider operation id already exists with a different idempotency key");
    }
    if ((await pathExists(layout.targetPath)) || (await pathExists(layout.manifestPath))) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Aider target already exists: ${layout.targetPath}`);
    }
    const serialized = serializeAiderSession(ext.ir as IR, layout);
    const counts = aiderCounts(ext.ir as IR, serialized);
    let staged: Awaited<ReturnType<typeof atomicStage>>;
    try {
      staged = await atomicStage(layout.targetPath, serialized.text, signal);
    } catch (error) {
      throw new PluginError(DomainCode.INTERNAL_ERROR, `Aider stage failed: ${error instanceof Error ? error.message : String(error)}`, {
        details: { layout, stack: error instanceof Error ? error.stack : undefined },
      });
    }
    let stagedManifest: Awaited<ReturnType<typeof atomicStage>> | undefined;
    try {
      await assertFileHash(staged.tempPath, staged.sha256, staged.size, signal);
      const createdAt = new Date().toISOString();
      const manifestValue = buildAiderManifest({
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
    let journal: Record<string, any>;
    try {
      journal = JSON.parse(await fs.readFile(operation.journalToken, "utf8")) as Record<string, any>;
    } catch (error) {
      throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Aider staged operation journal was not found", {
        details: { operationId: operation.operationId, journalPath: operation.journalToken },
      });
    }
    const expected = String(journal.planHash ?? "");
    if (options?.planHash && options.planHash !== expected) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "Aider write plan hash mismatch", { details: { expected, actual: options.planHash } });
    }
    if (journal.state === "COMMITTED") return journal.result as WriteResult;
    if (journal.state !== "STAGED") {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Aider operation is not staged: ${journal.state}`);
    }
    const plan = journal.plan as WritePlan;
    assertAiderPlanHash(plan, expected);
    await assertAiderSourceForPlan(plan, signal);
    await assertFileHash(String(journal.stagedPath), String(journal.stagedSha256), Number(journal.stagedSize), signal);
    await assertFileHash(String(journal.stagedManifestPath), String(journal.stagedManifestSha256), Number(journal.stagedManifestSize), signal);
    if ((await pathExists(String(journal.targetPath))) || (await pathExists(String(journal.manifestPath)))) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `Aider target appeared while staging: ${journal.targetPath}`);
    }
    const committedAt = new Date().toISOString();
    const layout = journal.layout as AiderWriteLayout;
    const manifestValue = buildAiderManifest({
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
    const finalManifest = await atomicStage(String(journal.manifestPath), `${JSON.stringify(manifestValue, null, 2)}\n`, signal);
    await assertFileHash(finalManifest.tempPath, finalManifest.sha256, finalManifest.size, signal);
    journal.state = "COMMIT_UNKNOWN";
    journal.finalManifestPath = finalManifest.tempPath;
    journal.finalManifestSha256 = finalManifest.sha256;
    journal.finalManifestSize = finalManifest.size;
    journal.updatedAt = new Date().toISOString();
    await writeJsonAtomic(operation.journalToken, journal, signal);
    try {
      throwIfAborted(signal);
      await fs.rename(String(journal.stagedPath), String(journal.targetPath));
      throwIfAborted(signal);
      await fs.rename(finalManifest.tempPath, String(journal.manifestPath));
      await removeFileIfExists(String(journal.stagedManifestPath), signal).catch(() => undefined);
      const verification = await this.verifySession(ctx, plan.target, { planHash: expected });
      if (!verification.ok) {
        throw new PluginError(DomainCode.VERIFICATION_FAILED, "Aider target verification failed", { details: { checks: verification.checks } });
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
      if (stored) {
        stored.operation = { ...stored.operation, state: "COMMIT_UNKNOWN" };
        stored.updatedAt = committedAt;
      }
      return result;
    } catch (error) {
      await rollbackAiderJournal(operation.journalToken, signal).catch((rollbackError) => {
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
        name: "native-message-count",
        ok: typeof read.ir.extensions?.rawMessageCount === "number",
        actual: { rawMessageCount: read.ir.extensions?.rawMessageCount, irEntries: read.ir.entries.length },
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
          ok: !ref.metadata?.title || manifestValue.target?.title === ref.metadata.title,
          expected: ref.metadata?.title ?? manifestValue.target?.title,
          actual: manifestValue.target?.title,
        });
        checks.push({
          name: "manifest-counts",
          ok: manifestValue.counts?.parsedEntryCount === read.ir.extensions?.rawMessageCount,
          expected: manifestValue.counts?.parsedEntryCount,
          actual: read.ir.extensions?.rawMessageCount,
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
    await rollbackAiderJournal(operation.journalToken, operationSignal(ctx));
    operations.delete(operation.operationId);
    return { ok: true, operationId: operation.operationId };
  },

  async operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    const stored = operations.get(operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Aider operation was not found", { details: { operationId } });
    let state: OperationStatus["state"] = "STAGED";
    let progress = 0;
    let message = "Aider native write staged";
    let result: unknown;
    try {
      const journal = JSON.parse(await fs.readFile(stored.operation.journalToken, "utf8")) as Record<string, any>;
      if (journal.state === "COMMITTED") {
        state = "COMMITTED";
        progress = 1;
        message = "Aider native write committed";
        result = journal.result;
      } else if (journal.state === "COMMIT_UNKNOWN") {
        state = "COMMIT_UNKNOWN";
        progress = 0.75;
        message = "Aider native write publication outcome requires reconciliation";
      } else if (journal.state === "ROLLED_BACK") {
        state = "ROLLED_BACK";
        progress = 1;
        message = "Aider native write rolled back";
      }
      stored.updatedAt = journal.updatedAt ?? stored.updatedAt;
    } catch {
      state = "FAILED";
      message = "Aider native write journal is unavailable";
    }
    return { operationId, state, progress, message, updatedAt: stored.updatedAt, ...(result ? { result } : {}) };
  },

  async cancelOperation(ctx: PluginContext, operationId: string) {
    const stored = operations.get(operationId);
    if (stored && await pathExists(stored.operation.journalToken)) {
      const journal = JSON.parse(await fs.readFile(stored.operation.journalToken, "utf8")) as Record<string, any>;
      if (journal.state === "STAGED") await rollbackAiderJournal(stored.operation.journalToken, operationSignal(ctx));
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
        extensions: { nativeResume: false, nativeWrite: true, reason: "Handoff explicitly requested; native Aider write remains available." },
      };
    }
    const filePath = String(read.ir.session.source.locator.filePath ?? "");
    if (!filePath) {
      throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Aider session file path is unavailable for native resume", { details: { nativeId } });
    }
    return {
      mode: "native",
      pluginId: PLUGIN_ID,
      nativeId,
      command: {
        executableId: "aider",
        argv: ["--chat-history-file", filePath, "--restore-chat-history"],
        cwd: read.ir.session.cwd,
        env: {},
      },
      dryRun: options?.dryRun,
      extensions: {
        nativeResume: true,
        nativeWrite: true,
        evidence: "Official Aider options document --chat-history-file and --restore-chat-history; base_coder restores messages with utils.split_chat_history_markdown.",
      },
    };
  },

  dispose() {
    operations.clear();
  },
});

export default adapter;