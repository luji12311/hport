import { randomUUID } from "node:crypto";
import {
  hashCanonical,
  type AdapterManifest,
  type BeginWriteParams,
  type HarnessDetection,
  type IR,
  type OperationStatus,
  type PlanWriteInput,
  type ReadSessionResult,
  type ResumePlan,
  type SessionPage,
  type SessionQuery,
  type SessionRef,
  type SessionSummary,
  type VerificationReport,
  type WriteOperation,
  type WritePlan,
  type WriteResult,
} from "@harnessbridge/plugin-sdk";
import { defineAdapter, PluginError, DomainCode, type HarnessAdapter, type PluginContext } from "@harnessbridge/plugin-sdk";

export const mockManifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.adapter.mock",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "Mock Harness", en: "Mock Harness" },
  description: { "zh-CN": "用于协议与迁移链路测试的内存适配器", en: "In-memory adapter for protocol and migration tests" },
  publisher: { id: "harnessbridge", name: "HarnessBridge" },
  entrypoints: {
    windows: ["node", "dist/cli.js"],
    linux: ["node", "dist/cli.js"],
    macos: ["node", "dist/cli.js"],
  },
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
    "images.reference",
    "artifacts",
    "timestamps.message",
    "usage.tokens",
    "compaction",
    "lineage",
    "handoff.markdown",
    "handoff.prompt",
    "atomic_write",
    "source_fingerprint",
  ],
  permissions: ["session.discover", "session.read", "session.write", "asset.read", "asset.write", "fs.read", "fs.write"],
  limits: {
    maxRpcFrameBytes: 8 * 1024 * 1024,
    maxSessionBytes: 64 * 1024 * 1024,
    maxAssetBytes: 16 * 1024 * 1024,
    maxAssetsPerSession: 100,
    maxEntriesPerRead: 10_000,
    operationTimeoutMs: 30_000,
    maxConcurrentOperations: 4,
  },
  compatibility: { core: ">=0.1.0", harnessVersions: [">=1.0.0"], testedHarnessVersions: ["1.0.0"] },
  handoff: { markdown: true, prompt: true, referenceFile: true, maxInlineBytes: 32 * 1024 },
  extensions: { projects: "flat", accounts: "single", lineage: "fork", incrementalWrite: "replace" },
};

const sourceRoot = {
  namespace: "windows" as const,
  absolutePath: "C:\\Users\\mock\\AppData\\Roaming\\MockHarness\\sessions",
  original: "%APPDATA%\\MockHarness\\sessions",
  normalized: "C:\\Users\\mock\\AppData\\Roaming\\MockHarness\\sessions",
  exists: true,
  resolution: "normalized" as const,
};

const cwd = {
  namespace: "windows" as const,
  absolutePath: "C:\\workspace\\harness-bridge",
  original: "C:\\workspace\\harness-bridge",
  normalized: "c:\\workspace\\harness-bridge",
  exists: true,
  resolution: "native" as const,
};

const createdAt = "2026-11-29T09:00:00.000Z";
const updatedAt = "2026-11-29T10:00:00.000Z";

function projectRef(name: string, key: string) {
  return {
    stableProjectKey: key,
    sourceInstanceId: "mock-local",
    projectId: key,
    name,
    rootPath: cwd,
    observedPaths: [cwd],
    status: "active" as const,
    confidence: 1,
    matchEvidence: ["fixture"],
  };
}

function entry(id: string, seq: number, role: "user" | "assistant" | "system", blocks: IR["entries"][number]["blocks"], extra: Partial<IR["entries"][number]> = {}): IR["entries"][number] {
  return { id, seq, role, blocks, createdAt, ...extra };
}

