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
  makeDegradation,
  operationSignal,
  readSourceFile,
  sha256Bytes,
  throwIfAborted,
  toPathRef,
} from "./common.js";
import { discoverSessionFiles, resolveQwenRoot, resolveSessionFile } from "./discovery.js";
import { parseQwenSession, type ParsedQwenSession } from "./parser.js";

export const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.plugin.qwen-code",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Qwen Code 只读会话", en: "Qwen Code Read-only Sessions" },
  description: {
    "zh-CN": "发现并读取 Qwen Code 官方 JSONL 会话；原生写入缺少 UI/RPC oracle，提供明确只读与 handoff 降级",
    en: "Discover and read official Qwen Code JSONL sessions with explicit read-only and handoff degradation where native write oracles are unavailable",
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
    "images.inline",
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
    harnessVersions: [">=0.1.0"],
    testedHarnessVersions: ["0.29.1", "1.0.0-preview"],
  },
  handoff: { markdown: true, prompt: true, referenceFile: false, maxInlineBytes: 32_768 },
  extensions: {
    storageRoots: ["~/.qwen", "$QWEN_HOME", "$QWEN_RUNTIME_DIR", "$QWEN_CONFIG_DIR", "$QWEN_CLI_HOME"],
    format: ["qwen-code-chat-jsonl-v1", "qwen-code-transcript-jsonl-v1"],
    nativeWrite: "unsupported",
    readOnly: true,
    official: {
      repository: "https://github.com/QwenLM/qwen-code",
      commit: "fa32a726f0e94d01f68460358e2805f3bedb14fc",
      package: "@qwen-code/qwen-code",
      documentation: "https://qwenlm.github.io/qwen-code-docs/en/users/overview",
    },
    parserProfiles: [
      { id: "qwen-code-chat-v1", version: 1, verification: "official-source-verified", layout: "projects/<sanitized-cwd>/chats/<session-id>.jsonl (0.29.1)" },
      { id: "qwen-code-transcript-v1", version: 1, verification: "official-source-verified", layout: "projects/<sanitized-cwd>/<session-id>.jsonl (1.0 Preview and experimental harness)" },
    ],
    runtime: {
      env: ["QWEN_RUNTIME_DIR", "QWEN_HOME", "QWEN_CONFIG_DIR", "QWEN_CLI_HOME", "QWEN_CONFIG_DIR_NAME", "HOME", "USERPROFILE"],
      fs: { read: ["~/.qwen", "$QWEN_HOME", "$QWEN_RUNTIME_DIR", "$QWEN_CONFIG_DIR", "$QWEN_CLI_HOME"] },
    },
  },
};

ManifestSchema.parse(manifest);

const PLUGIN_ID = manifest.id;
const operations = new Map<string, { operation: WriteOperation; plan: WritePlan; updatedAt: string; idempotencyKey: string }>();

function sessionRefFromIR(ir: IR): SessionRef {
  const locator = ir.session.source.locator;
  return {
    pluginId: ir.session.source.pluginId,
    instanceId: ir.session.source.sourceInstanceId,
    nativeId: ir.session.source.nativeId,
    projectId: ir.session.projectRef?.projectId ?? ir.session.projectRef?.stableProjectKey,
    path: typeof locator.filePath === "string" ? toPathRef(locator.filePath) : ir.session.source.sourceRoot,
    metadata: {
      root: ir.extensions?.root,
      cwd: ir.extensions?.cwd,
      parserProfile: ir.extensions?.parserProfile,
    },
  };
}

function summaryFromParsed(parsed: ParsedQwenSession, filePath: string, root: string): SessionSummary {
  const projectKey = String(parsed.extensions.projectBucket ?? parsed.cwd ?? parsed.nativeId);
  return {
    id: `qwen-code:${parsed.nativeId}`,
    nativeId: parsed.nativeId,
    title: parsed.title,
    projectRef: {
      stableProjectKey: `qwen-code:${projectKey}`,
      ...(parsed.cwd ? { name: path.basename(parsed.cwd) } : {}),
    },
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    messageCount: parsed.entries.length,
    model: parsed.model,
    lifecycle: parsed.lifecycle,
    sourcePresence: "present",
    sessionKind: parsed.sessionKind,
    path: { ...toPathRef(filePath), exists: true, resolution: "realpath" },
    metadata: {
      root: toPathRef(root),
      cwd: parsed.cwd,
      projectBucket: parsed.extensions.projectBucket,
      parserProfile: parsed.profile,
      rawRecordCount: parsed.rawRecordCount,
      activeRecordCount: parsed.activeRecordCount,
    },
  };
}

