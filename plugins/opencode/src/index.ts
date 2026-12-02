import { createHash, randomUUID } from "node:crypto";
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
  VerificationReport,
  WriteOperation,
  WritePlan,
  WriteResult,
} from "@harnessbridge/protocol";
import {
  assertFileHash,
  atomicStage,
  handoffMarkdown,
  isoTimestamp,
  isPathInside,
  makeDegradation,
  openCodeId,
  pathExists,
  pathRefToNative,
  readJsonFile,
  removeFileIfExists,
  safeId,
  sha256File,
  throwIfAborted,
  toPathRef,
  writeJsonAtomic,
  type Json,
} from "./common.js";
import {
  assertOpenCodeSchema,
  databaseExists,
  databaseMtime,
  isNativeWritableRoot,
  openDatabase,
  resolveOpenCodeRoot,
  rootPathRef,
  type OpenCodeRoot,
} from "./discovery.js";
import {
  deleteOpenCodeSession,
  exportOpenCodeSession,
  getOpenCodeCliProfile,
  getOpenCodeVersion,
  importOpenCodeSession,
  resolveOpenCodeExecutable,
} from "./cli.js";
import { buildOpenCodeIR, detectOpenCodeSchema, listSnapshots, loadSnapshot, sessionExists } from "./parser.js";
import { semanticExportHash, serializeOpenCodeSession } from "./native-write.js";
import { serializeOpenCodeSessionV2 } from "./native-write-v2.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.opencode",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "OpenCode 原生会话", en: "OpenCode Native Sessions" },
  description: {
    "zh-CN": "只读解析 OpenCode SQLite 会话，并通过官方 CLI import 原子创建可恢复会话",
    en: "Read OpenCode SQLite sessions and create resumable sessions through the official CLI import command",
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
    "images.reference",
    "artifacts",
    "timestamps.message",
    "timestamps.event",
    "usage.tokens",
    "compaction",
    "lineage",
    "handoff.markdown",
    "handoff.prompt",
    "atomic_write",
    "source_fingerprint",
    "native_version_pinning",
  ],
  permissions: ["session.discover", "session.read", "session.write", "fs.read", "fs.write", "env.read", "process.exec"],
  limits: {
    maxRpcFrameBytes: 16_777_216,
    maxSessionBytes: 536_870_912,
    maxAssetBytes: 104_857_600,
    maxAssetsPerSession: 10_000,
    maxEntriesPerRead: 100_000,
    operationTimeoutMs: 300_000,
    maxConcurrentOperations: 2,
  },
  compatibility: { core: ">=0.1.0", harnessVersions: [">=1.19.3"], testedHarnessVersions: ["1.19.3", "1.19.6", "2.4.3"] },
  handoff: { markdown: true, prompt: true, referenceFile: false, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: [
      "~/.local/share/opencode",
    ],
    format: ["opencode-sqlite-v1", "opencode-sqlite-v2", "opencode-export-json-v1", "opencode-export-json-v2"],
    nativeWrite: "official-cli-import",
    readOnly: false,
    official: {
      repository: "https://github.com/anomalyco/opencode",
      website: "https://opencode.ai",
      package: "@opencode/cli",
      documentation: "https://opencode.ai/docs",
    },
    parserProfiles: [
      { id: "opencode-sqlite-v1", version: 1, verification: "local-verified" },
      { id: "opencode-sqlite-v2", version: 2, verification: "cli-verified" },
      { id: "opencode-export-json-v1", version: 1, verification: "cli-verified" },
      { id: "opencode-export-json-v2", version: 2, verification: "cli-verified" },
    ],
    runtime: {
      env: [
        "OPENCODE_BINARY",
        "OPENCODE_DB",
        "OPENCODE_CHANNEL",
        "OPENCODE_DISABLE_CHANNEL_DB",
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "OPENCODE_CONFIG",
      ],
      fs: {
        read: [
          "~/.local/share/opencode",
          "~/.config/opencode",
          "~/.cache/opencode",
          "~/.local/state/opencode",
        ],
        write: [
          "~/.local/share/opencode",
          "~/.cache/opencode",
          "~/.local/state/opencode",
        ],
      },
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

function sourceRefFromIR(ir: IR): SessionRef {
  const locator = ir.session.source.locator;
  const filePath = typeof locator.filePath === "string"
    ? locator.filePath
    : typeof locator.path === "string"
      ? locator.path
      : typeof locator.databasePath === "string"
        ? locator.databasePath
        : undefined;
  return {
    pluginId: ir.session.source.pluginId,
    instanceId: ir.session.source.sourceInstanceId,
    nativeId: ir.session.source.nativeId,
    projectId: ir.session.projectRef?.stableProjectKey,
    path: filePath ? toPathRef(filePath) : ir.session.source.sourceRoot,
    metadata: {
      root: ir.extensions?.root,
      databasePath: filePath,
      cwd: ir.session.cwd,
      projectId: ir.session.projectRef?.projectId,
    },
  };
}

function computePlanHash(plan: WritePlan): string {
  const extensions = { ...(plan.extensions ?? {}) };
  delete extensions.planHash;
  delete extensions.adapterPlanHash;
  return hashCanonical({ ...plan, extensions });
}

function assertPlanHash(plan: WritePlan, expected: string): void {
  const recorded = String(plan.extensions?.planHash ?? "");
  const adapterHash = typeof plan.extensions?.adapterPlanHash === "string" ? plan.extensions.adapterPlanHash : undefined;
  if (adapterHash && expected === recorded) return;
  const computed = computePlanHash(plan);
  if (!expected || expected !== recorded || computed !== expected) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "OpenCode write plan hash does not match its contents", {
      details: { expected, recorded, computed, adapterHash },
    });
  }
}

