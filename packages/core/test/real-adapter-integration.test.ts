import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256, type PathRef, type WritePlan } from "@harnessbridge/protocol";
import { MemoryAssetClient, type AssetClient, type HarnessAdapter } from "@harnessbridge/plugin-sdk";
import almaAdapter from "../../adapters/alma/src/index.js";
import claudeAdapter from "../../adapters/claude-code/src/index.js";
import { createHarnessBridge } from "../src/index.js";

const almaPluginId = "com.harnessbridge.adapter.alma";
const claudePluginId = "com.harnessbridge.adapter.claude-code";

function pathRef(absolutePath: string): PathRef {
  return {
    namespace: "windows",
    absolutePath,
    original: absolutePath,
    normalized: absolutePath,
    exists: true,
    resolution: "native",
  };
}

async function createAlmaFixture() {
  const home = await mkdtemp(path.join(tmpdir(), "hb-core-real-alma-"));
  const almaRoot = path.join(home, "alma");
  const databasePath = path.join(almaRoot, "chat_threads.db");
  const workspace = path.join(home, "workspace");
  await mkdir(almaRoot, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as unknown as {
    DatabaseSync: new (filename: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...params: unknown[]): unknown };
      close(): void;
    };
  };
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      is_temporary INTEGER NOT NULL DEFAULT 0,
      show_in_list INTEGER NOT NULL DEFAULT 1,
      is_session INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE chat_threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      model TEXT,
      workspace_id TEXT,
      parent_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      metadata TEXT DEFAULT '{}'
    );
    CREATE TABLE chat_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      parent_id TEXT,
      slot_id TEXT,
      depth INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      parent_tool_call_id TEXT,
      FOREIGN KEY (thread_id) REFERENCES chat_threads(id) ON DELETE CASCADE
    );
  `);
  db.prepare(`INSERT INTO workspaces
    (id,path,name,is_temporary,show_in_list,is_session,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    "ws-1",
    workspace,
    "Integration Workspace",
    0,
    1,
    0,
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  db.prepare(`INSERT INTO chat_threads
    (id,title,model,workspace_id,parent_thread_id,created_at,updated_at,metadata)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    "thread-1",
    "Alma integration thread",
    "test-model",
    "ws-1",
    null,
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:02.000Z",
    "{}",
  );
  db.prepare(`INSERT INTO chat_messages
    (id,thread_id,parent_id,slot_id,depth,message,timestamp,metadata,parent_tool_call_id)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    "message-user",
    "thread-1",
    null,
    null,
    0,
    JSON.stringify({ role: "user", parts: [{ type: "text", text: "hello from Alma" }] }),
    "2026-01-01T00:00:00.000Z",
    "{}",
    null,
  );
  db.prepare(`INSERT INTO chat_messages
    (id,thread_id,parent_id,slot_id,depth,message,timestamp,metadata,parent_tool_call_id)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    "message-assistant",
    "thread-1",
    "message-user",
    null,
    1,
    JSON.stringify({
      role: "assistant",
      parts: [
        { type: "reasoning", text: "integration reasoning" },
        { type: "text", text: "real adapter answer" },
      ],
    }),
    "2026-01-01T00:00:02.000Z",
    "{}",
    null,
  );
  db.close();

  return { home, almaRoot, databasePath, workspace };
}

function instrumentClaudeAdapter() {
  const clients: AssetClient[] = [];
  const begunPlans: WritePlan[] = [];
  const originalPlanWrite = claudeAdapter.planWrite.bind(claudeAdapter);
  const originalBeginWrite = claudeAdapter.beginWrite.bind(claudeAdapter);
  const originalCommitWrite = claudeAdapter.commitWrite.bind(claudeAdapter);

  const instrumented: HarnessAdapter = {
    ...claudeAdapter,
    async planWrite(ctx, input) {
      clients.push(ctx.assetClient);
      await ctx.assetClient.upload("real-adapter-shared-asset", new TextEncoder().encode("persistent-asset"), "text/plain");
      return originalPlanWrite(ctx, input);
    },
    async beginWrite(ctx, plan, options) {
      clients.push(ctx.assetClient);
      begunPlans.push(structuredClone(plan));
      expect((await ctx.assetClient.head("real-adapter-shared-asset")).size).toBe(16);
      return originalBeginWrite(ctx, plan, options);
    },
    async commitWrite(ctx, operation, options) {
      clients.push(ctx.assetClient);
      expect(new TextDecoder().decode(await ctx.assetClient.get("real-adapter-shared-asset"))).toBe("persistent-asset");
      return originalCommitWrite(ctx, operation, options);
    },
  };

  return {
    instrumented,
    clients,
    begunPlans,
    restore() {
      claudeAdapter.planWrite = originalPlanWrite;
      claudeAdapter.beginWrite = originalBeginWrite;
      claudeAdapter.commitWrite = originalCommitWrite;
    },
  };
}

describe("real adapter integration", () => {
  it("migrates Alma SQLite content into a Claude Code file target with shared assets", async () => {
    const fixture = await createAlmaFixture();
    const instrumentation = instrumentClaudeAdapter();
    const assetClient = new MemoryAssetClient();
    const bridge = createHarnessBridge({
      adapters: [almaAdapter, instrumentation.instrumented],
      assetClient,
    });
    try {
      const sourceBytes = await readFile(fixture.databasePath);
      const targetRoot = path.join(fixture.home, "claude-target");
      const plan = await bridge.planTransfer({
        source: { pluginId: almaPluginId, nativeId: "thread-1", path: pathRef(fixture.databasePath) },
        target: {
          pluginId: claudePluginId,
          nativeId: "imported-alma-1",
          metadata: { root: pathRef(targetRoot), cwd: pathRef(fixture.workspace) },
        },
        mode: "native",
        targetMode: "custom-path",
        targetPath: fixture.workspace,
      });

      expect(plan.target).toMatchObject({
        pluginId: claudePluginId,
        nativeId: "imported-alma-1",
        projectId: undefined,
      });
      expect(plan.target.path?.absolutePath).toMatch(/imported-alma-1\.jsonl$/);
      expect(plan.target.metadata?.root).toMatchObject({ absolutePath: targetRoot });
      expect(plan.extensions).toMatchObject({
        targetPath: plan.target.path?.absolutePath,
        sourceRevisionHash: sha256(sourceBytes),
        sourceFingerprint: {
          strategy: "sqlite-content-snapshot",
          value: plan.sourceFingerprint?.value,
        },
      });
      expect(plan.extensions?.ir).toBeTruthy();
      expect(plan.extensions?.adapterPlanHash).toMatch(/^[a-f0-9]{64}$/);

      const operation = await bridge.applyTransfer(plan, { wait: true });
      expect(operation.state).toBe("COMPLETED");
      expect(operation.commitResult).toMatchObject({
        operationId: operation.operationId,
        state: "COMMITTED",
        target: { pluginId: claudePluginId, nativeId: "imported-alma-1" },
      });
      expect(operation.verification?.ok).toBe(true);
      expect(instrumentation.clients).toHaveLength(4);
      expect(new Set(instrumentation.clients).size).toBe(1);
      expect(instrumentation.begunPlans).toHaveLength(1);
      expect(instrumentation.begunPlans[0].target.path?.absolutePath).toBe(plan.target.path?.absolutePath);
      expect(instrumentation.begunPlans[0].extensions).toMatchObject({
        targetPath: plan.target.path?.absolutePath,
        planHash: plan.planHash,
        sourceRevisionHash: sha256(sourceBytes),
      });
      expect(instrumentation.begunPlans[0].extensions?.ir).toBeTruthy();

      await expect(readFile(operation.target!.path!.absolutePath)).resolves.toBeTruthy();
      const reread = await bridge.readSession(operation.target!);
      expect(reread.entries.flatMap((entry) => entry.blocks).map((block) => block.type === "text" ? block.text : "").join("\n"))
        .toContain("real adapter answer");
      expect(await readFile(fixture.databasePath)).toEqual(sourceBytes);
    } finally {
      await bridge.close();
      instrumentation.restore();
      await rm(fixture.home, { recursive: true, force: true });
    }
  });

  it("rejects an Alma source changed after planning before creating the Claude target", async () => {
    const fixture = await createAlmaFixture();
    const bridge = createHarnessBridge({ adapters: [almaAdapter, claudeAdapter] });
    try {
      const targetRoot = path.join(fixture.home, "claude-target");
      const plan = await bridge.planTransfer({
        source: { pluginId: almaPluginId, nativeId: "thread-1", path: pathRef(fixture.databasePath) },
        target: {
          pluginId: claudePluginId,
          nativeId: "imported-alma-changed",
          metadata: { root: pathRef(targetRoot), cwd: pathRef(fixture.workspace) },
        },
        mode: "native",
        targetMode: "custom-path",
        targetPath: fixture.workspace,
      });

      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as unknown as {
        DatabaseSync: new (filename: string) => {
          exec(sql: string): void;
          prepare(sql: string): { run(...params: unknown[]): unknown };
          close(): void;
        };
      };
      const db = new DatabaseSync(fixture.databasePath);
      db.prepare("UPDATE chat_messages SET message = ? WHERE id = ?").run(
        JSON.stringify({ role: "user", parts: [{ type: "text", text: "changed after planning" }] }),
        "message-user",
      );
      db.close();

      const pending = await bridge.applyTransfer(plan);
      const operation = await bridge.waitForOperation(pending.operationId);
      expect(operation.state).toBe("FAILED");
      expect(operation.error?.code).toBe("SOURCE_CHANGED");
      await expect(readFile(plan.target.path!.absolutePath)).rejects.toThrow();
    } finally {
      await bridge.close();
      await rm(fixture.home, { recursive: true, force: true });
    }
  });
});