function buildIR(parsed: ParsedQwenSession, filePath: string, root: string, bytes: Buffer, mtimeMs: number): IR {
  const hash = sha256Bytes(bytes);
  const cwd = parsed.cwd ? toPathRef(parsed.cwd) : undefined;
  const projectKey = String(parsed.extensions.projectBucket ?? parsed.cwd ?? parsed.nativeId);
  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: parsed.nativeId,
      source: {
        sourceInstanceId: "local",
        pluginId: PLUGIN_ID,
        pluginVersion: manifest.version,
        harnessId: "qwen-code",
        nativeId: parsed.nativeId,
        nativeVersion: typeof parsed.metadata.version === "string" ? parsed.metadata.version : undefined,
        locator: { filePath, root, sessionId: parsed.nativeId, parserProfile: parsed.profile },
        sourceRoot: toPathRef(root),
        pathNamespace: toPathRef(root).namespace,
        sourceRevision: {
          algorithm: "sha256",
          value: hash,
          strategy: "content",
          size: bytes.length,
          mtime: mtimeMs,
          eventCount: parsed.rawRecordCount,
          computedAt: new Date().toISOString(),
        },
        fingerprint: { algorithm: "sha256", value: hash, strategy: "content" },
      },
      title: parsed.title,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      sessionKind: parsed.sessionKind,
      lifecycle: parsed.lifecycle,
      sourcePresence: "present",
      cwd,
      cwdHistory: cwd ? [cwd] : [],
      projectRef: {
        stableProjectKey: `qwen-code:${projectKey}`,
        sourceInstanceId: "local",
        projectId: typeof parsed.extensions.projectBucket === "string" ? parsed.extensions.projectBucket : undefined,
        name: parsed.cwd ? path.basename(parsed.cwd) : undefined,
        rootPath: cwd,
        observedPaths: cwd ? [cwd] : [],
        status: parsed.lifecycle === "archived" ? "archived" : "active",
        confidence: parsed.cwd ? 0.95 : 0.6,
        matchEvidence: parsed.cwd ? ["transcript.cwd", "project-bucket"] : ["project-bucket"],
      },
      model: parsed.model,
      lineage: parsed.lineage,
      metadata: { ...parsed.metadata, parserProfile: parsed.profile },
    },
    entries: parsed.entries,
    assets: parsed.assets,
    degradations: parsed.degradations,
    extensions: {
      ...parsed.extensions,
      root: toPathRef(root),
      cwd,
      filePath: toPathRef(filePath),
    },
  };
  return IRSchema.parse(ir);
}

async function loadParsed(ctx: PluginContext, ref: SessionRef, query?: SessionQuery) {
  const resolved = await resolveSessionFile(ctx, ref, query);
  const source = await readSourceFile(resolved.filePath, manifest.limits.maxSessionBytes, operationSignal(ctx));
  const parsed = await parseQwenSession(resolved.filePath, resolved.root.root, source.bytes, Number(source.stat.mtimeMs));
  return { ...resolved, source, parsed };
}