function manifestPathFor(root: string, nativeId: string): string {
  return path.join(root, ".harnessbridge", "manifests", `${safeId(nativeId)}.json`);
}

function journalPathFor(root: string, operationId: string): string {
  return path.join(root, ".harnessbridge", "operations", `${safeId(operationId)}.json`);
}

function stagingPathFor(root: string, operationId: string): string {
  return path.join(root, ".harnessbridge", "staging", `${safeId(operationId)}.json`);
}

async function resolveTargetCwd(ctx: PluginContext, ir: IR, target: SessionRef, options: PlanWriteInput["options"], root: OpenCodeRoot): Promise<string> {
  const explicitPath = options?.targetPath?.trim();
  const targetProjectId = options?.targetProjectId ?? target.projectId ?? (typeof target.metadata?.targetProjectId === "string" ? target.metadata.targetProjectId : undefined);
  if (options?.targetMode === "choose-existing" && targetProjectId) {
    const page = await adapter.listSessions(ctx, { projectId: targetProjectId, limit: 1, filters: { root: root.root } });
    const existing = page.sessions[0];
    if (!existing) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `OpenCode project not found: ${targetProjectId}`);
    const read = await adapter.readSession(ctx, {
      pluginId: PLUGIN_ID,
      nativeId: existing.nativeId,
      path: existing.path,
      metadata: existing.metadata,
    });
    const cwd = read.ir.session.cwd?.absolutePath ?? read.ir.session.projectRef?.rootPath?.absolutePath;
    if (!cwd) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `OpenCode project has no workspace path: ${targetProjectId}`);
    if (explicitPath && path.resolve(pathRefToNative(explicitPath, ctx)) !== path.resolve(cwd)) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "OpenCode targetProjectId resolves to a different workspace path", {
        details: { projectId: targetProjectId, selectedPath: pathRefToNative(explicitPath, ctx), existingPath: cwd },
      });
    }
    return cwd;
  }
  if (explicitPath) return pathRefToNative(explicitPath, ctx);
  const metadataCwd = target.metadata?.cwd;
  if (metadataCwd) return pathRefToNative(metadataCwd as string | PathRef, ctx);
  return ir.session.cwd?.absolutePath ?? ir.session.projectRef?.rootPath?.absolutePath ?? process.cwd();
}

function targetProjectId(ir: IR, target: SessionRef, options: PlanWriteInput["options"], cwd: string): string {
  const explicit = options?.targetProjectId ?? target.projectId ?? (typeof target.metadata?.targetProjectId === "string" ? target.metadata.targetProjectId : undefined);
  if (explicit) return explicit;
  if (ir.session.source.pluginId === PLUGIN_ID && ir.session.projectRef?.projectId) return ir.session.projectRef.projectId;
  return createHash("sha1").update(`opencode:${process.platform === "win32" ? cwd.toLowerCase() : cwd}`).digest("hex");
}

function targetNativeId(ir: IR, target: SessionRef, root: string, projectId: string, cwd: string): string {
  const requested = target.nativeId?.trim();
  if (requested) {
    if (/^ses_[A-Za-z0-9]+$/.test(requested)) return requested;
    const normalized = requested.replace(/[^A-Za-z0-9]/g, "");
    if (!normalized) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "OpenCode target id is empty after normalization");
    return `ses_${normalized}`;
  }
  return openCodeId("ses", `${ir.session.source.pluginId}:${ir.session.source.nativeId}:${root}:${projectId}:${cwd}`);
}

