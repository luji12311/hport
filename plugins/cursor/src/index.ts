import { randomUUID } from "node:crypto";
import { defineAdapter, DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import type { BeginWriteOptions, CommitWriteOptions, PluginContext } from "@harnessbridge/plugin-sdk";
import { IRSchema, ManifestSchema } from "@harnessbridge/protocol";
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
  contentHash,
  handoffMarkdown,
  makeDegradation,
  operationSignal,
  pathExists,
  pathRefToNative,
  throwIfAborted,
  toPathRef,
} from "./common.js";
import { buildCursorIR, cursorSummary } from "./parser.js";
import {
  detectCursorVersion,
  detectCursorVersionFromDatabase,
  getCursorRecord,
  listCursorRecords,
  openCursorDatabase,
  readCursorBubble,
  readOrderedBubbleRefs,
  readSchemaProfile,
  readWorkspaceMapping,
  resolveCursorLocation,
  statCursorDatabase,
  withCursorReadTransaction,
  type CursorBubbleRecord,
  type CursorLocation,
  type CursorSessionRecord,
} from "./storage.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.cursor",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Cursor 只读会话", en: "Cursor Read-only Sessions" },
  description: {
    "zh-CN": "发现并读取 Cursor 3.31.15 全局 Composer 会话；原生写入保持 handoff-only",
    en: "Discover and read Cursor 3.31.15 global Composer sessions with handoff-only native write boundaries",
  },
  publisher: { id: "harnessbridge", name: "HarnessBridge" },
  entrypoints: {
    windows: ["node", "dist/index.js"],
    linux: ["node", "dist/index.js"],
    macos: ["node", "dist/index.js"],
  },
  transport: "stdio-jsonrpc",
  capabilities: [
    "discover",
    "read",
    "verify",
    "resume.handoff",
    "tool.calls",
    "tool.results",
    "reasoning.plaintext",
    "reasoning.opaque",
    "images.reference",
    "artifacts",
    "timestamps.message",
    "timestamps.event",
    "usage.tokens",
    "lineage",
    "handoff.markdown",
    "handoff.prompt",
    "source_fingerprint",
  ],
  permissions: ["session.discover", "session.read", "asset.read", "fs.read", "env.read"],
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
    harnessVersions: [">=3.31.15"],
    testedHarnessVersions: ["3.31.15"],
  },
  handoff: { markdown: true, prompt: true, referenceFile: false, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: [
      "%APPDATA%/Cursor/User",
      "~/Library/Application Support/Cursor/User",
      "~/.config/Cursor/User",
      "~/.cursor",
      "$CURSOR_USER_DIR",
      "$CURSOR_STORE_ROOT",
    ],
    format: "cursor-composer-global-state.vscdb",
    nativeWrite: "unsupported",
    readOnly: true,
    harnessKind: "ide",
    parserProfiles: [
      {
        id: "cursor-composer-global-v1",
        version: 1,
        verification: "local-verified",
        testedCursorVersion: "3.31.15",
        composerSchemaVersions: [18],
        bubbleSchemaVersions: [3],
        orderSources: ["fullConversationHeadersOnly", "composerConvHeaders", "headerLog", "bubbleId-prefix-fallback"],
      },
    ],
    runtime: {
      env: ["CURSOR_USER_DIR", "CURSOR_STORE_ROOT", "CURSOR_INSTALL_DIR", "CURSOR_EXECUTABLE", "CURSOR_VERSION"],
      fs: {
        read: [
          "~/AppData/Roaming/Cursor/User",
          "~/Library/Application Support/Cursor/User",
          "~/.config/Cursor/User",
          "~/.cursor",
          "~/AppData/Local/Programs/Cursor",
          "~/AppData/Local/Cursor",
          "/Applications/Cursor.app/Contents/Resources/app",
          "/usr/share/cursor/resources/app",
          "$CURSOR_USER_DIR",
          "$CURSOR_STORE_ROOT",
          "$CURSOR_INSTALL_DIR",
        ],
        write: [],
      },
    },
  },
};

ManifestSchema.parse(manifest);