function makeSession(
  nativeId: string,
  title: string,
  entries: IR["entries"],
  options: { assets?: IR["assets"]; checkpoints?: IR["checkpoints"]; degradations?: IR["degradations"]; project?: string; lineage?: IR["session"]["lineage"]; handoff?: IR["handoff"] } = {},
): IR {
  const ir: IR = {
    irVersion: "1.0",
    session: {
      id: nativeId,
      source: {
        sourceInstanceId: "mock-local",
        pluginId: mockManifest.id,
        pluginVersion: mockManifest.version,
        harnessId: "mock-harness",
        nativeId,
        nativeVersion: "1.0.0",
        accountId: "local",
        locator: { kind: "memory", nativeId },
        sourceRoot,
        pathNamespace: "windows",
        fingerprint: { algorithm: "sha256", value: hashCanonical({ nativeId, title, entries }) },
      },
      title,
      createdAt,
      updatedAt,
      sessionKind: options.lineage?.relation === "spawn" ? "subagent" : options.lineage ? "fork" : "main",
      lifecycle: "active",
      sourcePresence: "present",
      cwd,
      projectRef: projectRef(options.project ?? "HarnessBridge", `project-${(options.project ?? "HarnessBridge").toLowerCase()}`),
      model: "mock-model",
      lineage: options.lineage,
      metadata: { fixture: true },
    },
    entries,
    assets: options.assets ?? [],
    checkpoints: options.checkpoints,
    degradations: options.degradations ?? [],
    handoff: options.handoff,
  };
  ir.session.source.fingerprint = { algorithm: "sha256", value: hashCanonical(ir) };
  return ir;
}

const inlineText = "Mock artifact: migration checklist\n- preserve tool calls\n- verify hashes\n";
const inlineBytes = Buffer.from(inlineText, "utf8");

