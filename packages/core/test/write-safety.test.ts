import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256, type IR, type PathRef } from "@harnessbridge/protocol";
import {
  DomainCode,
  PluginError,
  type AssetClient,
  type HarnessAdapter,
} from "@harnessbridge/plugin-sdk";
import { createMockAdapter, mockManifest, mockSessions } from "../../adapters/mock/src/index.js";
import { PluginRegistry } from "../src/plugin-registry.js";
import { SessionService } from "../src/session-service.js";
import { resolveSourceFingerprint } from "../src/source-fingerprint.js";
import { TransferPlanner } from "../src/transfer-planner.js";

const almaPluginId = "com.harnessbridge.adapter.alma";
const claudePluginId = "com.harnessbridge.adapter.claude-code";
const planHash = "a".repeat(64);

function withManifest(adapter: HarnessAdapter, id: string): HarnessAdapter {
  return { ...adapter, manifest: { ...adapter.manifest, id } };
}

function pathRef(absolutePath: string): PathRef {
  return { namespace: "windows", absolutePath, original: absolutePath, exists: true, resolution: "native" };
}

function almaIr(filePath: string): IR {
  const ir = structuredClone(mockSessions[0]);
  const snapshot = sha256("alma-content-snapshot");
  ir.session.source.pluginId = almaPluginId;
  ir.session.source.harnessId = "alma";
  ir.session.source.locator = { filePath, root: filePath, sessionId: "mock-001" };
  ir.session.source.sourceRoot = pathRef(filePath);
  ir.session.source.sourceRevision = {
    algorithm: "sha256",
    value: snapshot,
    strategy: "content",
    size: 2,
    mtime: 0,
    eventCount: 2,
    computedAt: "2026-11-30T00:00:00.000Z",
  };
  ir.session.source.fingerprint = { algorithm: "sha256", value: snapshot };
  ir.extensions = { ...(ir.extensions ?? {}), nativeFormat: "alma-sqlite", databasePath: filePath };
  return ir;
}