const PLUGIN_ID = manifest.id;
const operations = new Map<string, {
  operation: WriteOperation;
  plan: WritePlan;
  adapterPlanHash: string;
  idempotencyKey: string;
  updatedAt: string;
}>();
const idempotencyKeys = new Map<string, string>();

function queryRoot(query?: SessionQuery): unknown {
  const filters = query?.filters as Record<string, unknown> | undefined;
  return filters?.root ?? filters?.storageRoot ?? filters?.cursorUserDir ?? (query as SessionQuery & { root?: unknown } | undefined)?.root;
}

function refRoot(ref: SessionRef): unknown {
  return ref.metadata?.root ?? ref.metadata?.cursorUserDir ?? ref.path;
}

function sourceRefFromIR(ir: IR): SessionRef {
  const locator = ir.session.source.locator ?? {};
  const sourcePath = locator.filePath ?? locator.path ?? ir.session.source.sourceRoot;
  return {
    pluginId: ir.session.source.pluginId,
    instanceId: ir.session.source.sourceInstanceId,
    nativeId: ir.session.source.nativeId,
    ...(sourcePath ? { path: typeof sourcePath === "string" ? toPathRef(sourcePath) : sourcePath as PathRef } : {}),
    projectId: ir.session.projectRef?.projectId,
    metadata: { locator },
  };
}

function planHashes(plan: WritePlan): { adapter: string; core?: string } {
  const adapter = String(plan.extensions?.adapterPlanHash ?? plan.extensions?.planHash ?? "");
  const core = plan.extensions?.adapterPlanHash && plan.extensions?.planHash ? String(plan.extensions.planHash) : undefined;
  return { adapter, ...(core ? { core } : {}) };
}

function assertPlanHash(plan: WritePlan, actual: string): void {
  const expected = planHashes(plan);
  if (!expected.adapter || (actual !== expected.adapter && actual !== expected.core)) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "Cursor write plan hash mismatch", {
      details: { expected: expected.adapter, coreExpected: expected.core, actual },
    });
  }
}

function parseOffset(cursor?: string): number {
  if (!cursor) return 0;
  if (cursor.startsWith("offset:")) return Math.max(0, Number.parseInt(cursor.slice(7), 10) || 0);
  try {
    return Math.max(0, Number.parseInt(Buffer.from(cursor, "base64url").toString("utf8"), 10) || 0);
  } catch {
    return 0;
  }
}