export const adapter = defineAdapter({
  manifest,

  async detect(ctx: PluginContext): Promise<HarnessDetection> {
    const root = await resolveQwenRoot(ctx);
    const limitations = [
      "Qwen Code native write is unavailable; planWrite produces a handoff-only plan.",
      "Native resume remains handoff-only until a real UI/RPC oracle proves injected history visibility and restart persistence.",
    ];
    if (root.customOutsideDefault) {
      limitations.push(`Qwen Code runtime root resolves outside ~/.qwen (${root.source}); the packaged runtime must grant read access to ${root.root}.`);
    }
    return {
      installed: root.exists,
      healthy: root.exists,
      harnessId: "qwen-code",
      executable: "qwen",
      storageRoots: [toPathRef(root.root)],
      limitations,
      metadata: {
        readOnly: true,
        nativeWrite: false,
        root: toPathRef(root.root),
        rootSource: root.source,
        parserProfiles: ["qwen-code-chat-v1", "qwen-code-transcript-v1"],
      },
    };
  },

  async listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    const { root, files } = await discoverSessionFiles(ctx, query);
    const summaries: SessionSummary[] = [];
    for (const filePath of files) {
      try {
        const source = await readSourceFile(filePath, manifest.limits.maxSessionBytes, operationSignal(ctx));
        const parsed = await parseQwenSession(filePath, root.root, source.bytes, Number(source.stat.mtimeMs));
        if (parsed.lifecycle === "archived" && query?.includeArchived !== true) continue;
        const summary = summaryFromParsed(parsed, filePath, root.root);
        if (query?.search) {
          const needle = query.search.toLowerCase();
          const haystack = `${summary.title ?? ""} ${summary.nativeId} ${parsed.entries.map((entry) => entry.blocks.map((block) => block.type === "text" ? block.text : block.type === "reasoning" ? block.text ?? "" : "").join(" ")).join(" ")}`.toLowerCase();
          if (!haystack.includes(needle)) continue;
        }
        if (query?.projectId && summary.projectRef?.stableProjectKey !== query.projectId && summary.metadata?.projectBucket !== query.projectId) continue;
        if (query?.since && Date.parse(summary.updatedAt ?? summary.createdAt) < Date.parse(query.since)) continue;
        if (query?.until && Date.parse(summary.updatedAt ?? summary.createdAt) > Date.parse(query.until)) continue;
        summaries.push(summary);
      } catch (error) {
        if (error instanceof PluginError && error.domainCode === DomainCode.OPERATION_CANCELLED) throw error;
        ctx.log?.warn("qwen-code.list.skip", { filePath, error: error instanceof Error ? error.message : String(error) });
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
    const { filePath, root, source, parsed } = await loadParsed(ctx, ref);
    const ir = buildIR(parsed, filePath, root.root, source.bytes, Number(source.stat.mtimeMs));
    ctx.log?.debug("qwen-code.read", {
      nativeId: parsed.nativeId,
      profile: parsed.profile,
      entries: ir.entries.length,
      assets: ir.assets.length,
      degradations: ir.degradations.length,
    });
    return { ir, degradations: ir.degradations, extensions: ir.extensions };
  },

  async planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    throwIfAborted(operationSignal(ctx));
    const ir = IRSchema.parse(input.ir);
    const content = handoffMarkdown(ir);
    const planHash = hashCanonical({ ir: hashCanonical(ir), target: input.target, content: hashCanonical(content) });
    const degradations = [makeDegradation(
      "target",
      "Qwen Code native write is unavailable. This plan carries a handoff transcript only and performs no native JSONL or sidecar mutation.",
      1,
      "error",
      "error",
      "write",
      { nativeWrite: false, recommendedMode: "handoff" },
    )];
    return {
      id: `plan-${randomUUID()}`,
      mode: "handoff",
      source: sessionRefFromIR(ir),
      target: { ...input.target, pluginId: PLUGIN_ID },
      losses: [{ path: "$.session", field: "nativeStorage", status: "omitted", reason: "No verified Qwen Code native write UI/RPC oracle is available." }],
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
    throwIfAborted(operationSignal(ctx, options.signal));
    const expected = String(plan.extensions?.planHash ?? "");
    if (!expected || expected !== options.planHash) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "Qwen Code write plan hash mismatch", { details: { expected, actual: options.planHash } });
    }
    if (plan.mode !== "handoff" || plan.extensions?.nativeWrite !== false) {
      throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Qwen Code plugin only stages handoff plans; native writes are unavailable.");
    }
    const existing = operations.get(options.operationId);
    if (existing) {
      if (existing.plan.extensions?.planHash !== options.planHash) {
        throw new PluginError(DomainCode.SOURCE_CHANGED, "Qwen Code operation id was reused with a different plan hash");
      }
      if (existing.idempotencyKey !== options.idempotencyKey) {
        throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "Qwen Code operation id was reused with a different idempotency key");
      }
      return existing.operation;
    }
    const now = new Date().toISOString();
    const operation: WriteOperation = {
      operationId: options.operationId,
      journalToken: `qwen-code-readonly:${options.operationId}:${randomUUID()}`,
      state: "STAGED",
      target: plan.target,
      createdAt: now,
    };
    operations.set(operation.operationId, { operation, plan, updatedAt: now, idempotencyKey: options.idempotencyKey });
    return operation;
  },

  async commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    const stored = operations.get(operation.operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Qwen Code staged operation was not found", { details: { operationId: operation.operationId } });
    const expected = String(stored.plan.extensions?.planHash ?? "");
    if (options?.planHash && options.planHash !== expected) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "Qwen Code write plan hash mismatch", { details: { expected, actual: options.planHash } });
    }
    throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "Qwen Code native commit is intentionally unavailable: the adapter is read-only and emitted a handoff plan.", {
      details: { operationId: operation.operationId, nativeWrite: false, planMode: stored.plan.mode },
    });
  },

  async verifySession(ctx: PluginContext, ref: SessionRef, expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    const checks: VerificationReport["checks"] = [];
    const degradations: Degradation[] = [];
    try {
      const read = await this.readSession(ctx, ref);
      checks.push({ name: "source-readable", ok: true, actual: { entries: read.ir.entries.length, assets: read.ir.assets.length, profile: read.ir.extensions?.parserProfile } });
      const actualRevision = read.ir.session.source.sourceRevision?.value;
      checks.push({
        name: "source-revision",
        ok: !expected?.sourceRevisionHash || actualRevision === expected.sourceRevisionHash,
        expected: expected?.sourceRevisionHash,
        actual: actualRevision,
      });
      checks.push({
        name: "native-id",
        ok: !ref.nativeId || read.ir.session.source.nativeId === ref.nativeId,
        expected: ref.nativeId,
        actual: read.ir.session.source.nativeId,
      });
      degradations.push(...(read.degradations ?? []));
    } catch (error) {
      checks.push({ name: "source-readable", ok: false, message: error instanceof Error ? error.message : String(error) });
    }
    if (expected?.planHash) {
      checks.push({ name: "native-write-committed", ok: false, expected: expected.planHash, actual: null, message: "Qwen Code native writes are unavailable." });
      degradations.push(makeDegradation("target", "No Qwen Code native write was committed.", 1, "error", "error", "write"));
    }
    return { ok: checks.every((check) => check.ok), checks, degradations, verifiedAt: new Date().toISOString(), target: ref };
  },

  async rollbackWrite(ctx: PluginContext, operation: WriteOperation) {
    const existed = operations.delete(operation.operationId);
    return { ok: true, operationId: operation.operationId, ...(existed ? {} : { alreadyAbsent: true }) };
  },

  async operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    const stored = operations.get(operationId);
    if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "Qwen Code operation was not found", { details: { operationId } });
    return { operationId, state: "STAGED", progress: 0, message: "Handoff plan staged in memory; native commit is unavailable.", updatedAt: stored.updatedAt };
  },

  async cancelOperation(ctx: PluginContext, operationId: string) {
    operations.delete(operationId);
    return { ok: true, operationId };
  },

  async resumePlan(ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
    const read = await this.readSession(ctx, ref);
    return {
      mode: "handoff",
      pluginId: PLUGIN_ID,
      nativeId: read.ir.session.source.nativeId,
      handoff: { content: handoffMarkdown(read.ir) },
      dryRun: options?.dryRun,
      extensions: {
        nativeResume: false,
        nativeWrite: false,
        reason: "Qwen Code native resume/write evidence is insufficient; use the handoff transcript.",
      },
    };
  },

  dispose() {
    operations.clear();
  },
});

export default adapter;
