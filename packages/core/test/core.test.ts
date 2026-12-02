import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createHarnessBridge, MemoryStore, SqliteStore, JobQueue, AuditLog, BackupManager } from "../src/index.js";
import { createMockAdapter, mockManifest } from "../../adapters/mock/src/index.js";

describe("HarnessBridge core", () => {
  it("plans, applies, verifies, resumes and rolls back a native transfer", async () => {
    const bridge = createHarnessBridge({ adapters: [createMockAdapter()] });
    try {
      expect(await bridge.discover(mockManifest.id)).toHaveLength(1);
      expect(await bridge.listSessions(mockManifest.id)).toHaveLength(8);
      const ir = await bridge.readSession(mockManifest.id, "mock-002");
      expect(ir.entries).toHaveLength(4);

      const plan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-002" },
        target: { pluginId: mockManifest.id, projectId: "project-calculations" },
        mode: "native",
      });
      expect(plan.stableTransferKey).toMatch(/^[a-f0-9]{64}$/);
      expect(plan.planHashVersion).toBe("2");
      const operation = await bridge.applyTransfer(plan, { wait: true });
      expect(operation.state).toBe("COMPLETED");
      expect((await bridge.verify(operation.operationId)).ok).toBe(true);
      expect((await bridge.resume(operation.operationId, { mode: "native" })).command?.argv).toContain(operation.target?.nativeId);
      await expect(bridge.cancel(operation.operationId)).rejects.toMatchObject({ domainCode: "TARGET_WRITE_CONFLICT" });
      expect((await bridge.getStatus(operation.operationId)).state).toBe("COMPLETED");
      expect((await bridge.rollback(operation.operationId)).state).toBe("ROLLED_BACK");
      expect((await bridge.rollback(operation.operationId)).state).toBe("ROLLED_BACK");
    } finally {
      await bridge.close();
    }
  });

  it("uses the planned snapshot when an active source changes after planning", async () => {
    const adapter = createMockAdapter();
    const originalReadSession = adapter.readSession.bind(adapter);
    let reads = 0;
    adapter.readSession = async (ctx, ref) => {
      reads += 1;
      const result = await originalReadSession(ctx, ref);
      if (reads > 1) {
        const firstText = result.ir.entries.find((entry) => entry.role === "user")?.blocks.find((block) => block.type === "text");
        if (firstText?.type === "text") firstText.text += " changed-after-plan";
        result.ir.session.updatedAt = new Date().toISOString();
      }
      return result;
    };
    const bridge = createHarnessBridge({ adapters: [adapter] });
    try {
      const plan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-002" },
        target: { pluginId: mockManifest.id, projectId: "project-calculations" },
        mode: "native",
      });
      const operation = await bridge.applyTransfer(plan, { wait: true });
      expect(operation.state).toBe("COMPLETED");
      expect(reads).toBeGreaterThan(1);
    } finally {
      await bridge.close();
    }
  });

  it("persists conversation rename and lifecycle overrides", async () => {
    const adapter = createMockAdapter();
    const bridge = createHarnessBridge({ adapters: [adapter] });
    try {
      const page = await bridge.listSessions(adapter.manifest.id);
      const conversationId = `${adapter.manifest.id}:${page[0].nativeId}`;
      await bridge.renameConversation(conversationId, "自定义标题");
      await bridge.setConversationLifecycle(conversationId, "archived");
      await bridge.setConversationLifecycle(conversationId, "deleted");
      const deleted = await bridge.getSessionOverride(conversationId);
      expect(deleted).toMatchObject({ titleOverride: "自定义标题", lifecycle: "deleted", previousLifecycle: "archived" });
      await bridge.setConversationLifecycle(conversationId, "active");
      expect(await bridge.getSessionOverride(conversationId)).toMatchObject({ lifecycle: "active", previousLifecycle: "archived" });
    } finally {
      await bridge.close();
    }
  });

  it("carries the selected target location through planning and execution", async () => {
    const adapter = createMockAdapter();
    const planWriteInputs: Array<{ targetNativeId?: string; targetProjectId?: string; targetPath?: string; targetMode?: string }> = [];
    const originalPlanWrite = adapter.planWrite.bind(adapter);
    adapter.planWrite = async (ctx, input) => {
      planWriteInputs.push({
        targetNativeId: input.target.nativeId,
        targetProjectId: input.options?.targetProjectId,
        targetPath: input.options?.targetPath,
        targetMode: input.options?.targetMode,
      });
      return originalPlanWrite(ctx, input);
    };
    const bridge = createHarnessBridge({ adapters: [adapter] });
    try {
      const request = {
        source: { pluginId: mockManifest.id, nativeId: "mock-002" },
        target: { pluginId: mockManifest.id },
        targetNativeId: "target-new",
        targetMode: "custom-path" as const,
        targetProjectId: "project-custom",
        targetPath: "E:/workspaces/custom",
        mode: "native" as const,
      };
      const plan = await bridge.planTransfer(request);
      expect(plan.target.nativeId).toBe("target-new");
      expect(plan.target.projectId).toBe("project-custom");
      expect(plan.target.metadata).toMatchObject({
        targetMode: "custom-path",
        targetPath: "E:/workspaces/custom",
      });
      const otherPlan = await bridge.planTransfer({ ...request, targetPath: "E:/workspaces/other" });
      expect(otherPlan.stableTransferKey).not.toBe(plan.stableTransferKey);

      const operation = await bridge.applyTransfer(plan, { wait: true });
      expect(operation.state).toBe("COMPLETED");
      expect(planWriteInputs).toContainEqual({
        targetNativeId: "target-new",
        targetMode: "custom-path",
        targetProjectId: "project-custom",
        targetPath: "E:/workspaces/custom",
      });
    } finally {
      await bridge.close();
    }
  });

  it("preserves the second planWrite target and extensions through beginWrite", async () => {
    const adapter = createMockAdapter();
    const originalPlanWrite = adapter.planWrite.bind(adapter);
    const originalBeginWrite = adapter.beginWrite.bind(adapter);
    let planWriteCalls = 0;
    let begunPlan: Parameters<typeof originalBeginWrite>[1] | undefined;
    adapter.planWrite = async (ctx, input) => {
      planWriteCalls += 1;
      const planned = await originalPlanWrite(ctx, input);
      if (planWriteCalls === 1) {
        return {
          ...planned,
          target: { ...planned.target, nativeId: "planner-resolved", metadata: { ...planned.target.metadata, stage: "planner" } },
          extensions: { stage: "planner", preserved: true },
        };
      }
      return {
        ...planned,
        target: {
          ...planned.target,
          nativeId: "executor-resolved",
          projectId: "project-real",
          metadata: { ...planned.target.metadata, stage: "executor", root: "E:/real-target" },
        },
        extensions: { stage: "executor", vendorFlag: true },
      };
    };
    adapter.beginWrite = async (ctx, plan, options) => {
      begunPlan = structuredClone(plan);
      return originalBeginWrite(ctx, plan, options);
    };
    const bridge = createHarnessBridge({ adapters: [adapter] });
    try {
      const plan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-002" },
        target: { pluginId: mockManifest.id },
        mode: "native",
      });
      expect(plan.target.nativeId).toBe("planner-resolved");
      expect(plan.extensions).toMatchObject({ stage: "planner", preserved: true });

      const operation = await bridge.applyTransfer(plan, { wait: true });
      expect(operation.state).toBe("COMPLETED");
      expect(planWriteCalls).toBe(2);
      expect(begunPlan?.target).toMatchObject({
        nativeId: "executor-resolved",
        projectId: "project-real",
        metadata: { stage: "executor", root: "E:/real-target" },
      });
      expect(begunPlan?.extensions).toMatchObject({
        stage: "executor",
        vendorFlag: true,
        stableTransferKey: plan.stableTransferKey,
        policyHash: plan.policyHash,
      });
    } finally {
      await bridge.close();
    }
  });

  it("keeps a lost commit response as COMMIT_UNKNOWN until verification succeeds", async () => {
    const adapter = createMockAdapter();
    const originalCommitWrite = adapter.commitWrite.bind(adapter);
    adapter.commitWrite = async (ctx, operation, options) => {
      await originalCommitWrite(ctx, operation, options);
      throw new Error("commit response lost");
    };
    adapter.operationStatus = async () => {
      throw new Error("operation status unavailable");
    };
    const bridge = createHarnessBridge({ adapters: [adapter] });
    try {
      const plan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-002" },
        target: { pluginId: mockManifest.id, projectId: "project-commit-unknown" },
        mode: "native",
      });
      const pending = await bridge.applyTransfer(plan);
      const unknown = await bridge.waitForOperation(pending.operationId);
      expect(unknown.state).toBe("COMMIT_UNKNOWN");
      expect(unknown.journalToken).toBeTruthy();
      await expect(bridge.rollback(unknown.operationId)).rejects.toMatchObject({ domainCode: "ROLLBACK_NOT_SAFE" });
      await expect(bridge.cancel(unknown.operationId)).rejects.toMatchObject({ domainCode: "TARGET_WRITE_CONFLICT" });
      expect((await bridge.getStatus(unknown.operationId)).state).toBe("COMMIT_UNKNOWN");
      expect((await bridge.verify(unknown.operationId)).ok).toBe(true);
      expect((await bridge.getStatus(unknown.operationId)).state).toBe("COMPLETED");
    } finally {
      await bridge.close();
    }
  });

  it("deduplicates concurrent applies for the same stable transfer key", async () => {
    const adapter = createMockAdapter();
    const originalBeginWrite = adapter.beginWrite.bind(adapter);
    const beginOptions: Array<{ operationId: string; idempotencyKey: string }> = [];
    adapter.beginWrite = async (ctx, plan, options) => {
      beginOptions.push({ operationId: options.operationId, idempotencyKey: options.idempotencyKey });
      return originalBeginWrite(ctx, plan, options);
    };
    const bridge = createHarnessBridge({ adapters: [adapter] });
    try {
      const plan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-003" },
        target: { pluginId: mockManifest.id, projectId: "project-idempotent" },
        mode: "native",
      });
      const [first, second] = await Promise.all([
        bridge.applyTransfer(plan, { wait: true }),
        bridge.applyTransfer(plan, { wait: true }),
      ]);
      expect(first.operationId).toBe(second.operationId);
      expect(first.plan.attempt).toBe(1);
      expect(await bridge.listOperations()).toHaveLength(1);
      expect(beginOptions).toHaveLength(1);
      expect(beginOptions[0]).toMatchObject({
        operationId: first.operationId,
        idempotencyKey: `${plan.stableTransferKey}:attempt:1`,
      });
    } finally {
      await bridge.close();
    }
  });

  it("enforces idempotency uniqueness and attempt keys in SQLite", async () => {
    const store = await SqliteStore.open(":memory:");
    const adapter = createMockAdapter();
    const bridge = createHarnessBridge({ store, adapters: [adapter] });
    try {
      const plan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-005" },
        target: { pluginId: mockManifest.id, projectId: "project-sqlite-idempotent" },
        mode: "native",
      });
      const [first, second] = await Promise.all([
        bridge.applyTransfer(plan, { wait: true }),
        bridge.applyTransfer(plan, { wait: true }),
      ]);
      expect(first.operationId).toBe(second.operationId);
      expect(await bridge.listOperations()).toHaveLength(1);
      const persisted = await store.getOperation(first.operationId);
      expect(persisted?.idempotencyKey).toBe(`${plan.stableTransferKey}:attempt:1`);
      expect(persisted?.commitResult).toMatchObject({ operationId: first.operationId });
      expect(await store.findOperationByIdempotencyKey(`${plan.stableTransferKey}:attempt:1`)).toMatchObject({ operationId: first.operationId });
    } finally {
      await bridge.close();
    }
  });

  it("recovers orphaned queued jobs and planned operations after restart", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-recover-"));
    try {
      const databasePath = path.join(root, "core.sqlite");
      const firstStore = await SqliteStore.open(databasePath);
      const firstBridge = createHarnessBridge({ store: firstStore, adapters: [createMockAdapter()] });
      const plan = await firstBridge.planTransfer({ source: { pluginId: mockManifest.id, nativeId: "mock-007" }, target: { pluginId: mockManifest.id, projectId: "project-recover" }, mode: "native" });
      const now = new Date().toISOString();
      await firstStore.saveJob({ id: "orphan-job", type: "transfer.apply", status: "queued", payload: {}, progress: 0, attempts: 0, maxAttempts: 1, createdAt: now, updatedAt: now });
      await firstStore.saveOperation({ operationId: "orphan-operation", plan, state: "PLANNED", progress: 0, attempts: 1, jobId: "orphan-job", createdAt: now, updatedAt: now });
      await firstBridge.close();

      const secondStore = await SqliteStore.open(databasePath);
      const secondBridge = createHarnessBridge({ store: secondStore, adapters: [] });
      try {
        const recovered = await secondBridge.recover();
        expect(recovered.jobs[0]?.status).toBe("failed");
        expect(recovered.operations[0]?.state).toBe("FAILED");
      } finally {
        await secondBridge.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("creates a partial unique index for active stable transfer keys", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-sqlite-index-"));
    try {
      const databasePath = path.join(root, "core.sqlite");
      const store = await SqliteStore.open(databasePath);
      await store.close();
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const index = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_operations_active_key'").get();
        expect(index.sql).toContain("UNIQUE INDEX");
        expect(index.sql).toContain("COMMIT_UNKNOWN");
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns the completed operation for an explicit idempotency key retry", async () => {
    const bridge = createHarnessBridge({ adapters: [createMockAdapter()] });
    try {
      const plan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-006" },
        target: { pluginId: mockManifest.id, projectId: "project-explicit-idempotent" },
        mode: "native",
      });
      const first = await bridge.applyTransfer(plan, { wait: true, idempotencyKey: "explicit-caller-key" });
      const second = await bridge.applyTransfer(plan, { wait: true, idempotencyKey: "explicit-caller-key" });
      expect(second.operationId).toBe(first.operationId);
      expect(await bridge.listOperations()).toHaveLength(1);
    } finally {
      await bridge.close();
    }
  });

  it("increments attempt and idempotency key when retrying a terminal failure", async () => {
    const adapter = createMockAdapter();
    const originalBeginWrite = adapter.beginWrite.bind(adapter);
    const beginOptions: Array<{ operationId: string; idempotencyKey: string }> = [];
    let failNext = true;
    adapter.beginWrite = async (ctx, plan, options) => {
      beginOptions.push({ operationId: options.operationId, idempotencyKey: options.idempotencyKey });
      if (failNext) {
        failNext = false;
        throw new Error("staging failed");
      }
      return originalBeginWrite(ctx, plan, options);
    };
    const bridge = createHarnessBridge({ adapters: [adapter] });
    try {
      const plan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-004" },
        target: { pluginId: mockManifest.id, projectId: "project-retry" },
        mode: "native",
      });
      const pending = await bridge.applyTransfer(plan, { idempotencyKey: "caller-key" });
      const failed = await bridge.waitForOperation(pending.operationId);
      expect(failed.state).toBe("FAILED");

      const retried = await bridge.applyTransfer(plan, { wait: true, idempotencyKey: "caller-key" });
      expect(retried.state).toBe("COMPLETED");
      expect(retried.operationId).not.toBe(failed.operationId);
      expect(retried.plan.attempt).toBe(2);
      expect(retried.attempts).toBe(2);
      expect(beginOptions).toEqual([
        { operationId: failed.operationId, idempotencyKey: "caller-key:attempt:1" },
        { operationId: retried.operationId, idempotencyKey: "caller-key:attempt:2" },
      ]);
      expect(await bridge.listOperations()).toHaveLength(2);
    } finally {
      await bridge.close();
    }
  });

  it("builds resume plans without staging a native write", async () => {
    const bridge = createHarnessBridge({ adapters: [createMockAdapter()] });
    try {
      const operation = await bridge.applyTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-001" },
        target: { pluginId: mockManifest.id },
        mode: "resume",
      }, { wait: true });
      expect(operation.state).toBe("COMPLETED");
      expect(operation.journalToken).toBeUndefined();
      expect(operation.result).toMatchObject({ mode: "native", command: { executableId: "mock-harness" } });
    } finally {
      await bridge.close();
    }
  });

  it("supports dry-run without native writes", async () => {
    const bridge = createHarnessBridge({ adapters: [createMockAdapter()] });
    try {
      const operation = await bridge.applyTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-001" },
        target: { pluginId: mockManifest.id },
        mode: "native",
      }, { dryRun: true });
      expect(operation.state).toBe("DRY_RUN");
      expect(operation.journalToken).toBeUndefined();
    } finally {
      await bridge.close();
    }
  });

  it("keeps cancelled job status when the handler finishes later", async () => {
    const store = await SqliteStore.open(":memory:");
    try {
      const queue = new JobQueue(store, 1);
      let release: (() => void) | undefined;
      const job = await queue.enqueue({
        type: "cancel-race",
        payload: {},
        handler: async () => {
          await new Promise<void>((resolve) => { release = resolve; });
          return "late-result";
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await queue.cancel(job.id);
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await queue.get(job.id))?.status).toBe("cancelled");
    } finally {
      await store.close();
    }
  });

  it("persists jobs, audits and backups in SQLite", async () => {
    const store = await SqliteStore.open(":memory:");
    try {
      const queue = new JobQueue(store, 1);
      const job = await queue.enqueue({ type: "test", payload: { value: 1 }, handler: async () => 42 });
      expect((await queue.wait(job.id)).result).toBe(42);
      const audit = new AuditLog(store);
      await audit.record({ action: "test", actor: "test", success: true });
      expect(await audit.list()).toHaveLength(1);
      const backups = new BackupManager(store);
      const backup = await backups.create({ operationId: "op", kind: "source-snapshot", data: { ok: true } });
      expect((await backups.get(backup.id))?.sha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await store.close();
    }
  });

  it("enforces asset permissions for in-process adapters", async () => {
    const adapter = createMockAdapter();
    adapter.manifest = { ...adapter.manifest, permissions: adapter.manifest.permissions.filter((permission) => permission !== "asset.write") };
    const originalDetect = adapter.detect.bind(adapter);
    adapter.detect = async (ctx) => {
      await ctx.assetClient.upload("blocked", new TextEncoder().encode("secret"), "text/plain");
      return originalDetect(ctx);
    };
    const bridge = createHarnessBridge({ adapters: [adapter] });
    try {
      await expect(bridge.discover(adapter.manifest.id)).rejects.toMatchObject({ domainCode: "PERMISSION_DENIED" });
    } finally {
      await bridge.close();
    }
  });

  it("persists backup bytes atomically and verifies them on read", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-backup-"));
    const store = await SqliteStore.open(":memory:");
    try {
      const backups = new BackupManager(store, root);
      const backup = await backups.create({ operationId: "op", kind: "source-snapshot", data: { ok: true } });
      const reopened = new BackupManager(store, root);
      expect(await reopened.read(backup.id)).toEqual({ ok: true });
      await fs.writeFile(backup.path!, "corrupt");
      await expect(reopened.read(backup.id)).rejects.toThrow(/integrity/);
      await reopened.delete(backup.id);
      await expect(fs.access(backup.path!)).rejects.toThrow();
    } finally {
      await store.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps memory and SQLite stores API-compatible", async () => {
    const memory = new MemoryStore();
    const sqlite = await SqliteStore.open(":memory:");
    try {
      for (const store of [memory, sqlite]) {
        const audit = new AuditLog(store);
        await audit.record({ action: "compat", actor: "test", success: true });
        expect(await audit.list()).toHaveLength(1);
      }
    } finally {
      await memory.close();
      await sqlite.close();
    }
  });
});
