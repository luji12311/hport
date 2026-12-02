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
  isoTimestamp,
  makeDegradation,
  pathExists,
  pathRefToNative,
  sha256File,
  throwIfAborted,
  toPathRef,
  workbuddySlug,
} from "./common.js";
import {
  databaseHealth,
  discoverWorkBuddyRoots,
  findTranscriptById,
  findWorkBuddyExecutables,
  inspectTranscript,
  isPathInside,
  readSessionRows,
  rootPathRef,
  scanTranscripts,
  transcriptPathForRow,
  type WorkBuddyRoot,
} from "./discovery.js";
import { parseWorkBuddyTranscript } from "./parser.js";
import {
  assertWorkBuddyPlanHash,
  atomicStage,
  commitWorkBuddyJournal,
  computeWorkBuddyPlanHash,
  createWorkBuddyJournal,
  journalPathFor,
  readWorkBuddyRow,
  resolveWorkBuddyWriteLayout,
  rollbackWorkBuddyJournal,
  writeJsonAtomic,
  type WorkBuddyJournal,
} from "./native-write.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.workbuddy",
  version: "0.2.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "WorkBuddy 原生会话", en: "WorkBuddy Native Sessions" },
  description: {
    "zh-CN": "发现、读取并以 WorkBuddy 原生 SQLite + JSONL schema 原子写入会话，支持 journal、备份、回滚与原生 UI 验收",
    en: "Discover, read, and atomically write WorkBuddy-native SQLite + JSONL sessions with journals, backups, rollback, and native UI acceptance",
  },
  publisher: { id: "harnessbridge", name: "HarnessBridge" },
  entrypoints: { windows: ["node", "dist/index.js"], linux: ["node", "dist/index.js"], macos: ["node", "dist/index.js"] },
  transport: "stdio-jsonrpc",
  capabilities: [
    "discover",
    "read",
    "write",
    "verify",
    "resume.handoff",
    "tool.calls",
    "tool.results",
    "reasoning.plaintext",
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
    maxSessionBytes: 536_870_912,
    maxAssetBytes: 104_857_600,
    maxAssetsPerSession: 10_000,
    maxEntriesPerRead: 100_000,
    operationTimeoutMs: 300_000,
    maxConcurrentOperations: 2,
  },
  compatibility: { core: ">=0.1.0", harnessVersions: [">=5.0.0"], testedHarnessVersions: ["5.11.3.43806934"] },
  handoff: { markdown: true, prompt: true, referenceFile: false, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: ["~/.workbuddy", "~/.workbuddy-ai", "~/.codebuddy"],
    format: ["sqlite-workbuddy.db+jsonl"],
    nativeWrite: "sqlite+jsonl-atomic-v1",
    readOnly: false,
    harnessKind: "ide",
    officialWriterEvidence: {
      channel: "deviceTransfer:installSession",
      source: "WorkBuddy 5.11.3 app.asar main/server.js",
      verification: "native-list-open-roles-restart-rollback",
    },
    parserProfiles: [
      { id: "workbuddy-sqlite-jsonl-v1", version: 1, verification: "schema-and-fixture-verified" },
      { id: "workbuddy-sqlite-jsonl-write-v1", version: 1, verification: "native-ui-verified-5.11.3" },
    ],
    runtime: {
      fs: {
        read: ["~/.workbuddy", "~/.workbuddy-ai", "~/.codebuddy"],
        write: ["~/.workbuddy", "~/.workbuddy-ai", "~/.codebuddy"],
      },
    },
  },
};

ManifestSchema.parse(manifest);

const PLUGIN_ID = manifest.id;
const operations = new Map<string, { operation: WriteOperation; plan: WritePlan; idempotencyKey: string; updatedAt: string }>();

function queryRoot(query?: SessionQuery): string | undefined {
  const filters = query?.filters as Record<string, unknown> | undefined;
  const value = filters?.root ?? filters?.storageRoot ?? (query as SessionQuery & { root?: string } | undefined)?.root;
  return typeof value === "string" ? value : undefined;
}