async function assertSourceUnchanged(ctx: PluginContext, plan: WritePlan, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const expected = String(plan.extensions?.sourceRevisionHash ?? "");
  if (!expected) throw new PluginError(DomainCode.INVALID_IR, "OpenCode write plan is missing the source fingerprint");
  if (plan.source.pluginId !== PLUGIN_ID) return;
  const sourceRoot = plan.source.metadata?.root ?? plan.extensions?.sourceRoot;
  const sourceRootPath = typeof sourceRoot === "string" ? sourceRoot : sourceRoot && typeof sourceRoot === "object" ? (sourceRoot as PathRef).absolutePath : undefined;
  const root = await resolveOpenCodeRoot(ctx, sourceRootPath ?? plan.source.path?.absolutePath);
  if (!(await databaseExists(root))) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `OpenCode source database disappeared: ${root.databasePath}`);
  const db = openDatabase(root);
  try {
    assertOpenCodeSchema(db);
    const snapshot = loadSnapshot(db, String(plan.source.nativeId ?? ""));
    if (!snapshot) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `OpenCode source session disappeared: ${String(plan.source.nativeId ?? "")}`);
    const ir = buildOpenCodeIR(snapshot, root, { mtime: await databaseMtime(root), signal });
    const actual = ir.session.source.fingerprint?.value;
    if (actual !== expected) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "OpenCode source fingerprint changed", { details: { expected, actual } });
    }
  } finally {
    db.close();
  }
}

async function readJournal(journalPath: string, signal?: AbortSignal): Promise<Json> {
  throwIfAborted(signal);
  try {
    return JSON.parse(await fs.readFile(journalPath, "utf8")) as Json;
  } catch (error) {
    throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `OpenCode operation journal was not found: ${journalPath}`, {
      details: { journalPath, error: error instanceof Error ? error.message : String(error) },
    });
  }
}

async function rollbackJournal(ctx: PluginContext, journalPath: string, signal?: AbortSignal): Promise<void> {
  const journal = await readJournal(journalPath, signal);
  if (journal.state === "ROLLED_BACK") return;
  const root = String(journal.targetRoot ?? "");
  const executable = String(journal.executable ?? "");
  const nativeId = String(journal.nativeId ?? "");
  const cwd = String(journal.cwd ?? root);
  if ((journal.state === "COMMITTED" || journal.state === "COMMIT_UNKNOWN") && root && executable && nativeId && await databaseExists({ root, databasePath: String(journal.databasePath), source: "override", customOutsideDefault: true })) {
    const db = openDatabase({ root, databasePath: String(journal.databasePath), source: "override", customOutsideDefault: true });
    try {
      if (sessionExists(db, nativeId)) await deleteOpenCodeSession(ctx, root, executable, nativeId, cwd, signal);
    } finally {
      db.close();
    }
  }
  if (typeof journal.stagedPath === "string") await removeFileIfExists(journal.stagedPath, signal).catch(() => undefined);
  if (typeof journal.manifestPath === "string") await removeFileIfExists(journal.manifestPath, signal).catch(() => undefined);
  journal.state = "ROLLED_BACK";
  journal.rolledBackAt = new Date().toISOString();
  journal.updatedAt = journal.rolledBackAt;
  await writeJsonAtomic(journalPath, journal, true, signal);
}