export const mockSessions: IR[] = [
  makeSession("mock-001", "欢迎使用 HarnessBridge", [
    entry("mock-001-e0", 0, "system", [{ type: "text", text: "你是一个本地迁移测试助手。" }]),
    entry("mock-001-e1", 1, "user", [{ type: "text", text: "你好，介绍一下自己。" }]),
    entry("mock-001-e2", 2, "assistant", [{ type: "text", text: "你好！我可以帮助你验证对话发现、读取、迁移与恢复。" }]),
  ]),
  makeSession("mock-002", "工具调用与结果", [
    entry("mock-002-e0", 0, "user", [{ type: "text", text: "请计算 19 * 23。" }]),
    entry("mock-002-e1", 1, "assistant", [{ type: "tool_call", id: "call-437", name: "calculator", arguments: { expression: "19*23" } }]),
    entry("mock-002-e2", 2, "assistant", [{ type: "tool_result", toolCallId: "call-437", content: [{ type: "text", text: "437" }], isError: false }]),
    entry("mock-002-e3", 3, "assistant", [{ type: "text", text: "结果是 437。" }]),
  ], { project: "Calculations" }),
  makeSession("mock-003", "明文推理", [
    entry("mock-003-e0", 0, "user", [{ type: "text", text: "逐步解释为什么需要幂等键。" }]),
    entry("mock-003-e1", 1, "assistant", [
      { type: "reasoning", text: "先识别重复写入风险，再用稳定来源身份和计划哈希消除重复。", visibility: "plaintext" },
      { type: "text", text: "幂等键让重试复用同一次迁移，避免生成重复对话。" },
    ]),
  ]),
  makeSession("mock-004", "不透明推理", [
    entry("mock-004-e0", 0, "user", [{ type: "text", text: "保留一段供应商推理。" }]),
    entry("mock-004-e1", 1, "assistant", [
      { type: "reasoning", encrypted: "opaque-reasoning-payload", visibility: "opaque" },
      { type: "text", text: "推理正文已按原格式保留为不透明数据。" },
    ]),
  ], {
    degradations: [{ id: "deg-opaque", capability: "reasoning.opaque", strategy: "lossless", count: 1, severity: "info", path: "$.entries[1].blocks[0]", message: "opaque reasoning preserved" }],
  }),
  makeSession("mock-005", "图片引用", [
    entry("mock-005-e0", 0, "user", [{ type: "text", text: "迁移这张架构图。" }, { type: "image", assetId: "asset-architecture", name: "architecture.png", altText: "HarnessBridge architecture" }]),
  ], {
    assets: [{ id: "asset-architecture", kind: "image", name: "architecture.png", mediaType: "image/png", size: 1024, sha256: "a".repeat(64), storage: { mode: "reference", reference: { assetId: "asset-architecture", gatewayId: "mock-gateway" } } }],
  }),
  makeSession("mock-006", "内联 Artifact", [
    entry("mock-006-e0", 0, "user", [{ type: "text", text: "把检查清单一起迁过去。" }, { type: "artifact", assetId: "asset-checklist", name: "checklist.txt", role: "attachment" }]),
  ], {
    assets: [{ id: "asset-checklist", kind: "artifact", name: "checklist.txt", mediaType: "text/plain", size: inlineBytes.byteLength, sha256: hashCanonical(inlineText), storage: { mode: "inline", inlineBase64: inlineBytes.toString("base64") } }],
  }),
  makeSession("mock-007", "压缩检查点", [
    entry("mock-007-e0", 0, "user", [{ type: "text", text: "早期讨论内容。" }], { shadowedByCheckpointId: "checkpoint-1" }),
    entry("mock-007-e1", 1, "assistant", [{ type: "text", text: "早期结论。" }], { shadowedByCheckpointId: "checkpoint-1" }),
    entry("mock-007-e2", 2, "system", [{ type: "text", text: "上下文已压缩。" }]),
    entry("mock-007-e3", 3, "user", [{ type: "text", text: "继续下一步。" }]),
  ], {
    checkpoints: [{ id: "checkpoint-1", summary: "已完成需求确认，接下来实现协议。", coversEntryIds: ["mock-007-e0", "mock-007-e1"], createdAt, model: "mock-model" }],
  }),
  makeSession("mock-008", "未知块与分支", [
    entry("mock-008-e0", 0, "user", [{ type: "text", text: "保留供应商扩展。" }]),
    entry("mock-008-e1", 1, "assistant", [{ type: "unknown", originalType: "vendor.interactive-card", data: { title: "Choose", options: ["A", "B"] } }]),
    entry("mock-008-e2", 2, "assistant", [{ type: "text", text: "扩展块已保留为 unknown。" }]),
  ], {
    lineage: { parentSessionId: "mock-001", parentPluginId: mockManifest.id, relation: "fork", branchId: "branch-a" },
    degradations: [{ id: "deg-unknown", strategy: "lossless", count: 1, severity: "warning", path: "$.entries[1].blocks[0]", message: "unknown block preserved", details: { originalType: "vendor.interactive-card" } }],
    handoff: { mode: "markdown", content: "# Handoff\nContinue from the preserved unknown block." },
  }),
];

interface StoredWrite {
  operation: WriteOperation;
  plan: WritePlan;
  planHash: string;
  idempotencyKey: string;
  ir?: IR;
}