function sourceInstance(root: WorkBuddyRoot): string {
  return `workbuddy:${root.product}`;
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
        : typeof ir.session.source.locator.transcriptPath === "string"
          ? toPathRef(ir.session.source.locator.transcriptPath)
          : typeof ir.session.source.locator.dbPath === "string"
            ? toPathRef(ir.session.source.locator.dbPath)
            : ir.session.source.sourceRoot,
    metadata: {
      root: ir.extensions?.root,
      dbPath: ir.extensions?.dbPath,
      transcriptPath: ir.extensions?.transcriptPath,
      sourceKind: ir.extensions?.sourceKind,
    },
  };
}

function rowLifecycle(row: Record<string, any>): "active" | "archived" | "deleted" {
  const deleted = row.deleted_at;
  if (typeof deleted === "number" && deleted >= 0) return "deleted";
  if (String(row.status ?? "").toLowerCase() === "archived") return "archived";
  return "active";
}

function rowTitle(row: Record<string, any>): string {
  const value = row.custom_title ?? row.title;
  return typeof value === "string" && value.trim() ? value.replace(/\s+/g, " ").trim().slice(0, 160) : "未命名会话";
}

function rowUpdatedAt(row: Record<string, any>): number {
  return Number(row.last_activity_at ?? row.updated_at ?? row.created_at ?? 0) || 0;
}

function rowCreatedAt(row: Record<string, any>): number {
  return Number(row.created_at ?? row.updated_at ?? 0) || 0;
}