describe("write safety", () => {
  it("distinguishes file-byte fingerprints from transcript chunk-set snapshots", async () => {
    const root = await mkdtemp(join(tmpdir(), "harnessbridge-fingerprint-"));
    const sourcePath = join(root, "session.jsonl.zstd");
    const bytes = Buffer.from("compressed-or-container-bytes");
    await writeFile(sourcePath, bytes);
    try {
      const fileIr = structuredClone(mockSessions[0]);
      fileIr.session.source.pluginId = claudePluginId;
      fileIr.session.source.locator = { filePath: sourcePath };
      fileIr.session.source.fingerprint = { algorithm: "sha256", value: sha256(bytes), strategy: "content" };
      const fileFingerprint = await resolveSourceFingerprint(fileIr);
      expect(fileFingerprint).toMatchObject({ strategy: "file-byte", value: sha256(bytes), fileByteHash: sha256(bytes) });

      const chunkIr = structuredClone(mockSessions[0]);
      chunkIr.session.source.pluginId = "com.harnessbridge.adapter.dsh";
      chunkIr.session.source.locator = { filePath: sourcePath };
      chunkIr.session.source.fingerprint = { algorithm: "sha256", value: sha256("transcript-chunks"), strategy: "content" };
      const chunkFingerprint = await resolveSourceFingerprint(chunkIr);
      expect(chunkFingerprint).toMatchObject({
        strategy: "transcript-chunk-set",
        value: sha256("transcript-chunks"),
        fileByteHash: sha256(bytes),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("shares one persistent asset client across planWrite, beginWrite and commitWrite", async () => {
    const adapter = createMockAdapter();
    const clients: AssetClient[] = [];
    const originalPlanWrite = adapter.planWrite.bind(adapter);
    const originalBeginWrite = adapter.beginWrite.bind(adapter);
    const originalCommitWrite = adapter.commitWrite.bind(adapter);

    adapter.planWrite = async (ctx, input) => {
      clients.push(ctx.assetClient);
      await ctx.assetClient.upload("shared-asset", new TextEncoder().encode("asset-bytes"), "text/plain");
      return originalPlanWrite(ctx, input);
    };
    adapter.beginWrite = async (ctx, plan, options) => {
      clients.push(ctx.assetClient);
      expect((await ctx.assetClient.head("shared-asset")).size).toBe(11);
      return originalBeginWrite(ctx, plan, options);
    };
    adapter.commitWrite = async (ctx, operation, options) => {
      clients.push(ctx.assetClient);
      expect(new TextDecoder().decode(await ctx.assetClient.get("shared-asset"))).toBe("asset-bytes");
      return originalCommitWrite(ctx, operation, options);
    };

    const registry = new PluginRegistry();
    registry.register(adapter);
    const plan = await registry.planWrite(mockManifest.id, {
      ir: structuredClone(mockSessions[0]),
      target: { pluginId: mockManifest.id },
    });
    const operation = await registry.beginWrite(mockManifest.id, plan, {
      operationId: "op-shared-assets",
      idempotencyKey: "idem-shared-assets",
      planHash,
    });
    await registry.commitWrite(mockManifest.id, operation, { planHash });

    expect(clients).toHaveLength(3);
    expect(clients.every((client) => client === clients[0])).toBe(true);
  });

  it("validates Alma content snapshots without comparing SQLite file bytes in a file target", async () => {
    const root = await mkdtemp(join(tmpdir(), "harnessbridge-alma-"));
    const databasePath = join(root, "chat_threads.db");
    const databaseBytes = Buffer.from("sqlite-container-bytes-that-are-not-the-content-snapshot");
    await writeFile(databasePath, databaseBytes);
    let sourceIr = almaIr(databasePath);

    const sourceBase = createMockAdapter();
    const sourceAdapter = withManifest({
      ...sourceBase,
      readSession: async () => ({ ir: structuredClone(sourceIr), degradations: [] }),
    }, almaPluginId);

    const targetBase = createMockAdapter();
    const targetAdapter = withManifest(targetBase, claudePluginId);
    const originalPlanWrite = targetAdapter.planWrite.bind(targetAdapter);
    const originalBeginWrite = targetAdapter.beginWrite.bind(targetAdapter);
    let beginCalls = 0;
    targetAdapter.planWrite = async (ctx, input) => {
      const plan = await originalPlanWrite(ctx, input);
      return {
        ...plan,
        source: { ...plan.source, path: pathRef(databasePath) },
        extensions: { ...(plan.extensions ?? {}), ir: input.ir, sourceRevisionHash: input.sourceRevisionHash },
      };
    };
    targetAdapter.beginWrite = async (ctx, plan, options) => {
      beginCalls += 1;
      if (plan.source.path) {
        const actual = sha256(await readFile(plan.source.path.absolutePath));
        if (actual !== plan.extensions?.sourceRevisionHash) {
          throw new PluginError(DomainCode.SOURCE_CHANGED, "file-byte target rejected a content snapshot");
        }
      }
      return originalBeginWrite(ctx, plan, options);
    };

    const registry = new PluginRegistry();
    registry.register(sourceAdapter);
    registry.register(targetAdapter);
    try {
      const sessions = new SessionService(registry);
      const read = await sessions.readSession({ pluginId: almaPluginId, nativeId: "mock-001" });
      expect(read.session.source.sourceRevision?.strategy).toBe("sqlite-content-snapshot");

      const planner = new TransferPlanner(registry, sessions);
      const transferPlan = await planner.plan({
        source: { pluginId: almaPluginId, nativeId: "mock-001" },
        target: { pluginId: claudePluginId },
        mode: "native",
      });
      expect(transferPlan.sourceFingerprint).toMatchObject({
        strategy: "sqlite-content-snapshot",
        value: sha256("alma-content-snapshot"),
      });

      const plan = await registry.planWrite(claudePluginId, {
        ir: read,
        target: { pluginId: claudePluginId },
      });
      expect(plan.extensions?.sourceRevisionHash).toBe(sha256(databaseBytes));
      expect(plan.sourceFingerprint).toEqual({
        strategy: "sqlite-content-snapshot",
        value: sha256("alma-content-snapshot"),
      });

      const operation = await registry.beginWrite(claudePluginId, plan, {
        operationId: "op-alma-to-file",
        idempotencyKey: "idem-alma-to-file",
        planHash,
      });
      const result = await registry.commitWrite(claudePluginId, operation, { planHash });
      expect(result.state).toBe("WRITTEN");
      expect(beginCalls).toBe(1);

      sourceIr = structuredClone(sourceIr);
      sourceIr.session.source.fingerprint = { algorithm: "sha256", value: sha256("changed-alma-content") };
      sourceIr.session.source.sourceRevision = {
        algorithm: "sha256",
        value: sha256("changed-alma-content"),
        strategy: "sqlite-content-snapshot",
        computedAt: "2026-11-30T00:01:00.000Z",
      };
      await expect(registry.beginWrite(claudePluginId, plan, {
        operationId: "op-alma-changed",
        idempotencyKey: "idem-alma-changed",
        planHash,
      })).rejects.toMatchObject({ domainCode: DomainCode.SOURCE_CHANGED });
      expect(beginCalls).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("merges read-result degradations and blocks them before writing", async () => {
    const adapter = createMockAdapter();
    const originalReadSession = adapter.readSession.bind(adapter);
    let planCalls = 0;
    const originalPlanWrite = adapter.planWrite.bind(adapter);
    adapter.readSession = async (ctx, ref) => ({
      ...await originalReadSession(ctx, ref),
      degradations: [{
        id: "deg-read-fatal",
        capability: "native.read",
        strategy: "error",
        count: 1,
        severity: "error",
        path: "$.entries[0]",
        message: "native record decoding failed",
      }],
    });
    adapter.planWrite = async (ctx, input) => {
      planCalls += 1;
      return originalPlanWrite(ctx, input);
    };
    const registry = new PluginRegistry();
    registry.register(adapter);
    const sessions = new SessionService(registry);
    const ir = await sessions.readSession({ pluginId: mockManifest.id, nativeId: "mock-001" });
    expect(ir.degradations).toHaveLength(1);
    await expect(registry.planWrite(mockManifest.id, {
      ir,
      target: { pluginId: mockManifest.id },
    })).rejects.toMatchObject({ domainCode: DomainCode.INVALID_IR });
    expect(planCalls).toBe(0);
  });

  it("blocks planWrite and beginWrite when an error degradation is present", async () => {
    const adapter = createMockAdapter();
    let planCalls = 0;
    const originalPlanWrite = adapter.planWrite.bind(adapter);
    adapter.planWrite = async (ctx, input) => {
      planCalls += 1;
      return originalPlanWrite(ctx, input);
    };
    const registry = new PluginRegistry();
    registry.register(adapter);

    const degraded = structuredClone(mockSessions[0]);
    degraded.degradations = [{
      id: "deg-fatal",
      capability: "native.read",
      strategy: "error",
      count: 1,
      severity: "error",
      path: "$.entries[0]",
      message: "source content could not be decoded",
    }];
    await expect(registry.planWrite(mockManifest.id, {
      ir: degraded,
      target: { pluginId: mockManifest.id },
    })).rejects.toMatchObject({ domainCode: DomainCode.INVALID_IR });
    expect(planCalls).toBe(0);

    const plan = await registry.planWrite(mockManifest.id, {
      ir: structuredClone(mockSessions[0]),
      target: { pluginId: mockManifest.id },
    });
    plan.degradations = degraded.degradations;
    await expect(registry.beginWrite(mockManifest.id, plan, {
      operationId: "op-degraded",
      idempotencyKey: "idem-degraded",
      planHash,
    })).rejects.toMatchObject({ domainCode: DomainCode.INVALID_IR });
  });
});
