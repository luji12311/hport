import { randomUUID } from "node:crypto";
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
  fileFingerprint,
  getEnv,
  handoffMarkdown,
  isoTimestamp,
  makeDegradation,
  pathRefToNative,
  toPathRef,
} from "./common.js";
import { discoverNativeDatabases, discoverTraeRoots, type NativeDatabaseSource, type TraeRoot } from "./discovery.js";
import { mementoEntries, readMementoSession, scanMementoSessions, type MementoSession } from "./memento-parser.js";
import { listNativeSessions, readNativeSession, type NativeSessionRead, type NativeSessionSummary } from "./native-parser.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.trae",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "TRAE 只读会话", en: "TRAE Read-only Sessions" },
  description: {
    "zh-CN": "发现并读取 TRAE CN / TRAE 本地会话；原生写入证据不足，提供明确只读降级",
    en: "Discover and read local TRAE CN / TRAE sessions with explicit read-only degradation where native write evidence is insufficient",
  },
  publisher: { id: "harnessbridge", name: "HarnessBridge" },
  entrypoints: { windows: ["node", "dist/index.js"], linux: ["node", "dist/index.js"], macos: ["node", "dist/index.js"] },
  transport: "stdio-jsonrpc",
  capabilities: [
    "discover",
    "read",
    "verify",
    "resume.handoff",
    "tool.calls",
    "reasoning.plaintext",
    "timestamps.message",
    "handoff.markdown",
    "handoff.prompt",
    "source_fingerprint",
  ],
  permissions: ["session.discover", "session.read", "fs.read", "fs.write", "env.read"],
  limits: {
    maxRpcFrameBytes: 16_777_216,
    maxSessionBytes: 536_870_912,
    maxAssetBytes: 104_857_600,
    maxAssetsPerSession: 10_000,
    maxEntriesPerRead: 100_000,
    operationTimeoutMs: 300_000,
    maxConcurrentOperations: 2,
  },
  compatibility: { core: ">=0.1.0", harnessVersions: [">=3.0.0"], testedHarnessVersions: ["3.4.24"] },
  handoff: { markdown: true, prompt: true, referenceFile: false, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: [
      "%APPDATA%/Trae CN",
      "%APPDATA%/Trae",
      "%LOCALAPPDATA%/Trae CN",
      "~/Library/Application Support/Trae CN",
    ],
    format: ["state.vscdb+memento", "sqlite-native-decrypted"],
    nativeWrite: "unsupported",
    readOnly: true,
    harnessKind: "ide",
    parserProfiles: [
      { id: "trae-cn-memento-v1", version: 1, verification: "local-verified" },
      { id: "trae-cn-native-sqlite-v1", version: 1, verification: "schema-verified" },
    ],
    runtime: {
      env: ["TRAE_DECRYPTED_DB", "TRAE_SQLCIPHER_KEY"],
      fs: {
        read: [
          "~/AppData/Roaming/Trae CN",
          "~/AppData/Roaming/Trae",
          "~/AppData/Local/Trae CN",
          "~/Library/Application Support/Trae CN",
        ],
        write: [".harnessbridge"],
      },
    },
  },
};

ManifestSchema.parse(manifest);

const PLUGIN_ID = manifest.id;
const operations = new Map<string, { operation: WriteOperation; plan: WritePlan; updatedAt: string }>();

function queryRoot(query?: SessionQuery): string | undefined {
  const filters = query?.filters as Record<string, unknown> | undefined;
  const value = filters?.root ?? filters?.storageRoot ?? (query as SessionQuery & { root?: string } | undefined)?.root;
  return typeof value === "string" ? value : undefined;
}

function sourceInstance(product: string): string {
  return `trae:${product}`;
}