function emptyPage(): SessionPage {
  return { sessions: [], nextCursor: null, snapshotId: hashCanonical({ total: 0, ids: [] }), total: 0 };
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const root = await resolveOpenCodeRoot(ctx);
    const exists = await databaseExists(root);
    const executable = await resolveOpenCodeExecutable(ctx);
    let schemaHealthy = false;
    let databaseVersion: string | undefined;
    if (exists) {
      const db = openDatabase(root);
      try {
        assertOpenCodeSchema(db);
        schemaHealthy = true;
        const schema = detectOpenCodeSchema(db);
        const table = schema === "v2" ? "session_v2" : "session";
        const row = db.prepare(`SELECT MAX(version) AS version FROM ${table} WHERE version <> 'local'`).get() as { version?: string } | undefined;
        databaseVersion = row?.version ?? undefined;
      } finally {
        db.close();
      }
    }
    const cliVersion = executable ? await getOpenCodeVersion(ctx, root.root, executable, ctx.signal) : undefined;
    const limitations: string[] = [];
    if (!executable) limitations.push("OpenCode CLI was not found; native write/resume plans require OPENCODE_BINARY or opencode on PATH.");
    if (exists && !schemaHealthy) limitations.push("OpenCode database schema is not readable by this adapter version.");
    if (root.customOutsideDefault) limitations.push("OpenCode resolves to a custom data root; the packaged runtime must grant that exact read/write root.");
    return {
      installed: exists || Boolean(executable),
      healthy: exists && schemaHealthy,
      harnessId: "opencode",
      version: cliVersion ?? databaseVersion,
      executable,
      storageRoots: [rootPathRef(root)],
      limitations,
      metadata: {
        readOnly: false,
        nativeWrite: Boolean(executable),
        writeStrategy: "official-cli-import",
        databasePath: root.databasePath,
        rootSource: root.source,
        cliVersion,
        databaseVersion,
        schemaHealthy,
      },
    };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    const root = await resolveOpenCodeRoot(ctx, queryRoot(query));
    if (!(await databaseExists(root))) return emptyPage();
    const db = openDatabase(root);
    try {
      return listSnapshots(db, root, query, ctx.signal);
    } finally {
      db.close();
    }
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    const explicitPath = ref.path?.absolutePath;
    const rootOverride = refRoot(ref);
    const rootOverridePath = typeof rootOverride === "string" ? rootOverride : rootOverride?.absolutePath;
    const root = await resolveOpenCodeRoot(ctx, explicitPath ?? rootOverridePath);
    if (!(await databaseExists(root))) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `OpenCode database not found: ${root.databasePath}`);
    if (!isPathInside(root.root, root.databasePath)) throw new PluginError(DomainCode.PERMISSION_DENIED, "OpenCode database path escapes the resolved data root");
    const db = openDatabase(root);
    try {
      assertOpenCodeSchema(db);
      const snapshot = loadSnapshot(db, String(ref.nativeId ?? ref.metadata?.sessionId ?? ""));
      if (!snapshot) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `OpenCode session was not found: ${String(ref.nativeId ?? ref.metadata?.sessionId ?? "")}`);
      const ir = IRSchema.parse(buildOpenCodeIR(snapshot, root, { mtime: await databaseMtime(root), signal: ctx.signal }));
      return { ir, degradations: ir.degradations, extensions: ir.extensions };
    } finally {
      db.close();
    }
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(ctx.signal);
    const ir = IRSchema.parse(input.ir);
    if (input.options?.conflictPolicy === "overwrite") {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "OpenCode native write is create-only; overwrite requires a separately verified backup/restore oracle.");
    }
    const targetRootValue = input.target.metadata?.root;
    const targetRootOverride = typeof targetRootValue === "string"
      ? targetRootValue
      : targetRootValue && typeof targetRootValue === "object"
        ? (targetRootValue as PathRef).absolutePath
        : undefined;
    const root = await resolveOpenCodeRoot(ctx, targetRootOverride);
    if (!isNativeWritableRoot(root.root)) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "OpenCode native write requires the official data root layout <xdg-data-home>/opencode", { details: { root: root.root } });
    }
    const executable = await resolveOpenCodeExecutable(ctx);
    if (!executable) throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "OpenCode CLI is required for native write; set OPENCODE_BINARY or install @opencode/cli.");
    const profile = await getOpenCodeCliProfile(ctx, root.root, executable, ctx.signal);
    let targetSchema: "v1" | "v2" = profile.style;
    if (await databaseExists(root)) {
      const db = openDatabase(root);
      try {
        targetSchema = detectOpenCodeSchema(db);
      } finally {
        db.close();
      }
      if ((targetSchema === "v2") !== (profile.major >= 2)) {
        throw new PluginError(DomainCode.VERSION_INCOMPATIBLE, "OpenCode CLI major version does not match the target database schema", {
          details: { cliVersion: profile.version, targetSchema },
        });
      }
    }
    const version = profile.version;
    const cwd = await resolveTargetCwd(ctx, ir, input.target, input.options, root);
    const projectId = targetProjectId(ir, input.target, input.options, cwd);
    const nativeId = targetNativeId(ir, input.target, root.root, projectId, cwd);
    const layout = {
      nativeId,
      projectId,
      cwd,
      title: ir.session.title ?? "Imported OpenCode session",
      createdAt: isoTimestamp(ir.session.createdAt),
      updatedAt: isoTimestamp(ir.session.updatedAt, Date.parse(isoTimestamp(ir.session.createdAt))),
      version,
    };
    const serialized = targetSchema === "v2" ? serializeOpenCodeSessionV2(ir, layout) : serializeOpenCodeSession(ir, layout);
    const sourceRevisionHash = input.sourceRevisionHash ?? ir.session.source.fingerprint?.value ?? ir.session.source.sourceRevision?.value;
    if (!sourceRevisionHash) throw new PluginError(DomainCode.INVALID_IR, "OpenCode write plan is missing a source fingerprint");
    const target: SessionRef = {
      ...input.target,
      pluginId: PLUGIN_ID,
      nativeId,
      projectId,
      path: toPathRef(root.databasePath),
      metadata: {
        ...(input.target.metadata ?? {}),
        root: toPathRef(root.root),
        databasePath: root.databasePath,
        cwd: toPathRef(cwd),
        nativeId,
        projectId,
        targetMode: input.options?.targetMode,
        projectMapping: {
          strategy: input.options?.targetMode ?? "reuse-source-project",
          targetProjectId: projectId,
          workspacePath: cwd,
          evidence: input.options?.targetPath ? ["options.targetPath"] : input.options?.targetMode === "choose-existing" ? ["targetProjectId"] : ["source.cwd"],
        },
      },
    };
    const degradations = [...ir.degradations, ...serialized.degradations];
    const plan: WritePlan = {
      id: `plan-${randomUUID()}`,
      mode: "native",
      source: sourceRefFromIR(ir),
      target,
      losses: degradations.map((degradation) => ({
        path: degradation.path,
        field: degradation.capability ?? "native",
        status: degradation.severity === "error" ? "degraded" : "transformed",
        reason: degradation.message,
        sourceCapability: degradation.capability as any,
      })),
      degradations,
      requiredCapabilities: ["write", "verify", "atomic_write", "source_fingerprint"],
      assetRequirements: ir.assets.map((asset) => ({ assetId: asset.id, sha256: asset.sha256, size: asset.size })),
      sourceFingerprint: input.sourceFingerprint,
      estimatedBytes: serialized.payloadSize,
      dryRun: input.options?.dryRun,
      extensions: {
        adapterId: PLUGIN_ID,
        ir,
        nativeWrite: true,
        writeSupport: targetSchema === "v2" ? "official-cli-import-v2" : "official-cli-import-v1",
        targetSchema,
        targetRoot: root.root,
        databasePath: root.databasePath,
        manifestPath: manifestPathFor(root.root, nativeId),
        stagingDir: path.join(root.root, ".harnessbridge", "staging"),
        executable,
        targetVersion: version,
        nativeId,
        projectId,
        cwd,
        nativePayload: serialized.payload,
        payloadHash: serialized.payloadHash,
        payloadSize: serialized.payloadSize,
        semanticHash: serialized.semanticHash,
        counts: {
          sourceEntryCount: ir.entries.length,
          targetRecordCount: serialized.targetRecordCount,
          parsedEntryCount: ir.entries.length,
        },
        sourceRevisionHash,
        transformerVersion: input.options?.transformerVersion ?? manifest.version,
        conflictPolicy: input.options?.conflictPolicy ?? "skip",
      },
    };
    plan.extensions = { ...(plan.extensions ?? {}), planHash: computePlanHash(plan) };
    return plan;
  },

  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    const signal = operationSignal(ctx, options.signal);
    throwIfAborted(signal);
    assertPlanHash(plan, options.planHash);
    if (plan.mode !== "native" || plan.extensions?.nativeWrite !== true) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "OpenCode beginWrite requires a native import plan.");
    }
    await assertSourceUnchanged(ctx, plan, signal);
    const ext = plan.extensions ?? {};
    const root = String(ext.targetRoot ?? "");
    const databasePath = String(ext.databasePath ?? "");
    const nativeId = String(ext.nativeId ?? "");
    const executable = String(ext.executable ?? "");
    const cwd = String(ext.cwd ?? "");
    const manifestPath = String(ext.manifestPath ?? "");
    if (!root || !databasePath || !nativeId || !executable || !cwd || !manifestPath) {
      throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "OpenCode write plan is missing native layout fields");
    }
    if (!isNativeWritableRoot(root) || !isPathInside(root, databasePath) || !isPathInside(root, manifestPath)) {
      throw new PluginError(DomainCode.PERMISSION_DENIED, "OpenCode write paths escape the declared data root");
    }
    const journalPath = journalPathFor(root, options.operationId);
    const existing = operations.get(options.operationId);
    if (existing) {
      if (existing.plan.extensions?.planHash !== options.planHash) throw new PluginError(DomainCode.SOURCE_CHANGED, "OpenCode operation id was reused with a different plan hash");
      if (existing.idempotencyKey !== options.idempotencyKey) throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "OpenCode operation id was reused with a different idempotency key");
      return existing.operation;
    }
    if (await pathExists(journalPath)) {
      const journal = await readJournal(journalPath, signal);
      if (journal.idempotencyKey === options.idempotencyKey) {
        if (journal.planHash !== options.planHash) throw new PluginError(DomainCode.SOURCE_CHANGED, "OpenCode idempotency key was reused with a different plan hash");
        const operation: WriteOperation = { operationId: options.operationId, journalToken: journalPath, state: journal.state, target: plan.target, createdAt: journal.createdAt };
        operations.set(options.operationId, { operation, plan, updatedAt: journal.updatedAt ?? journal.createdAt, idempotencyKey: options.idempotencyKey });
        return operation;
      }
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "OpenCode operation id already exists with a different idempotency key");
    }
    if (await databaseExists(await resolveOpenCodeRoot(ctx, root))) {
      const db = openDatabase(await resolveOpenCodeRoot(ctx, root));
      try {
        if (sessionExists(db, nativeId)) throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `OpenCode target session already exists: ${nativeId}`);
      } finally {
        db.close();
      }
    }
    const payloadText = `${JSON.stringify(ext.nativePayload, null, 2)}\n`;
    const staged = await atomicStage(stagingPathFor(root, options.operationId), payloadText, signal);
    try {
      await assertFileHash(staged.tempPath, staged.sha256, staged.size, signal);
      const now = new Date().toISOString();
      const journal: Json = {
        operationId: options.operationId,
        idempotencyKey: options.idempotencyKey,
        planHash: options.planHash,
        state: "STAGED",
        createdAt: now,
        updatedAt: now,
        plan,
        targetRoot: root,
        databasePath,
        manifestPath,
        nativeId,
        executable,
        cwd,
        projectId: ext.projectId,
        targetVersion: ext.targetVersion,
        targetSchema: ext.targetSchema,
        stagedPath: staged.tempPath,
        stagedSha256: staged.sha256,
        stagedSize: staged.size,
        semanticHash: ext.semanticHash,
        counts: ext.counts,
      };
      await writeJsonAtomic(journalPath, journal, true, signal);
      const operation: WriteOperation = { operationId: options.operationId, journalToken: journalPath, state: "STAGED", target: plan.target, createdAt: now };
      operations.set(options.operationId, { operation, plan, updatedAt: now, idempotencyKey: options.idempotencyKey });
      return operation;
    } catch (error) {
      await removeFileIfExists(staged.tempPath, signal).catch(() => undefined);
      throw error;
    }
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    const signal = operationSignal(ctx, options?.signal);
    throwIfAborted(signal);
    const journalPath = operation.journalToken;
    let journal = await readJournal(journalPath, signal);
    if (journal.state === "COMMITTED") return journal.result as WriteResult;
    if (journal.state === "ROLLED_BACK" || journal.state === "FAILED") throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `OpenCode operation is not committable: ${journal.state}`);
    const expected = String(journal.planHash ?? "");
    if (options?.planHash && options.planHash !== expected) throw new PluginError(DomainCode.SOURCE_CHANGED, "OpenCode write plan hash mismatch", { details: { expected, actual: options.planHash } });
    const plan = journal.plan as WritePlan;
    assertPlanHash(plan, expected);
    await assertSourceUnchanged(ctx, plan, signal);
    await assertFileHash(String(journal.stagedPath), String(journal.stagedSha256), Number(journal.stagedSize), signal);

    const root = String(journal.targetRoot);
    const databasePath = String(journal.databasePath);
    const nativeId = String(journal.nativeId);
    const executable = String(journal.executable);
    const cwd = String(journal.cwd);
    if (journal.state === "COMMIT_UNKNOWN") {
      if (await databaseExists(await resolveOpenCodeRoot(ctx, root))) {
        const db = openDatabase(await resolveOpenCodeRoot(ctx, root));
        try {
          if (!sessionExists(db, nativeId)) {
            journal.state = "STAGED";
            journal.updatedAt = new Date().toISOString();
            await writeJsonAtomic(journalPath, journal, true, signal);
          }
        } finally {
          db.close();
        }
      } else {
        journal.state = "STAGED";
        journal.updatedAt = new Date().toISOString();
        await writeJsonAtomic(journalPath, journal, true, signal);
      }
    }
    if (journal.state === "STAGED" && await databaseExists(await resolveOpenCodeRoot(ctx, root))) {
      const db = openDatabase(await resolveOpenCodeRoot(ctx, root));
      try {
        if (sessionExists(db, nativeId)) throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, `OpenCode target session appeared while staging: ${nativeId}`);
      } finally {
        db.close();
      }
    }

    journal.state = "COMMIT_UNKNOWN";
    journal.updatedAt = new Date().toISOString();
    await writeJsonAtomic(journalPath, journal, true, signal);
    try {
      await importOpenCodeSession(ctx, root, executable, String(journal.stagedPath), cwd, signal);
      const exported = await exportOpenCodeSession(ctx, root, executable, nativeId, cwd, signal);
      const actualSemanticHash = semanticExportHash(exported);
      if (actualSemanticHash !== String(journal.semanticHash)) {
        throw new PluginError(DomainCode.VERIFICATION_FAILED, "OpenCode CLI export does not match the staged import payload", {
          details: { expected: journal.semanticHash, actual: actualSemanticHash, nativeId },
        });
      }
      const importedRoot = await resolveOpenCodeRoot(ctx, root);
      const importedDb = openDatabase(importedRoot);
      let actualProjectId = String(journal.projectId ?? "");
      try {
        const importedSnapshot = loadSnapshot(importedDb, nativeId);
        if (!importedSnapshot) throw new PluginError(DomainCode.VERIFICATION_FAILED, `OpenCode imported session is missing from SQLite: ${nativeId}`);
        actualProjectId = importedSnapshot.session.projectId;
      } finally {
        importedDb.close();
      }
      const verifiedTarget: SessionRef = {
        ...plan.target,
        projectId: actualProjectId,
        metadata: { ...(plan.target.metadata ?? {}), projectId: actualProjectId },
      };
      journal.projectId = actualProjectId;
      journal.updatedAt = new Date().toISOString();
      await writeJsonAtomic(journalPath, journal, true, signal);
      const committedAt = new Date().toISOString();
      const manifestValue = {
        schemaVersion: 1,
        id: `manifest-${operation.operationId}`,
        operationId: operation.operationId,
        adapter: { id: PLUGIN_ID, version: manifest.version },
        state: "COMMITTED",
        source: plan.source,
        target: verifiedTarget,
        planHash: expected,
        sourceRevisionHash: plan.extensions?.sourceRevisionHash,
        artifact: { algorithm: "sha256", value: journal.stagedSha256, size: journal.stagedSize },
        semanticHash: journal.semanticHash,
        counts: journal.counts,
        native: { writeStrategy: journal.targetSchema === "v2" ? "official-cli-import-v2" : "official-cli-import-v1", sessionId: nativeId, projectId: journal.projectId, version: journal.targetVersion, schemaVersion: journal.targetSchema },
        degradations: plan.degradations ?? [],
        createdAt: committedAt,
      };
      await writeJsonAtomic(String(journal.manifestPath), manifestValue, true, signal);
      const verification = await this.verifySession(ctx, verifiedTarget, { planHash: expected });
      if (!verification.ok) throw new PluginError(DomainCode.VERIFICATION_FAILED, "OpenCode target verification failed", { details: { checks: verification.checks } });
      const result: WriteResult = {
        operationId: operation.operationId,
        state: "COMMITTED",
        target: verifiedTarget,
        manifestId: manifestValue.id,
        committedAt,
        verification,
      };
      journal.state = "COMMITTED";
      journal.result = result;
      journal.updatedAt = committedAt;
      await writeJsonAtomic(journalPath, journal, true, signal);
      const stored = operations.get(operation.operationId);
      if (stored) {
        stored.operation = { ...stored.operation, state: "COMMIT_UNKNOWN" };
        stored.updatedAt = committedAt;
      }
      return result;
    } catch (error) {
      await rollbackJournal(ctx, journalPath, signal).catch((rollbackError) => {
        journal.rollbackError = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      });
      const failedJournal = await readJournal(journalPath, signal).catch(() => journal);
      failedJournal.error = error instanceof Error ? error.message : String(error);
      failedJournal.updatedAt = new Date().toISOString();
      await writeJsonAtomic(journalPath, failedJournal, true, signal).catch(() => undefined);
      throw error;
    }
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    const checks: VerificationReport["checks"] = [];
    const degradations: Degradation[] = [];
    try {
      const read = await this.readSession(ctx, ref);
      const nativeId = read.ir.session.source.nativeId;
      checks.push({ name: "source-readable", ok: true, actual: { entries: read.ir.entries.length, assets: read.ir.assets.length } });
      checks.push({ name: "session-id", ok: !ref.nativeId || ref.nativeId === nativeId, expected: ref.nativeId, actual: nativeId });
      const expectedProjectId = ref.projectId ?? (typeof ref.metadata?.projectId === "string" ? ref.metadata.projectId : undefined);
      const actualProjectId = read.ir.session.projectRef?.projectId;
      checks.push({ name: "project-id", ok: !expectedProjectId || expectedProjectId === actualProjectId, expected: expectedProjectId, actual: actualProjectId });
      const expectedCwd = typeof ref.metadata?.cwd === "string" ? ref.metadata.cwd : ref.metadata?.cwd && typeof ref.metadata.cwd === "object" ? String((ref.metadata.cwd as PathRef).absolutePath ?? "") : undefined;
      const actualCwd = read.ir.session.cwd?.absolutePath;
      checks.push({ name: "workspace", ok: !expectedCwd || path.resolve(expectedCwd) === path.resolve(actualCwd ?? ""), expected: expectedCwd, actual: actualCwd });
      const actualRevision = read.ir.session.source.fingerprint?.value;
      checks.push({
        name: "source-revision",
        ok: !expected?.sourceRevisionHash || Boolean(expected?.planHash) || actualRevision === expected.sourceRevisionHash,
        expected: expected?.sourceRevisionHash,
        actual: actualRevision,
      });
      degradations.push(...(read.degradations ?? []));
      if (expected?.planHash) {
        const root = await resolveOpenCodeRoot(ctx, typeof ref.metadata?.root === "string" ? ref.metadata.root : ref.path?.absolutePath);
        const manifestPath = typeof ref.metadata?.manifestPath === "string" ? ref.metadata.manifestPath : manifestPathFor(root.root, nativeId);
        const stored = await readJsonFile<Json>(manifestPath);
        checks.push({ name: "native-write-committed", ok: Boolean(stored && stored.state === "COMMITTED" && stored.planHash === expected.planHash), expected: expected.planHash, actual: stored?.planHash });
        checks.push({ name: "manifest-session-id", ok: stored?.native?.sessionId === nativeId, expected: stored?.native?.sessionId, actual: nativeId });
        if (stored?.artifact && typeof journalPathFor(root.root, String(stored.operationId)) === "string") {
          const journal = await readJsonFile<Json>(journalPathFor(root.root, String(stored.operationId)));
          if (journal?.stagedPath && await pathExists(String(journal.stagedPath))) {
            const actualHash = await sha256File(String(journal.stagedPath));
            checks.push({ name: "manifest-artifact-hash", ok: actualHash === stored.artifact.value, expected: stored.artifact.value, actual: actualHash });
          }
        }
        const executable = await resolveOpenCodeExecutable(ctx);
        if (executable && actualCwd) {
          const exported = await exportOpenCodeSession(ctx, root.root, executable, nativeId, actualCwd, ctx.signal);
          const actualSemanticHash = semanticExportHash(exported);
          checks.push({ name: "cli-export-semantic-hash", ok: actualSemanticHash === stored?.semanticHash, expected: stored?.semanticHash, actual: actualSemanticHash });
        } else {
          checks.push({ name: "cli-export-semantic-hash", ok: false, message: "OpenCode CLI is unavailable for independent export verification" });
        }
      }
    } catch (error) {
      checks.push({ name: "source-readable", ok: false, message: error instanceof Error ? error.message : String(error) });
      if (expected?.planHash) checks.push({ name: "native-write-committed", ok: false, expected: expected.planHash, actual: null });
    }
    return { ok: checks.every((check) => check.ok), checks, degradations, verifiedAt: new Date().toISOString(), target: ref };
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    if (!(await pathExists(operation.journalToken))) {
      operations.delete(operation.operationId);
      return { ok: true, operationId: operation.operationId, alreadyAbsent: true };
    }
    await rollbackJournal(ctx, operation.journalToken, ctx.signal);
    operations.delete(operation.operationId);
    return { ok: true, operationId: operation.operationId };
  },

  async operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    const stored = operations.get(operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "OpenCode operation was not found", { details: { operationId } });
    let state: OperationStatus["state"] = "STAGED";
    let progress = 0;
    let message = "OpenCode native import staged";
    let result: unknown;
    try {
      const journal = await readJournal(stored.operation.journalToken, ctx.signal);
      if (journal.state === "COMMITTED") {
        state = "COMMITTED";
        progress = 1;
        message = "OpenCode native import committed";
        result = journal.result;
      } else if (journal.state === "COMMIT_UNKNOWN") {
        state = "COMMIT_UNKNOWN";
        progress = 0.75;
        message = "OpenCode import outcome requires reconciliation";
      } else if (journal.state === "ROLLED_BACK") {
        state = "ROLLED_BACK";
        progress = 1;
        message = "OpenCode native import rolled back";
      }
      stored.updatedAt = journal.updatedAt ?? stored.updatedAt;
    } catch {
      state = "FAILED";
      message = "OpenCode operation journal is unavailable";
    }
    return { operationId, state, progress, message, updatedAt: stored.updatedAt, ...(result ? { result } : {}) };
  },

  async cancelOperation(ctx: PluginContext, operationId: string) {
    const stored = operations.get(operationId);
    if (stored && await pathExists(stored.operation.journalToken)) {
      const journal = await readJsonFile<Json>(stored.operation.journalToken);
      if (journal?.state === "STAGED") await rollbackJournal(ctx, stored.operation.journalToken, ctx.signal);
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
        extensions: { nativeResume: false, reason: "Handoff explicitly requested." },
      };
    }
    const executable = await resolveOpenCodeExecutable(ctx);
    if (!executable) {
      return {
        mode: "handoff",
        pluginId: PLUGIN_ID,
        nativeId,
        handoff: { content: handoffMarkdown(read.ir) },
        dryRun: options?.dryRun,
        extensions: { nativeResume: false, reason: "OpenCode CLI is unavailable; returning a handoff transcript." },
      };
    }
    const profile = await getOpenCodeCliProfile(ctx, "", executable, ctx.signal);
    return {
      mode: "native",
      pluginId: PLUGIN_ID,
      nativeId,
      command: {
        executableId: "opencode",
        argv: profile.style === "v2" ? ["--standalone", "--session", nativeId] : ["--pure", "--session", nativeId],
        cwd: read.ir.session.cwd,
        env: {},
      },
      dryRun: options?.dryRun,
      extensions: {
        nativeResume: true,
        evidence: "Official OpenCode CLI exposes the global `--session <id>` option.",
      },
    };
  },

  dispose() {
    operations.clear();
  },
});

export default adapter;