export function createMockAdapter(): HarnessAdapter {
  const sessions = new Map(mockSessions.map((ir) => [ir.session.source.nativeId, structuredClone(ir)]));
  const writes = new Map<string, StoredWrite>();
  const idempotency = new Map<string, string>();

  function summary(ir: IR): SessionSummary {
    return {
      id: ir.session.id,
      nativeId: ir.session.source.nativeId,
      title: ir.session.title,
      projectRef: ir.session.projectRef ? { stableProjectKey: ir.session.projectRef.stableProjectKey, name: ir.session.projectRef.name } : undefined,
      createdAt: ir.session.createdAt,
      updatedAt: ir.session.updatedAt,
      messageCount: ir.entries.length,
      model: ir.session.model,
      lifecycle: ir.session.lifecycle,
      sourcePresence: ir.session.sourcePresence,
      sessionKind: ir.session.sessionKind,
      metadata: { sessionKey: hashCanonical([ir.session.source.sourceInstanceId, ir.session.source.accountId, ir.session.source.harnessId, ir.session.source.nativeId]) },
    };
  }

  function requireSession(ref: SessionRef): IR {
    const nativeId = ref.nativeId ?? ref.path?.absolutePath.split(/[\\/]/).pop();
    const ir = nativeId ? sessions.get(nativeId) : undefined;
    if (!ir) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `session ${nativeId ?? "(missing native id)"} was not found`);
    return ir;
  }

  return defineAdapter({
    manifest: mockManifest,

    async detect(): Promise<HarnessDetection> {
      return { installed: true, healthy: true, harnessId: "mock-harness", version: "1.0.0", executable: "mock-harness", storageRoots: [sourceRoot], accounts: [{ id: "local", name: "Local" }] };
    },

    async listSessions(_ctx: PluginContext, query: SessionQuery = {}): Promise<SessionPage> {
      let items = [...sessions.values()].map(summary);
      if (query.search) {
        const search = query.search.toLowerCase();
        items = items.filter((item) => `${item.title ?? ""} ${item.nativeId}`.toLowerCase().includes(search));
      }
      if (query.projectId) items = items.filter((item) => item.projectRef?.stableProjectKey === query.projectId);
      if (!query.includeSubagents) items = items.filter((item) => item.sessionKind !== "subagent");
      items.sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));
      const offset = query.cursor ? Number(query.cursor) : 0;
      const limit = query.limit ?? 50;
      const page = items.slice(offset, offset + limit);
      const next = offset + limit;
      return { sessions: page, nextCursor: next < items.length ? String(next) : null, snapshotId: "mock-snapshot-1", total: items.length };
    },

    async readSession(_ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
      return { ir: structuredClone(requireSession(ref)), degradations: [] };
    },

    async planWrite(_ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
      const ir = input.ir as IR;
      const losses = ir.degradations.map((degradation) => ({
        path: degradation.path,
        field: degradation.capability ?? "unknown",
        status: degradation.strategy === "lossless" ? ("preserved" as const) : ("degraded" as const),
        reason: degradation.message,
        sourceCapability: degradation.capability as never,
      }));
      return {
        id: randomUUID(),
        mode: "native",
        source: { pluginId: ir.session.source.pluginId, instanceId: ir.session.source.sourceInstanceId, accountId: ir.session.source.accountId, nativeId: ir.session.source.nativeId },
        target: input.target,
        losses,
        requiredCapabilities: ["write", "verify", "atomic_write"],
        assetRequirements: ir.assets.map((asset) => ({ assetId: asset.id, sha256: asset.sha256, size: asset.size })),
        estimatedBytes: Buffer.byteLength(JSON.stringify(ir)),
        dryRun: input.options?.dryRun ?? false,
        extensions: {
          targetMode: input.options?.targetMode,
          targetProjectId: input.options?.targetProjectId,
          targetPath: input.options?.targetPath,
        },
      };
    },

    async beginWrite(_ctx: PluginContext, plan: WritePlan, options: { operationId: string; idempotencyKey: string; planHash: string }): Promise<WriteOperation> {
      const existingId = idempotency.get(options.idempotencyKey);
      if (existingId) {
        const existing = writes.get(existingId)!;
        if (existing.planHash !== options.planHash) {
          throw new PluginError(DomainCode.TARGET_WRITE_CONFLICT, "idempotency key was reused with a different plan hash");
        }
        return structuredClone(existing.operation);
      }
      const operation: WriteOperation = {
        operationId: options.operationId,
        journalToken: randomUUID(),
        state: "STAGED",
        target: { ...plan.target, nativeId: `mock-import-${options.planHash.slice(0, 12)}` },
        createdAt: new Date().toISOString(),
      };
      writes.set(options.operationId, {
        operation,
        plan,
        planHash: options.planHash,
        idempotencyKey: options.idempotencyKey,
        ...(plan.extensions?.ir ? { ir: structuredClone(plan.extensions.ir as IR) } : {}),
      });
      idempotency.set(options.idempotencyKey, options.operationId);
      return structuredClone(operation);
    },

    async commitWrite(_ctx: PluginContext, operation: WriteOperation, options?: { planHash?: string }): Promise<WriteResult> {
      const stored = writes.get(operation.operationId);
      if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `operation ${operation.operationId} was not found`);
      if (options?.planHash && options.planHash !== stored.planHash) {
        throw new PluginError(DomainCode.SOURCE_CHANGED, "plan hash changed before commit", { details: { expected: stored.planHash, actual: options.planHash } });
      }
      if (!stored.ir) {
        const source = mockSessions.find((ir) => ir.session.source.nativeId === stored.plan.source.nativeId);
        if (!source) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, "source session is unavailable in mock storage");
        stored.ir = structuredClone(source);
      }
      const target = stored.operation.target ?? stored.plan.target;
      const nativeId = target.nativeId!;
      const imported = structuredClone(stored.ir);
      imported.session.id = nativeId;
      imported.session.source.nativeId = nativeId;
      imported.session.title = `${imported.session.title ?? "Imported"} (imported)`;
      sessions.set(nativeId, imported);
      stored.operation = { ...stored.operation, state: "READY", target };
      return { operationId: operation.operationId, state: "WRITTEN", target, manifestId: `manifest-${operation.operationId}`, committedAt: new Date().toISOString() };
    },

    async verifySession(_ctx: PluginContext, ref: SessionRef): Promise<VerificationReport> {
      let ir: IR;
      try {
        ir = requireSession(ref);
      } catch (error) {
        return { ok: false, checks: [{ name: "session.exists", ok: false, message: (error as Error).message }], degradations: [], verifiedAt: new Date().toISOString(), target: ref };
      }
      const checks = [
        { name: "session.exists", ok: true },
        { name: "entries.continuous", ok: ir.entries.every((item, index) => item.seq === index) },
        { name: "source.fingerprint", ok: Boolean(ir.session.source.fingerprint) },
      ];
      return { ok: checks.every((check) => check.ok), checks, degradations: ir.degradations, verifiedAt: new Date().toISOString(), target: ref };
    },

    async resumePlan(_ctx: PluginContext, ref: SessionRef, options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
      const ir = requireSession(ref);
      if ((options?.mode ?? "native") === "handoff") {
        return { mode: "handoff", pluginId: mockManifest.id, nativeId: ir.session.source.nativeId, handoff: { content: ir.handoff?.content ?? `Continue: ${ir.session.title ?? ir.session.source.nativeId}` }, dryRun: options?.dryRun };
      }
      return { mode: "native", pluginId: mockManifest.id, nativeId: ir.session.source.nativeId, command: { executableId: "mock-harness", argv: ["resume", ir.session.source.nativeId] }, dryRun: options?.dryRun };
    },

    async rollbackWrite(_ctx: PluginContext, operation: WriteOperation) {
      const stored = writes.get(operation.operationId);
      const nativeId = stored?.operation.target?.nativeId;
      if (nativeId) sessions.delete(nativeId);
      if (stored) stored.operation = { ...stored.operation, state: "CANCELLED" };
      return { ok: true, operationId: operation.operationId };
    },

    async operationStatus(_ctx: PluginContext, operationId: string): Promise<OperationStatus> {
      const stored = writes.get(operationId);
      if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `operation ${operationId} was not found`);
      const state = stored.operation.state === "READY" ? "COMMITTED" : stored.operation.state;
      return { operationId, state, message: "mock operation", updatedAt: new Date().toISOString(), result: stored.operation };
    },

    async cancelOperation(_ctx: PluginContext, operationId: string) {
      const stored = writes.get(operationId);
      if (!stored) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `operation ${operationId} was not found`);
      stored.operation = { ...stored.operation, state: "CANCELLED" };
      return { ok: true, operationId };
    },
  });
}

export const mockAdapter = createMockAdapter();
export default mockAdapter;
