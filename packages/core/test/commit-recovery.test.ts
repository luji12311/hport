import { describe, expect, it } from "vitest";
import type { WriteResult } from "@harnessbridge/protocol";
import { createMockAdapter, mockManifest } from "../../adapters/mock/src/index.js";
import { createHarnessBridge } from "../src/index.js";

describe("commit recovery and idempotency", () => {
  it("reconciles a lost commit response through operationStatus", async () => {
    const adapter = createMockAdapter();
    const originalCommitWrite = adapter.commitWrite.bind(adapter);
    let committed: WriteResult | undefined;
    let statusAvailable = false;

    adapter.commitWrite = async (ctx, operation, options) => {
      committed = await originalCommitWrite(ctx, operation, options);
      throw new Error("commit response lost");
    };
    adapter.operationStatus = async (_ctx, operationId) => {
      if (!statusAvailable || !committed) throw new Error("status unavailable");
      return {
        operationId,
        state: "COMMITTED",
        updatedAt: committed.committedAt,
        result: committed,
      };
    };

    const bridge = createHarnessBridge({ adapters: [adapter] });
    try {
      const plan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-004" },
        target: { pluginId: mockManifest.id, projectId: "project-reconcile" },
        mode: "native",
      });
      const pending = await bridge.applyTransfer(plan);
      const unknown = await bridge.waitForOperation(pending.operationId);
      expect(unknown.state).toBe("COMMIT_UNKNOWN");

      statusAvailable = true;
      const resolved = await bridge.resolveCommitUnknown(unknown.operationId);
      expect(resolved.state).toBe("COMPLETED");
      expect(resolved.commitResult).toMatchObject({
        operationId: unknown.operationId,
        state: "WRITTEN",
      });
      expect(resolved.verification?.ok).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it("rejects reuse of an idempotency key for a different plan", async () => {
    const bridge = createHarnessBridge({ adapters: [createMockAdapter()] });
    try {
      const firstPlan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-005" },
        target: { pluginId: mockManifest.id, projectId: "project-idem-a" },
        mode: "native",
      });
      await bridge.applyTransfer(firstPlan, { wait: true, idempotencyKey: "caller-shared-key" });

      const secondPlan = await bridge.planTransfer({
        source: { pluginId: mockManifest.id, nativeId: "mock-006" },
        target: { pluginId: mockManifest.id, projectId: "project-idem-b" },
        mode: "native",
      });
      await expect(bridge.applyTransfer(secondPlan, { wait: true, idempotencyKey: "caller-shared-key" }))
        .rejects.toMatchObject({ domainCode: "TARGET_WRITE_CONFLICT" });
      expect(await bridge.listOperations()).toHaveLength(1);
    } finally {
      await bridge.close();
    }
  });
});