function sessionRefFromIR(ir: IR): SessionRef {
  return {
    pluginId: ir.session.source.pluginId,
    nativeId: ir.session.source.nativeId,
    projectId: ir.session.projectRef?.projectId,
    path: typeof ir.session.source.locator.filePath === "string"
      ? toPathRef(ir.session.source.locator.filePath)
      : typeof ir.session.source.locator.path === "string"
        ? toPathRef(ir.session.source.locator.path)
        : ir.session.source.sourceRoot,
    metadata: {
      sourceKind: ir.extensions?.sourceKind,
      workspaceStorageId: ir.extensions?.workspaceStorageId,
      storageKey: ir.extensions?.storageKey,
    },
  };
}

function mementoSummary(session: MementoSession): SessionSummary {
  const projectKey = session.workspaceStorageId || path.basename(path.dirname(session.dbPath));
  return {
    id: `${session.product}:memento:${projectKey}:${session.nativeId}`,
    nativeId: session.nativeId,
    title: session.title,
    projectRef: {
      stableProjectKey: projectKey,
      ...(session.workspaceFolder ? { name: path.basename(session.workspaceFolder) } : {}),
    },
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
    lifecycle: "active",
    sourcePresence: "present",
    sessionKind: "main",
    path: toPathRef(session.dbPath),
    metadata: {
      sourceKind: "memento",
      product: session.product,
      root: session.root,
      storageKey: session.storageKey,
      workspaceStorageId: session.workspaceStorageId,
      workspaceFolder: session.workspaceFolder,
      hasMore: session.hasMore,
      inputHistoryCount: session.inputHistoryCount,
      localMessagesOnly: true,
    },
  };
}

function nativeSummary(source: NativeDatabaseSource, session: NativeSessionSummary): SessionSummary {
  const projectName = session.projectName?.trim() || (session.projectPath ? path.basename(session.projectPath) : undefined);
  return {
    id: `${source.product}:native:${session.nativeId}`,
    nativeId: session.nativeId,
    title: session.title,
    projectRef: {
      stableProjectKey: session.projectId ?? session.nativeId,
      ...(projectName ? { name: projectName } : {}),
    },
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messageCount,
    lifecycle: session.lifecycle,
    sourcePresence: "present",
    sessionKind: "main",
    path: toPathRef(source.path),
    metadata: {
      sourceKind: "native-db",
      product: source.product,
      root: source.root,
      projectId: session.projectId,
      projectName,
      projectPath: session.projectPath,
      sessionType: session.sessionType,
      workMode: session.workMode,
      decrypted: true,
    },
  };
}

function encryptedDegradations(sources: NativeDatabaseSource[]): Degradation[] {
  return sources.filter((source) => source.encrypted).map((source) => makeDegradation(
    source.path,
    "TRAE native database is encrypted. Full assistant history remains unavailable until a plaintext snapshot is supplied through TRAE_DECRYPTED_DB.",
    1,
    "placeholder",
    "warning",
    "read",
    { nativeDatabase: "sqlcipher", override: source.override },
  ));
}

function projectRefFor(options: {
  product: string;
  projectKey: string;
  projectId?: string;
  name?: string;
  rootPath?: string;
  observedPaths: string[];
}): IR["session"]["projectRef"] {
  return {
    stableProjectKey: options.projectKey,
    sourceInstanceId: sourceInstance(options.product),
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.name ? { name: options.name } : {}),
    ...(options.rootPath ? { rootPath: toPathRef(options.rootPath) } : {}),
    observedPaths: options.observedPaths.map((value) => toPathRef(value)),
    status: "active",
    confidence: options.rootPath ? 0.95 : 0.6,
  };
}