async function resolveWorkspaceForRecord(location: CursorLocation, record: CursorSessionRecord): Promise<{ path?: string; evidence?: string }> {
  const workspaceId = record.header?.workspaceId ?? record.headerValue.workspaceIdentifier?.id ?? record.headerValue.agentLocation?.environment?.id;
  return readWorkspaceMapping(location, typeof workspaceId === "string" ? workspaceId : undefined);
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const location = resolveCursorLocation(ctx);
    const version = await detectCursorVersion(ctx) ?? detectCursorVersionFromDatabase(location);
    const dbExists = await pathExists(location.dbPath);
    const limitations = [
      "Cursor native write is unsupported; planWrite emits a handoff-only plan.",
      "workspaceStorage is used only for workspace.json project mapping.",
    ];
    if (!dbExists) {
      return {
        installed: Boolean(version) || await pathExists(location.userRoot),
        healthy: false,
        harnessId: "cursor",
        ...(version ? { version } : {}),
        executable: "cursor",
        storageRoots: [toPathRef(location.userRoot), toPathRef(location.dbPath)],
        limitations: [...limitations, "Cursor globalStorage/state.vscdb was not found."],
        metadata: { readOnly: true, nativeWrite: false, dbPath: location.dbPath },
      };
    }
    try {
      const db = openCursorDatabase(location);
      try {
        const profile = readSchemaProfile(db);
        const headerCount = Number(db.prepare("SELECT count(*) AS count FROM composerHeaders").get().count);
        return {
          installed: true,
          healthy: true,
          harnessId: "cursor",
          ...(version ? { version } : {}),
          executable: "cursor",
          storageRoots: [toPathRef(location.userRoot), toPathRef(location.dbPath), toPathRef(location.workspaceRoot)],
          limitations,
          metadata: {
            readOnly: true,
            nativeWrite: false,
            dbPath: location.dbPath,
            headerCount,
            composerCount: profile.composerCount,
            bubbleCount: profile.bubbleCount,
            composerSchemaVersion: profile.composerSchemaVersion,
            bubbleSchemaVersion: profile.bubbleSchemaVersion,
          },
        };
      } finally {
        db.close();
      }
    } catch (error) {
      return {
        installed: true,
        healthy: false,
        harnessId: "cursor",
        ...(version ? { version } : {}),
        executable: "cursor",
        storageRoots: [toPathRef(location.userRoot), toPathRef(location.dbPath)],
        limitations: [...limitations, error instanceof Error ? error.message : String(error)],
        metadata: { readOnly: true, nativeWrite: false, dbPath: location.dbPath, error: String(error) },
      };
    }
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    throwIfAborted(operationSignal(ctx));
    const location = resolveCursorLocation(ctx, queryRoot(query));
    const version = await detectCursorVersion(ctx) ?? detectCursorVersionFromDatabase(location);
    const db = openCursorDatabase(location);
    let records: CursorSessionRecord[];
    try {
      records = withCursorReadTransaction(db, () => listCursorRecords(db, query));
    } finally {
      db.close();
    }

    const summaries = [];
    for (const record of records) {
      throwIfAborted(operationSignal(ctx));
      const mapping = await resolveWorkspaceForRecord(location, record);
      const summary = cursorSummary(record, {
        location,
        nativeVersion: version,
        workspacePath: mapping.path,
        workspaceMappingEvidence: mapping.evidence,
      });
      if (query?.includeArchived !== true && summary.lifecycle === "archived") continue;
      if (query?.includeSubagents === false && summary.sessionKind === "subagent") continue;
      if (query?.search && !`${summary.title ?? ""} ${summary.nativeId}`.toLowerCase().includes(query.search.toLowerCase())) continue;
      if (query?.projectId && summary.projectRef?.stableProjectKey !== query.projectId && summary.metadata?.workspaceId !== query.projectId) continue;
      if (query?.since && Date.parse(summary.updatedAt ?? summary.createdAt) < Date.parse(query.since)) continue;
      if (query?.until && Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(query.until)) continue;
      summaries.push(summary);
    }
    summaries.sort((left, right) => Date.parse(right.updatedAt ?? right.createdAt) - Date.parse(left.updatedAt ?? left.createdAt));
    const total = summaries.length;
    const offset = parseOffset(query?.cursor);
    const limit = Math.min(1000, Math.max(1, query?.limit ?? 100));
    const page = summaries.slice(offset, offset + limit);
    return {
      sessions: page,
      nextCursor: offset + limit < total ? Buffer.from(String(offset + limit)).toString("base64url") : null,
      snapshotId: contentHash(summaries.map((summary) => summary.id)),
      total,
    };
  },

  async readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    throwIfAborted(operationSignal(ctx));
    const nativeId = ref.nativeId ?? (typeof ref.metadata?.sessionId === "string" ? ref.metadata.sessionId : undefined) ?? (typeof ref.metadata?.composerId === "string" ? ref.metadata.composerId : undefined);
    if (!nativeId) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Cursor session reference has no nativeId", { details: { ref } });
    const location = resolveCursorLocation(ctx, refRoot(ref));
    const databaseStat = await statCursorDatabase(location);
    const db = openCursorDatabase(location);
    let record: CursorSessionRecord;
    let order: ReturnType<typeof readOrderedBubbleRefs>;
    let bubbles: CursorBubbleRecord[];
    const missingBubbleIds: string[] = [];
    try {
      const snapshot = withCursorReadTransaction(db, () => {
        const currentRecord = getCursorRecord(db, nativeId);
        const currentOrder = readOrderedBubbleRefs(db, nativeId, currentRecord.composer, manifest.limits.maxEntriesPerRead);
        const currentBubbles: CursorBubbleRecord[] = [];
        const missing: string[] = [];
        for (const bubbleId of currentOrder.refs) {
          const bubble = readCursorBubble(db, nativeId, bubbleId);
          if (bubble) currentBubbles.push(bubble);
          else missing.push(bubbleId);
        }
        return { record: currentRecord, order: currentOrder, bubbles: currentBubbles, missing };
      });
      record = snapshot.record;
      order = snapshot.order;
      bubbles = snapshot.bubbles;
      missingBubbleIds.push(...snapshot.missing);
    } finally {
      db.close();
    }
    const nativeVersion = typeof ref.metadata?.nativeVersion === "string"
      ? ref.metadata.nativeVersion
      : await detectCursorVersion(ctx) ?? detectCursorVersionFromDatabase(location);
    const mapping = await resolveWorkspaceForRecord(location, record);
    const ir = buildCursorIR({
      location,
      record,
      order,
      bubbles,
      missingBubbleIds,
      databaseStat,
      nativeVersion,
      workspacePath: mapping.path,
      workspaceMappingEvidence: mapping.evidence,
    });
    ctx.log?.debug("cursor.read", { nativeId, entries: ir.entries.length, assets: ir.assets.length, degradations: ir.degradations.length, orderSource: order.source });
    return { ir, degradations: ir.degradations, extensions: ir.extensions };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(operationSignal(ctx));
    const ir = IRSchema.parse(input.ir);
    const content = handoffMarkdown(ir);
    const target: SessionRef = { ...input.target, pluginId: PLUGIN_ID };
    const sourceFingerprint = input.sourceFingerprint ?? (ir.session.source.sourceRevision
      ? { strategy: ir.session.source.sourceRevision.strategy, value: ir.session.source.sourceRevision.value }
      : undefined);
    const plan: WritePlan = {
      id: `plan-${randomUUID()}`,
      mode: "handoff",
      source: sourceRefFromIR(ir),
      target,
      losses: [
        {
          path: "$.session",
          field: "nativeStorage",
          status: "omitted",
          reason: "Cursor native Composer writes are unsupported; this plan carries a handoff transcript only.",
        },
      ],
      degradations: [
        makeDegradation(
          "target",
          "Cursor native write is unsupported. The plan carries a handoff transcript and performs no native database mutation.",
          1,
          "error",
          "error",
          "write",
          { nativeWrite: false, recommendedMode: "handoff" },
        ),
      ],
      requiredCapabilities: ["resume.handoff", "handoff.markdown"],
      assetRequirements: ir.assets.map((asset) => ({ assetId: asset.id, sha256: asset.sha256, size: asset.size })),
      ...(sourceFingerprint ? { sourceFingerprint } : {}),
      estimatedBytes: Buffer.byteLength(content, "utf8"),
      dryRun: input.options?.dryRun,
      extensions: {
        adapterId: PLUGIN_ID,
        writeSupport: "read-only",
        nativeWrite: false,
        handoffContent: content,
        sourceRevisionHash: input.sourceRevisionHash ?? ir.session.source.sourceRevision?.value,
        transformerVersion: manifest.version,
      },
    };
    plan.extensions = { ...(plan.extensions ?? {}), planHash: contentHash(plan) };
    return plan;
  },

  async beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    throwIfAborted(operationSignal(ctx, options.signal));
    assertPlanHash(plan, options.planHash);
    if (plan.mode !== "handoff" || plan.extensions?.nativeWrite !== false) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Cursor plugin only stages handoff plans; native writes are unsupported.");
    }
    const existing = operations.get(options.operationId);
    if (existing) {
      if (existing.idempotencyKey !== options.idempotencyKey || existing.adapterPlanHash !== planHashes(plan).adapter) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Cursor operation id already exists with different idempotency data.");
      }
      return existing.operation;
    }
    const existingId = idempotencyKeys.get(options.idempotencyKey);
    if (existingId) {
      const idempotent = operations.get(existingId);
      if (!idempotent || idempotent.adapterPlanHash !== planHashes(plan).adapter) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Cursor idempotency key was reused with a different plan hash.");
      }
      return idempotent.operation;
    }
    const now = new Date().toISOString();
    const operation: WriteOperation = {
      operationId: options.operationId,
      journalToken: `cursor-readonly:${options.operationId}:${randomUUID()}`,
      state: "STAGED",
      target: plan.target,
      createdAt: now,
    };
    operations.set(options.operationId, {
      operation,
      plan,
      adapterPlanHash: planHashes(plan).adapter,
      idempotencyKey: options.idempotencyKey,
      updatedAt: now,
    });
    idempotencyKeys.set(options.idempotencyKey, options.operationId);
    return operation;
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    throwIfAborted(operationSignal(ctx, options?.signal));
    const stored = operations.get(operation.operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Cursor staged operation was not found", { details: { operationId: operation.operationId } });
    if (options?.planHash) assertPlanHash(stored.plan, options.planHash);
    throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Cursor native commit is intentionally unsupported: the adapter is read-only and emitted a handoff plan.", {
      details: {
        operationId: operation.operationId,
        nativeWrite: false,
        planMode: stored.plan.mode,
        handoffBytes: Buffer.byteLength(String(stored.plan.extensions?.handoffContent ?? ""), "utf8"),
      },
    });
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    const checks: VerificationReport["checks"] = [];
    const degradations: Degradation[] = [];
    try {
      const read = await this.readSession(ctx, ref);
      const actualRevision = read.ir.session.source.sourceRevision?.value;
      const toolCalls = read.ir.entries.flatMap((entry) => entry.blocks).filter((block) => block.type === "tool_call").length;
      const toolResults = read.ir.entries.flatMap((entry) => entry.blocks).filter((block) => block.type === "tool_result").length;
      checks.push({ name: "source-readable", ok: true, actual: { entries: read.ir.entries.length, assets: read.ir.assets.length } });
      checks.push({ name: "target-id", ok: !ref.nativeId || read.ir.session.source.nativeId === ref.nativeId, expected: ref.nativeId, actual: read.ir.session.source.nativeId });
      checks.push({
        name: "source-revision",
        ok: !expected?.sourceRevisionHash || actualRevision === expected.sourceRevisionHash,
        expected: expected?.sourceRevisionHash,
        actual: actualRevision,
      });
      checks.push({ name: "tool-pairing", ok: toolResults <= toolCalls, expected: { toolCalls, toolResults }, actual: { toolCalls, toolResults } });
      degradations.push(...(read.degradations ?? []));
    } catch (error) {
      checks.push({ name: "source-readable", ok: false, message: error instanceof Error ? error.message : String(error) });
    }
    if (expected?.planHash) {
      checks.push({ name: "native-write-committed", ok: false, expected: expected.planHash, actual: null, message: "Cursor native writes are unsupported." });
      degradations.push(makeDegradation("target", "No Cursor native write was committed.", 1, "error", "error", "write"));
    }
    return {
      ok: checks.every((check) => check.ok),
      checks,
      degradations,
      verifiedAt: new Date().toISOString(),
      target: ref,
    };
  },

  async resumePlan(ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
    const read = await this.readSession(ctx, ref);
    return {
      mode: "handoff",
      pluginId: PLUGIN_ID,
      nativeId: ref.nativeId,
      handoff: { content: handoffMarkdown(read.ir) },
      dryRun: options?.dryRun,
      extensions: {
        nativeResume: false,
        requestedMode: options?.mode,
        reason: "Cursor native resume/write evidence is insufficient; use the handoff transcript or Cursor Developer Export/Import.",
      },
    };
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    const existed = operations.get(operation.operationId);
    operations.delete(operation.operationId);
    if (existed) idempotencyKeys.delete(existed.idempotencyKey);
    return { ok: true, operationId: operation.operationId, ...(existed ? {} : { alreadyAbsent: true }) };
  },

  async operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    const stored = operations.get(operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Cursor operation was not found", { details: { operationId } });
    return {
      operationId,
      state: "STAGED",
      progress: 0,
      message: "Handoff plan staged in memory; native commit is unsupported.",
      updatedAt: stored.updatedAt,
    };
  },

  async cancelOperation(ctx: PluginContext, operationId: string) {
    const stored = operations.get(operationId);
    operations.delete(operationId);
    if (stored) idempotencyKeys.delete(stored.idempotencyKey);
    return { ok: true, operationId };
  },

  dispose() {
    operations.clear();
    idempotencyKeys.clear();
  },
});

export default adapter;