async function fileExists(filePath: string | undefined): Promise<boolean> {
  if (!filePath) return false;
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function summaryFromRow(root: WorkBuddyRoot, row: Record<string, any>, transcriptPath?: string, messageCount?: number): SessionSummary {
  const nativeId = String(row.id ?? "");
  const cwd = typeof row.cwd === "string" ? row.cwd : "";
  const title = rowTitle(row);
  const createdAt = rowCreatedAt(row);
  const updatedAt = rowUpdatedAt(row);
  const projectKey = String(row.space_id ?? row.project_id ?? (cwd ? workbuddySlug(cwd) : nativeId));
  return {
    id: `${root.product}:${nativeId}`,
    nativeId,
    title,
    projectRef: {
      stableProjectKey: projectKey || nativeId,
      ...(cwd ? { name: path.basename(cwd) || cwd } : {}),
    },
    createdAt: isoTimestamp(createdAt, Date.now()),
    ...(updatedAt ? { updatedAt: isoTimestamp(updatedAt) } : {}),
    ...(typeof messageCount === "number" ? { messageCount } : {}),
    ...(typeof row.model === "string" && row.model ? { model: row.model } : {}),
    lifecycle: rowLifecycle(row),
    sourcePresence: transcriptPath ? "present" : "missing",
    sessionKind: "main",
    path: toPathRef(transcriptPath ?? root.dbPath),
    metadata: {
      root: root.root,
      dbPath: root.dbPath,
      transcriptPath,
      sourceKind: transcriptPath ? "sqlite+jsonl" : "sqlite-only",
      cwd,
      userId: row.user_id,
      status: row.status,
      transport: row.transport,
      projectId: row.project_id,
      spaceId: row.space_id,
    },
  };
}

function summaryFromInspection(root: WorkBuddyRoot, transcriptPath: string, inspection: Awaited<ReturnType<typeof inspectTranscript>>): SessionSummary {
  const row: Record<string, any> = {
    id: inspection.sessionId,
    cwd: inspection.cwd ?? "",
    title: inspection.title,
    created_at: inspection.createdAt,
    updated_at: inspection.updatedAt,
    last_activity_at: inspection.updatedAt,
    user_id: undefined,
    status: "active",
    transport: "local",
  };
  return summaryFromRow(root, row, transcriptPath, inspection.messageCount);
}

function matchesQuery(summary: SessionSummary, query?: SessionQuery): boolean {
  if (query?.search) {
    const needle = query.search.toLowerCase();
    const haystack = `${summary.title ?? ""}\n${summary.nativeId}\n${summary.metadata?.cwd ?? ""}`.toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  if (query?.projectId && String(summary.metadata?.projectId ?? "") !== query.projectId) return false;
  if (!query?.includeArchived && summary.lifecycle === "archived") return false;
  if (summary.lifecycle === "deleted" && !(query?.filters?.includeDeleted === true)) return false;
  if (query?.since && Date.parse(summary.updatedAt ?? summary.createdAt) < Date.parse(query.since)) return false;
  if (query?.until && Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(query.until)) return false;
  const transport = query?.filters?.transport;
  if (typeof transport === "string" && String(summary.metadata?.transport ?? "") !== transport) return false;
  const userId = query?.filters?.userId;
  if (typeof userId === "string" && String(summary.metadata?.userId ?? "") !== userId) return false;
  return true;
}

async function locateSession(ref: SessionRef, roots: WorkBuddyRoot[], ctx: PluginContext): Promise<{
  root: WorkBuddyRoot;
  row?: Record<string, any>;
  transcriptPath?: string;
  inspection?: Awaited<ReturnType<typeof inspectTranscript>>;
}> {
  const explicitPath = ref.path ? pathRefToNative(ref.path, ctx) : undefined;
  const metadataRoot = typeof ref.metadata?.root === "string" ? ref.metadata.root : undefined;
  const candidateRoots = metadataRoot
    ? roots.filter((root) => process.platform === "win32"
      ? root.root.toLowerCase() === metadataRoot.toLowerCase()
      : root.root === metadataRoot)
    : roots;
  const orderedRoots = candidateRoots.length > 0 ? candidateRoots : roots;

  if (explicitPath) {
    for (const root of orderedRoots) {
      if (!isPathInside(root.root, explicitPath)) continue;
      if (explicitPath.toLowerCase().endsWith(".jsonl") && await fileExists(explicitPath)) {
        return { root, transcriptPath: explicitPath, inspection: await inspectTranscript(explicitPath) };
      }
      if (ref.nativeId) {
        const rows = await readSessionRows(root);
        const row = rows.find((item) => String(item.id) === ref.nativeId);
        if (row) {
          const transcriptPath = transcriptPathForRow(root, row);
          return { root, row, transcriptPath: await fileExists(transcriptPath) ? transcriptPath : undefined };
        }
      }
    }
  }

  if (ref.nativeId) {
    for (const root of orderedRoots) {
      const rows = await readSessionRows(root);
      const row = rows.find((item) => String(item.id) === ref.nativeId);
      if (row) {
        const transcriptPath = transcriptPathForRow(root, row);
        if (await fileExists(transcriptPath)) return { root, row, transcriptPath };
        const scanned = await findTranscriptById(root, ref.nativeId);
        return { root, row, transcriptPath: scanned };
      }
      const scanned = await findTranscriptById(root, ref.nativeId);
      if (scanned) return { root, transcriptPath: scanned, inspection: await inspectTranscript(scanned) };
    }
  }

  throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "WorkBuddy session was not found", {
    details: { nativeId: ref.nativeId, path: explicitPath, roots: orderedRoots.map((root) => root.root) },
  });
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const roots = await discoverWorkBuddyRoots(ctx);
    const executables = await findWorkBuddyExecutables(ctx);
    const rootHealth = await Promise.all(roots.map(async (root) => ({ root, health: await databaseHealth(root) })));
    const installed = roots.length > 0 || executables.length > 0;
    const healthy = installed && (roots.length === 0 ? executables.length > 0 : rootHealth.some((item) => item.health.ok));
    const storageRoots: PathRef[] = [];
    for (const root of roots) {
      storageRoots.push(rootPathRef(root, ctx));
      storageRoots.push(toPathRef(root.dbPath, ctx));
      storageRoots.push(toPathRef(root.projectsPath, ctx));
    }
    return {
      installed,
      healthy,
      harnessId: "workbuddy",
      ...(executables[0] ? { executable: executables[0] } : {}),
      storageRoots,
      limitations: [
        "WorkBuddy native resume remains handoff-only; native write creates a new local session and does not overwrite existing sessions.",
        "WorkBuddy desktop version is not exposed by the verified external product metadata; detect reports it as unknown.",
        "Cloud-only sessions may require WorkBuddy network APIs and can be degraded to metadata-only reads.",
      ],
      metadata: {
        readOnly: false,
        nativeWrite: true,
        writeFormat: "sqlite+jsonl-atomic-v1",
        versionSource: "unavailable",
        executables,
        roots: rootHealth.map(({ root, health }) => ({
          root: root.root,
          product: root.product,
          dbPath: root.dbPath,
          projectsPath: root.projectsPath,
          health,
        })),
      },
    };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    throwIfAborted(ctx.signal);
    const roots = await discoverWorkBuddyRoots(ctx, queryRoot(query));
    const summaries: SessionSummary[] = [];
    for (const root of roots) {
      const rows = await readSessionRows(root);
      if (rows.length > 0) {
        for (const row of rows) {
          const nativeId = String(row.id ?? "");
          if (!nativeId) continue;
          const transcriptPath = transcriptPathForRow(root, row);
          const hasTranscript = Boolean(transcriptPath && await fileExists(transcriptPath));
          const inspection = transcriptPath && hasTranscript ? await inspectTranscript(transcriptPath).catch(() => undefined) : undefined;
          summaries.push(summaryFromRow(root, row, hasTranscript ? transcriptPath : undefined, inspection?.messageCount));
        }
        continue;
      }
      for (const item of await scanTranscripts(root)) {
        if (!item.inspection.hasContent) continue;
        summaries.push(summaryFromInspection(root, item.path, item.inspection));
      }
    }
    const filtered = summaries.filter((summary) => matchesQuery(summary, query));
    filtered.sort((left, right) => Date.parse(right.updatedAt ?? right.createdAt) - Date.parse(left.updatedAt ?? left.createdAt));
    const total = filtered.length;
    const offset = Math.max(0, Number.parseInt(query?.cursor?.replace(/^offset:/, "") ?? "0", 10) || 0);
    const limit = Math.min(1000, Math.max(1, query?.limit ?? 100));
    const sessions = filtered.slice(offset, offset + limit);
    return {
      sessions,
      nextCursor: offset + limit < total ? `offset:${offset + limit}` : null,
      snapshotId: hashCanonical({ total, ids: sessions.map((session) => session.id), updated: sessions.map((session) => session.updatedAt ?? session.createdAt) }),
      total,
    };
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    throwIfAborted(ctx.signal);
    const refRoot = typeof ref.metadata?.root === "string" ? ref.metadata.root : undefined;
    const roots = await discoverWorkBuddyRoots(ctx, refRoot);
    const located = await locateSession(ref, roots, ctx);
    const row = located.row ?? {};
    const nativeId = String(row.id ?? located.inspection?.sessionId ?? ref.nativeId ?? path.basename(located.transcriptPath ?? "session", ".jsonl"));
    const transcriptPath = located.transcriptPath;
    const degradations: Degradation[] = [];
    let transcriptText = "";
    let transcriptHash: string | undefined;
    let transcriptSize = 0;
    let transcriptMtime: number | undefined;
    let parsed: ReturnType<typeof parseWorkBuddyTranscript> | undefined;
    if (transcriptPath) {
      try {
        const stat = await fs.stat(transcriptPath);
        if (stat.size > manifest.limits.maxSessionBytes) {
          throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "WorkBuddy transcript exceeds the adapter session size limit", {
            details: { path: transcriptPath, size: stat.size, limit: manifest.limits.maxSessionBytes },
          });
        }
        const bytes = await fs.readFile(transcriptPath);
        transcriptText = bytes.toString("utf8");
        transcriptHash = await sha256File(transcriptPath);
        transcriptSize = bytes.length;
        transcriptMtime = stat.mtimeMs;
        parsed = parseWorkBuddyTranscript(transcriptText, nativeId);
        degradations.push(...parsed.degradations);
      } catch (error) {
        if (error instanceof PluginError) throw error;
        degradations.push(makeDegradation("transcript", `WorkBuddy transcript is unreadable: ${error instanceof Error ? error.message : String(error)}`, 1, "error", "warning", "read", { path: transcriptPath }));
      }
    } else {
      degradations.push(makeDegradation(
        "transcript",
        row.transport === "cloud"
          ? "This WorkBuddy session is cloud-backed and no local JSONL transcript was found; only SQLite metadata is available."
          : "No local WorkBuddy JSONL transcript was found; only SQLite session metadata is available.",
        1,
        "placeholder",
        "warning",
        "read",
        { transport: row.transport, nativeId },
      ));
    }

    const title = rowTitle(row) === "未命名会话"
      ? parsed?.title ?? located.inspection?.title ?? rowTitle(row)
      : row.custom_title ?? row.title ?? parsed?.title ?? located.inspection?.title ?? rowTitle(row);
    const cwd = typeof row.cwd === "string" && row.cwd
      ? row.cwd
      : parsed?.cwd ?? located.inspection?.cwd;
    const createdAt = rowCreatedAt(row) || located.inspection?.createdAt || (parsed?.entries[0]?.createdAt ? Date.parse(parsed.entries[0].createdAt) : undefined) || Date.now();
    const updatedAt = rowUpdatedAt(row) || located.inspection?.updatedAt || transcriptMtime || createdAt;
    const sourceHash = hashCanonical({
      row,
      transcriptHash: transcriptHash ?? null,
      recordCount: parsed?.recordCount ?? 0,
      parsedEntryCount: parsed?.parsedEntryCount ?? 0,
    });
    const sourceRoot = rootPathRef(located.root, ctx);
    const projectKey = String(row.space_id ?? row.project_id ?? (cwd ? workbuddySlug(cwd) : nativeId));
    const ir: IR = {
      irVersion: "1.0",
      session: {
        id: `${located.root.product}:${nativeId}`,
        source: {
          sourceInstanceId: sourceInstance(located.root),
          pluginId: PLUGIN_ID,
          pluginVersion: manifest.version,
          harnessId: "workbuddy",
          nativeId,
          ...(typeof row.user_id === "string" && row.user_id ? { accountId: row.user_id } : {}),
          locator: {
            kind: "sqlite+jsonl",
            dbPath: located.root.dbPath,
            transcriptPath,
            sessionId: nativeId,
            cwd,
          },
          sourceRoot,
          pathNamespace: sourceRoot.namespace,
          sourceRevision: {
            algorithm: "sha256",
            value: sourceHash,
            strategy: "composite",
            size: transcriptSize || JSON.stringify(row).length,
            ...(transcriptMtime ? { mtime: transcriptMtime } : {}),
            computedAt: new Date().toISOString(),
          },
          fingerprint: { algorithm: "sha256", value: sourceHash, strategy: "composite" },
        },
        title,
        createdAt: isoTimestamp(createdAt),
        updatedAt: isoTimestamp(updatedAt),
        sessionKind: "main",
        lifecycle: rowLifecycle(row),
        sourcePresence: transcriptPath ? "present" : "missing",
        ...(cwd ? { cwd: toPathRef(cwd, ctx) } : {}),
        projectRef: {
          stableProjectKey: projectKey || nativeId,
          sourceInstanceId: sourceInstance(located.root),
          ...(row.project_id ? { projectId: String(row.project_id) } : {}),
          ...(cwd ? { name: path.basename(cwd) || cwd, rootPath: toPathRef(cwd, ctx) } : {}),
          observedPaths: cwd ? [toPathRef(cwd, ctx)] : [],
          status: rowLifecycle(row) === "deleted" ? "deleted" : rowLifecycle(row) === "archived" ? "archived" : "active",
          confidence: cwd ? 0.95 : 0.6,
        },
        ...(typeof row.model === "string" && row.model ? { model: row.model } : {}),
        metadata: {
          sourceKind: transcriptPath ? "sqlite+jsonl" : "sqlite-only",
          root: located.root.root,
          dbPath: located.root.dbPath,
          transcriptPath,
          transport: row.transport,
          status: row.status,
          importedFrom: parsed?.importedFrom ?? located.inspection?.importedFrom,
          importSourceKey: parsed?.importSourceKey ?? located.inspection?.importSourceKey,
        },
      },
      entries: parsed?.entries ?? [],
      assets: [],
      degradations,
      extensions: {
        root: located.root.root,
        dbPath: located.root.dbPath,
        transcriptPath,
        sourceKind: transcriptPath ? "sqlite+jsonl" : "sqlite-only",
        sourceEntryCount: parsed?.parsedEntryCount ?? 0,
        targetRecordCount: parsed?.recordCount ?? 0,
        parsedEntryCount: parsed?.parsedEntryCount ?? 0,
        transcriptSha256: transcriptHash,
      },
    };
    const validated = IRSchema.parse(ir);
    ctx.log?.debug("workbuddy.read", { nativeId, entries: validated.entries.length, records: parsed?.recordCount ?? 0, degradations: validated.degradations.length });
    return { ir: validated, degradations: validated.degradations, extensions: validated.extensions };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(ctx.signal);
    const ir = IRSchema.parse(input.ir);
    if (input.options?.conflictPolicy === "overwrite") {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "WorkBuddy native write creates new sessions and does not overwrite existing sessions");
    }
    const layout = await resolveWorkBuddyWriteLayout(ctx, ir, input.target, input);
    const sourceRevisionHash = input.sourceRevisionHash ?? ir.session.source.fingerprint?.value ?? ir.session.source.sourceRevision?.value;
    const target: SessionRef = {
      ...input.target,
      pluginId: PLUGIN_ID,
      nativeId: layout.nativeId,
      projectId: input.target.projectId ?? ir.session.projectRef?.stableProjectKey,
      path: toPathRef(layout.transcriptPath, ctx),
      metadata: {
        ...(input.target.metadata ?? {}),
        root: layout.root,
        cwd: layout.cwd,
        dbPath: layout.dbPath,
        transcriptPath: layout.transcriptPath,
        title: layout.title,
        nativeWrite: true,
      },
    };
    const losses = layout.degradations.map((degradation) => ({
      path: degradation.path,
      field: degradation.capability ?? "native",
      status: degradation.severity === "error" ? "degraded" as const : "transformed" as const,
      reason: degradation.message,
      ...(degradation.capability ? { sourceCapability: degradation.capability as any } : {}),
    }));
    const plan: WritePlan = {
      id: `plan-${randomUUID()}`,
      mode: "native",
      source: sessionRefFromIR(ir),
      target,
      losses,
      degradations: layout.degradations,
      requiredCapabilities: ["write", "atomic_write", "source_fingerprint", "native_version_pinning"],
      assetRequirements: ir.assets.map((asset) => ({ assetId: asset.id, sha256: asset.sha256, size: asset.size })),
      sourceFingerprint: input.sourceFingerprint,
      estimatedBytes: layout.serializedSize,
      dryRun: input.options?.dryRun,
      extensions: {
        adapterId: PLUGIN_ID,
        ir,
        nativeWrite: true,
        writeSupport: "sqlite+jsonl-atomic-v1",
        targetRoot: layout.root,
        targetCwd: layout.cwd,
        targetPath: layout.transcriptPath,
        dbPath: layout.dbPath,
        nativeId: layout.nativeId,
        title: layout.title,
        userId: layout.userId,
        sourceKey: layout.sourceKey,
        sourceRevisionHash,
        serializedSha256: layout.serializedSha256,
        serializedSize: layout.serializedSize,
        recordCount: layout.recordCount,
        sourceEntryCount: ir.entries.length,
        parsedEntryCount: layout.entryCount,
        transformerVersion: input.options?.transformerVersion ?? manifest.version,
        conflictPolicy: input.options?.conflictPolicy ?? "skip",
      },
    };
    plan.extensions = { ...(plan.extensions ?? {}), planHash: computeWorkBuddyPlanHash(plan) };
    return plan;
  },

  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    throwIfAborted(ctx.signal);
    assertWorkBuddyPlanHash(plan, options.planHash);
    if (plan.mode !== "native" || plan.extensions?.nativeWrite !== true) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "WorkBuddy beginWrite requires a native write plan");
    }
    const layout = await resolveWorkBuddyWriteLayout(ctx, IRSchema.parse((plan.extensions as any)?.ir ?? {}), plan.target, {
      ir: IRSchema.parse((plan.extensions as any)?.ir ?? {}),
      target: plan.target,
      options: { targetPath: String(plan.extensions?.targetCwd ?? "") },
    } as PlanWriteInput);
    const journalPath = journalPathFor(layout.root, options.operationId);
    const existing = operations.get(options.operationId);
    if (existing) {
      if (existing.idempotencyKey !== options.idempotencyKey || existing.plan.extensions?.planHash !== options.planHash) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "WorkBuddy operation id was reused with different idempotency metadata", { details: { operationId: options.operationId } });
      }
      return existing.operation;
    }
    if (await pathExists(journalPath)) {
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as WorkBuddyJournal;
      if (journal.idempotencyKey !== options.idempotencyKey || journal.planHash !== options.planHash) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "WorkBuddy operation id already exists with different idempotency metadata", { details: { operationId: options.operationId } });
      }
      const operation: WriteOperation = {
        operationId: journal.operationId,
        journalToken: journalPath,
        state: journal.state === "COMMITTED" ? "COMMIT_UNKNOWN" : journal.state === "ROLLED_BACK" ? "FAILED" : journal.state,
        target: plan.target,
        createdAt: journal.createdAt,
      };
      operations.set(options.operationId, { operation, plan, idempotencyKey: options.idempotencyKey, updatedAt: journal.updatedAt });
      return operation;
    }
    const currentRow = await readWorkBuddyRow(layout.dbPath, layout.nativeId);
    if (currentRow || await pathExists(layout.transcriptPath)) {
      throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "WorkBuddy target session already exists", { details: { nativeId: layout.nativeId, transcriptPath: layout.transcriptPath } });
    }
    const staged = await atomicStage(layout.transcriptPath, layout.serialized, ctx.signal);
    try {
      const journal = await createWorkBuddyJournal({
        operationId: options.operationId,
        idempotencyKey: options.idempotencyKey,
        plan,
        layout,
        stagedPath: staged.tempPath,
        signal: ctx.signal,
      });
      if (journal.targetExisted || journal.rowExisted) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "WorkBuddy target appeared while staging");
      }
      await writeJsonAtomic(journalPath, journal, ctx.signal);
      const operation: WriteOperation = {
        operationId: options.operationId,
        journalToken: journalPath,
        state: "STAGED",
        target: plan.target,
        createdAt: journal.createdAt,
      };
      operations.set(options.operationId, { operation, plan, idempotencyKey: options.idempotencyKey, updatedAt: journal.createdAt });
      return operation;
    } catch (error) {
      await fs.rm(staged.tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    throwIfAborted(ctx.signal);
    const stored = operations.get(operation.operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "WorkBuddy staged operation was not found", { details: { operationId: operation.operationId } });
    const expected = String(stored.plan.extensions?.planHash ?? "");
    if (options?.planHash && options.planHash !== expected) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "WorkBuddy write plan hash mismatch", { details: { expected, actual: options.planHash } });
    }
    const result = await commitWorkBuddyJournal(operation.journalToken, ctx.signal) as WriteResult;
    stored.operation = { ...stored.operation, state: "COMMIT_UNKNOWN" };
    stored.updatedAt = result.committedAt;
    return result;
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    const checks: VerificationReport["checks"] = [];
    const degradations: Degradation[] = [];
    try {
      const read = await this.readSession(ctx, ref);
      checks.push({ name: "source-readable", ok: true, actual: { entries: read.ir.entries.length, records: read.ir.extensions?.targetRecordCount } });
      const actualRevision = read.ir.session.source.sourceRevision?.value;
      checks.push({
        name: "source-revision",
        ok: !expected?.sourceRevisionHash || Boolean(expected?.planHash) || actualRevision === expected.sourceRevisionHash,
        expected: expected?.sourceRevisionHash,
        actual: actualRevision,
      });
      checks.push({ name: "entry-count", ok: read.ir.entries.length === Number(read.ir.extensions?.parsedEntryCount ?? read.ir.entries.length), actual: read.ir.entries.length });
      degradations.push(...(read.degradations ?? []));
      if (expected?.planHash) {
        const root = typeof ref.metadata?.root === "string" ? ref.metadata.root : read.ir.extensions?.root;
        const nativeId = String(ref.nativeId ?? read.ir.session.source.nativeId ?? "");
        const dbPath = typeof ref.metadata?.dbPath === "string" ? ref.metadata.dbPath : read.ir.extensions?.dbPath;
        const row = root && dbPath ? await readWorkBuddyRow(String(dbPath), nativeId) : null;
        const settings = row?.session_settings ? JSON.parse(String(row.session_settings)) : {};
        const transcriptPath = typeof ref.metadata?.transcriptPath === "string" ? ref.metadata.transcriptPath : read.ir.extensions?.transcriptPath;
        const transcriptHash = transcriptPath ? await sha256File(String(transcriptPath)) : null;
        checks.push({
          name: "native-write-committed",
          ok: settings?.harnessbridge?.planHash === expected.planHash,
          expected: expected.planHash,
          actual: settings?.harnessbridge?.planHash,
        });
        checks.push({
          name: "native-row",
          ok: row !== null && row.cwd === read.ir.session.cwd?.absolutePath && (row.custom_title ?? row.title) === read.ir.session.title,
          actual: row ? { cwd: row.cwd, title: row.custom_title ?? row.title } : null,
        });
        checks.push({
          name: "native-transcript-hash",
          ok: Boolean(transcriptHash) && transcriptHash === read.ir.extensions?.transcriptSha256,
          actual: transcriptHash,
        });
      }
    } catch (error) {
      checks.push({ name: "source-readable", ok: false, message: error instanceof Error ? error.message : String(error) });
      if (expected?.planHash) checks.push({ name: "native-write-committed", ok: false, expected: expected.planHash, actual: null });
    }
    const ok = checks.every((check) => check.ok);
    return { ok, checks, degradations, verifiedAt: new Date().toISOString(), target: ref };
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    throwIfAborted(ctx.signal);
    const existed = operations.delete(operation.operationId);
    if (await pathExists(operation.journalToken)) {
      await rollbackWorkBuddyJournal(operation.journalToken, ctx.signal);
      return { ok: true, operationId: operation.operationId };
    }
    return { ok: true, operationId: operation.operationId, ...(existed ? {} : { alreadyAbsent: true }) };
  },

  async operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    const stored = operations.get(operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "WorkBuddy operation was not found", { details: { operationId } });
    let state: OperationStatus["state"] = "STAGED";
    let progress = 0;
    let message = "WorkBuddy native write staged";
    let result: unknown;
    try {
      const journal = JSON.parse(await fs.readFile(stored.operation.journalToken, "utf8")) as WorkBuddyJournal;
      if (journal.state === "COMMITTED") {
        state = "COMMITTED";
        progress = 1;
        message = "WorkBuddy native write committed";
        result = journal.result;
      } else if (journal.state === "COMMIT_UNKNOWN") {
        state = "COMMIT_UNKNOWN";
        progress = 0.75;
        message = "WorkBuddy native write publication outcome requires reconciliation";
      } else if (journal.state === "ROLLED_BACK" || journal.state === "FAILED") {
        state = "FAILED";
        progress = 1;
        message = `WorkBuddy native write ${journal.state.toLowerCase()}`;
      }
      stored.updatedAt = journal.updatedAt ?? stored.updatedAt;
    } catch {
      state = "FAILED";
      message = "WorkBuddy native write journal is unavailable";
    }
    return { operationId, state, progress, message, updatedAt: stored.updatedAt, ...(result ? { result } : {}) };
  },

  async cancelOperation(ctx: PluginContext, operationId: string) {
    const stored = operations.get(operationId);
    if (stored && await pathExists(stored.operation.journalToken)) {
      const journal = JSON.parse(await fs.readFile(stored.operation.journalToken, "utf8")) as WorkBuddyJournal;
      if (journal.state === "STAGED" || journal.state === "COMMIT_UNKNOWN") await rollbackWorkBuddyJournal(stored.operation.journalToken, ctx.signal);
    }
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
      extensions: { nativeResume: false, nativeWrite: true, reason: "WorkBuddy native write is available; native resume remains handoff-only because no stable public resume command was verified." },
    };
  },

  dispose() {
    operations.clear();
  },
});

export default adapter;