async function locateMemento(ref: SessionRef, roots: TraeRoot[], ctx: PluginContext): Promise<{ session: MementoSession; root: TraeRoot }> {
  const explicitPath = ref.path ? pathRefToNative(ref.path, ctx) : undefined;
  const storageKey = typeof ref.metadata?.storageKey === "string" ? ref.metadata.storageKey : undefined;
  if (explicitPath && storageKey && ref.nativeId) {
    const root = roots.find((item) => explicitPath.toLowerCase().startsWith(item.productDataPath.toLowerCase())) ?? roots[0];
    if (root) {
      const session = await readMementoSession(explicitPath, storageKey, ref.nativeId, root, ctx);
      if (session) return { session, root };
    }
  }
  const scan = await scanMementoSessions(roots, undefined, ctx);
  const match = scan.sessions.find((session) => {
    if (ref.nativeId && session.nativeId !== ref.nativeId) return false;
    if (explicitPath && path.resolve(session.dbPath).toLowerCase() !== path.resolve(explicitPath).toLowerCase()) return false;
    const workspaceId = ref.metadata?.workspaceStorageId;
    if (typeof workspaceId === "string" && session.workspaceStorageId !== workspaceId) return false;
    return Boolean(ref.nativeId || explicitPath || workspaceId);
  });
  if (!match) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "TRAE memento session was not found", { details: { nativeId: ref.nativeId, path: explicitPath } });
  const root = roots.find((item) => match.dbPath.toLowerCase().startsWith(item.productDataPath.toLowerCase())) ?? roots[0];
  return { session: match, root };
}

async function buildMementoIR(session: MementoSession, root: TraeRoot, sources: NativeDatabaseSource[], ctx: PluginContext): Promise<ReadSessionResult> {
  const fingerprint = await fileFingerprint(session.dbPath);
  const degradations: Degradation[] = [];
  if (session.messages.length === 0) {
    degradations.push(makeDegradation("memento.messages", "TRAE memento storage contains session metadata but no local message bodies.", 1, "placeholder", "warning", "read"));
  }
  if (session.hasMore) {
    degradations.push(makeDegradation("memento.hasMore", "TRAE reports additional server-paginated history that is not present in local memento storage.", 1, "skip", "warning", "read"));
  }
  if (session.inputHistoryCount > 0) {
    degradations.push(makeDegradation(
      "icube-ai-agent-storage-input-history",
      "Workspace input history is readable but cannot be attributed to this session from the verified local schema.",
      session.inputHistoryCount,
      "skip",
      "info",
      "read",
    ));
  }
  degradations.push(...encryptedDegradations(sources));
  const observedPaths = session.workspaceFolder ? [session.workspaceFolder] : [];
  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: `${session.product}:memento:${session.workspaceStorageId}:${session.nativeId}`,
      source: {
        sourceInstanceId: sourceInstance(session.product),
        pluginId: PLUGIN_ID,
        pluginVersion: manifest.version,
        harnessId: "trae",
        nativeId: session.nativeId,
        nativeVersion: root.version,
        locator: { kind: "state.vscdb", path: session.dbPath, key: session.storageKey, sessionId: session.nativeId },
        sourceRoot: toPathRef(root.productDataPath),
        pathNamespace: toPathRef(root.productDataPath).namespace,
        sourceRevision: {
          algorithm: "sha256",
          value: fingerprint.sha256,
          strategy: "file-byte",
          size: fingerprint.size,
          mtime: fingerprint.mtime,
          computedAt: new Date().toISOString(),
        },
        fingerprint: { algorithm: "sha256", value: fingerprint.sha256, strategy: "file-byte" },
      },
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      sessionKind: "main",
      lifecycle: "active",
      sourcePresence: "present",
      ...(session.workspaceFolder ? { cwd: toPathRef(session.workspaceFolder) } : {}),
      projectRef: projectRefFor({
        product: session.product,
        projectKey: session.workspaceStorageId,
        name: session.workspaceFolder ? path.basename(session.workspaceFolder) : undefined,
        rootPath: session.workspaceFolder,
        observedPaths,
      }),
      metadata: { sourceKind: "memento", hasMore: session.hasMore, inputHistoryCount: session.inputHistoryCount },
    },
    entries: mementoEntries(session),
    assets: [],
    degradations,
    extensions: {
      sourceKind: "memento",
      storageKey: session.storageKey,
      workspaceStorageId: session.workspaceStorageId,
      workspaceFolder: session.workspaceFolder,
      inputHistoryCount: session.inputHistoryCount,
    },
  };
  const validated = IRSchema.parse(ir);
  ctx.log?.debug("trae.read", { nativeId: session.nativeId, entries: validated.entries.length, degradations: validated.degradations.length });
  return { ir: validated, degradations: validated.degradations, extensions: validated.extensions };
}

async function buildNativeIR(source: NativeDatabaseSource, session: NativeSessionSummary, entries: IR["entries"], degradations: Degradation[], root?: TraeRoot): Promise<ReadSessionResult> {
  const projectName = session.projectName?.trim() || (session.projectPath ? path.basename(session.projectPath) : undefined);
  const fingerprint = await fileFingerprint(source.path);
  const observedPaths = session.projectPath ? [session.projectPath] : [];
  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: `${source.product}:native:${session.nativeId}`,
      source: {
        sourceInstanceId: sourceInstance(source.product),
        pluginId: PLUGIN_ID,
        pluginVersion: manifest.version,
        harnessId: "trae",
        nativeId: session.nativeId,
        nativeVersion: root?.version,
        locator: { kind: "sqlite-native", path: source.path, sessionId: session.nativeId, decrypted: true },
        sourceRoot: toPathRef(source.root),
        pathNamespace: toPathRef(source.root).namespace,
        sourceRevision: {
          algorithm: "sha256",
          value: fingerprint.sha256,
          strategy: "file-byte",
          size: fingerprint.size,
          mtime: fingerprint.mtime,
          computedAt: new Date().toISOString(),
        },
        fingerprint: { algorithm: "sha256", value: fingerprint.sha256, strategy: "file-byte" },
      },
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      sessionKind: "main",
      lifecycle: session.lifecycle,
      sourcePresence: "present",
      ...(session.projectPath ? { cwd: toPathRef(session.projectPath) } : {}),
      projectRef: projectRefFor({
        product: source.product,
        projectKey: session.projectId ?? session.nativeId,
        projectId: session.projectId,
        name: projectName,
        rootPath: session.projectPath,
        observedPaths,
      }),
      metadata: { sourceKind: "native-db", sessionType: session.sessionType, workMode: session.workMode },
    },
    entries,
    assets: [],
    degradations,
    extensions: { sourceKind: "native-db", decrypted: true, projectId: session.projectId, projectPath: session.projectPath },
  };
  const validated = IRSchema.parse(ir);
  return { ir: validated, degradations: validated.degradations, extensions: validated.extensions };
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const roots = await discoverTraeRoots(ctx);
    const native = await discoverNativeDatabases(ctx);
    const encrypted = native.filter((source) => source.encrypted);
    const limitations = [
      ...encrypted.map((source) => `Encrypted native database: ${source.path}`),
      "TRAE native write is not implemented; planWrite produces a handoff-only plan.",
    ];
    return {
      installed: roots.length > 0 || native.length > 0,
      healthy: roots.length > 0,
      harnessId: "trae",
      version: roots.find((root) => root.version)?.version,
      storageRoots: [
        ...roots.map((root) => toPathRef(root.productDataPath)),
        ...native.map((source) => toPathRef(source.path)),
      ],
      limitations,
      metadata: {
        products: roots.map((root) => ({ product: root.product, root: root.productDataPath, version: root.version })),
        nativeDatabases: native.map((source) => ({ path: source.path, encrypted: source.encrypted, override: source.override })),
        readOnly: true,
        nativeWrite: false,
      },
    };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    const roots = await discoverTraeRoots(ctx, queryRoot(query));
    const native = await discoverNativeDatabases(ctx, queryRoot(query));
    const memento = await scanMementoSessions(roots, query, ctx);
    for (const degradation of memento.degradations) ctx.log?.warn("trae.scan", degradation);
    const combined = new Map<string, { summary: SessionSummary; native: boolean }>();
    for (const session of memento.sessions) {
      const summary = mementoSummary(session);
      combined.set(`${session.product}:${session.nativeId}`, { summary, native: false });
    }
    for (const source of native.filter((item) => !item.encrypted)) {
      const result = await listNativeSessions(source, query, ctx);
      for (const degradation of result.degradations) ctx.log?.warn("trae.native-scan", degradation);
      for (const session of result.sessions) {
        const summary = nativeSummary(source, session);
        combined.set(`${source.product}:${session.nativeId}`, { summary, native: true });
      }
    }
    let sessions = [...combined.values()]
      .map((item) => item.summary)
      .filter((session) => (session.messageCount ?? 0) > 0)
      .sort((left, right) => Date.parse(right.updatedAt ?? right.createdAt) - Date.parse(left.updatedAt ?? left.createdAt));
    const total = sessions.length;
    const offset = Math.max(0, Number.parseInt(query?.cursor?.replace(/^offset:/, "") ?? "0", 10) || 0);
    const limit = Math.min(1000, Math.max(1, query?.limit ?? 100));
    sessions = sessions.slice(offset, offset + limit);
    return {
      sessions,
      nextCursor: offset + limit < total ? `offset:${offset + limit}` : null,
      snapshotId: hashCanonical({ total, ids: sessions.map((session) => session.id) }),
      total,
    };
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    const roots = await discoverTraeRoots(ctx);
    const native = await discoverNativeDatabases(ctx);
    const refPath = ref.path ? pathRefToNative(ref.path, ctx) : undefined;
    const sourceKind = ref.metadata?.sourceKind;
    const preferNative = sourceKind === "native-db" || !refPath || !refPath.toLowerCase().endsWith("state.vscdb");
    if (preferNative) {
      const nativeSources = native.filter((item) => !item.encrypted);
      let source = refPath
        ? nativeSources.find((item) => item.path.toLowerCase() === refPath.toLowerCase())
        : undefined;
      let result: NativeSessionRead | null = null;
      if (source) result = await readNativeSession(source, ref.nativeId ?? "", ctx);
      if (!source || !result) {
        for (const candidate of nativeSources) {
          const candidateResult = await readNativeSession(candidate, ref.nativeId ?? "", ctx);
          if (candidateResult) {
            source = candidate;
            result = candidateResult;
            break;
          }
        }
      }
      if (source && result) {
        const root = roots.find((item) => source.root.toLowerCase().startsWith(item.productDataPath.toLowerCase()));
        return buildNativeIR(source, result.session, result.entries, result.degradations, root);
      }
      if (sourceKind === "native-db") {
        const encrypted = native.find((item) => item.path.toLowerCase() === refPath?.toLowerCase() && item.encrypted);
        throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, encrypted
          ? "TRAE native database is encrypted; supply a plaintext snapshot through TRAE_DECRYPTED_DB."
          : "TRAE native session source is unavailable.", { details: { path: refPath, encrypted: Boolean(encrypted) } });
      }
    }
    const located = await locateMemento(ref, roots, ctx);
    return buildMementoIR(located.session, located.root, native, ctx);
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    const ir = IRSchema.parse(input.ir);
    const content = handoffMarkdown(ir);
    const planHash = hashCanonical({ ir: hashCanonical(ir), target: input.target, content: hashCanonical(content) });
    const degradations = [makeDegradation(
      "target",
      "TRAE native write is unavailable. This plan carries a handoff transcript only and performs no native database mutation.",
      1,
      "error",
      "error",
      "write",
      { nativeWrite: false, recommendedMode: "handoff" },
    )];
    return {
      id: randomUUID(),
      mode: "handoff",
      source: sessionRefFromIR(ir),
      target: input.target,
      losses: [{ path: "$.session", field: "nativeStorage", status: "omitted", reason: "No verified TRAE native write schema is available." }],
      degradations,
      requiredCapabilities: ["resume.handoff", "handoff.markdown"],
      assetRequirements: ir.assets.map((asset) => ({ assetId: asset.id, sha256: asset.sha256, size: asset.size })),
      sourceFingerprint: input.sourceFingerprint,
      estimatedBytes: Buffer.byteLength(content, "utf8"),
      dryRun: input.options?.dryRun,
      extensions: {
        writeSupport: "read-only",
        nativeWrite: false,
        handoffContent: content,
        planHash,
      },
    };
  },

  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    const expected = String(plan.extensions?.planHash ?? "");
    if (!expected || expected !== options.planHash) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "TRAE write plan hash mismatch", { details: { expected, actual: options.planHash } });
    }
    if (plan.mode !== "handoff" || plan.extensions?.nativeWrite !== false) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "TRAE plugin only stages handoff plans; native writes are unavailable.");
    }
    const now = new Date().toISOString();
    const operation: WriteOperation = {
      operationId: options.operationId,
      journalToken: `trae-readonly:${options.operationId}:${randomUUID()}`,
      state: "STAGED",
      target: plan.target,
      createdAt: now,
    };
    operations.set(operation.operationId, { operation, plan, updatedAt: now });
    return operation;
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    const stored = operations.get(operation.operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "TRAE staged operation was not found", { details: { operationId: operation.operationId } });
    const expected = String(stored.plan.extensions?.planHash ?? "");
    if (options?.planHash && options.planHash !== expected) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "TRAE write plan hash mismatch", { details: { expected, actual: options.planHash } });
    }
    throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "TRAE native commit is intentionally unavailable: the adapter is read-only and emitted a handoff plan.", {
      details: {
        operationId: operation.operationId,
        nativeWrite: false,
        planMode: stored.plan.mode,
      },
    });
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    const checks: VerificationReport["checks"] = [];
    const degradations: Degradation[] = [];
    try {
      const read = await this.readSession(ctx, ref);
      checks.push({ name: "source-readable", ok: true, actual: { entries: read.ir.entries.length } });
      const actualRevision = read.ir.session.source.sourceRevision?.value;
      checks.push({
        name: "source-revision",
        ok: !expected?.sourceRevisionHash || actualRevision === expected.sourceRevisionHash,
        expected: expected?.sourceRevisionHash,
        actual: actualRevision,
      });
      degradations.push(...(read.degradations ?? []));
    } catch (error) {
      checks.push({ name: "source-readable", ok: false, message: error instanceof Error ? error.message : String(error) });
    }
    if (expected?.planHash) {
      checks.push({ name: "native-write-committed", ok: false, expected: expected.planHash, actual: null, message: "TRAE native writes are unavailable." });
      degradations.push(makeDegradation("target", "No TRAE native write was committed.", 1, "error", "error", "write"));
    }
    const ok = checks.every((check) => check.ok);
    return { ok, checks, degradations, verifiedAt: new Date().toISOString(), target: ref };
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    const existed = operations.delete(operation.operationId);
    return { ok: true, operationId: operation.operationId, ...(existed ? {} : { alreadyAbsent: true }) };
  },

  async operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    const stored = operations.get(operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "TRAE operation was not found", { details: { operationId } });
    return { operationId, state: "STAGED", progress: 0, message: "Handoff plan staged in memory; native commit is unavailable.", updatedAt: stored.updatedAt };
  },

  async cancelOperation(ctx: PluginContext, operationId: string) {
    operations.delete(operationId);
    return { ok: true, operationId };
  },

  async resumePlan(ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
    const read = await this.readSession(ctx, ref);
    const content = handoffMarkdown(read.ir);
    return {
      mode: "handoff",
      pluginId: PLUGIN_ID,
      nativeId: ref.nativeId,
      handoff: { content },
      dryRun: options?.dryRun,
      extensions: { nativeResume: false, reason: "TRAE native resume/write evidence is insufficient." },
    };
  },

  dispose() {
    operations.clear();
  },
});

export default adapter;
