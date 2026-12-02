import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { IRSchema } from "@harnessbridge/protocol";
import adapter from "../src/index.js";

interface Fixture {
  home: string;
  root: string;
  dbPath: string;
  context: any;
}

async function createFixture(options: { existingWorkspace?: boolean; failMessages?: boolean } = {}): Promise<Fixture> {
  const home = await mkdtemp(path.join(tmpdir(), "hb-alma-native-"));
  const root = path.join(home, "alma");
  const dbPath = path.join(root, "chat_threads.db");
  await mkdir(root, { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
  const db = new DatabaseSync(dbPath);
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
  if (options.existingWorkspace) {
    db.prepare(`INSERT INTO workspaces
      (id,path,name,is_temporary,show_in_list,is_session,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      "ws-existing",
      path.join(home, "existing-workspace"),
      "Existing",
      0,
      1,
      0,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  }
  if (options.failMessages) {
    db.exec(`CREATE TRIGGER fail_message_insert BEFORE INSERT ON chat_messages
      BEGIN SELECT RAISE(ABORT, 'fixture message failure'); END;`);
  }
  db.close();
  return { home, root, dbPath, context: { homeDir: home, env: { APPDATA: home } } as any };
}

function makeIr() {
  return IRSchema.parse({
    irVersion: "1.0",
    session: {
      id: "source-1",
      source: {
        sourceInstanceId: "local",
        pluginId: "com.harnessbridge.adapter.source",
        pluginVersion: "1.0.0",
        harnessId: "source",
        nativeId: "source-1",
        locator: {},
      },
      title: "Native SQLite roundtrip",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:02.000Z",
      model: "test-model",
    },
    entries: [
      {
        id: "entry-user",
        seq: 0,
        role: "user",
        blocks: [{ type: "text", text: "hello native Alma" }],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "entry-assistant",
        seq: 1,
        role: "assistant",
        blocks: [
          { type: "reasoning", text: "native reasoning", visibility: "plaintext" },
          { type: "text", text: "native answer" },
          { type: "tool_call", id: "call-1", name: "Bash", arguments: { command: "echo ok" } },
          { type: "tool_result", toolCallId: "call-1", isError: false, content: [{ type: "text", text: "ok" }] },
        ],
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    ],
    assets: [],
    degradations: [],
  });
}

function openFixtureDb(fixture: Fixture) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
  return new DatabaseSync(fixture.dbPath, { readOnly: true });
}

describe("Alma adapter", () => {
  it("exposes native resume and detects an empty home", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "hb-alma-empty-"));
    try {
      expect(adapter.manifest.id).toBe("com.harnessbridge.adapter.alma");
      expect(adapter.manifest.capabilities).toContain("resume.native");
      const detection = await adapter.detect({ homeDir: home, env: { APPDATA: home } } as any);
      expect(detection.installed).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("plans native writes with targetPath as the workspace path", async () => {
    const fixture = await createFixture();
    try {
      const workspacePath = path.join(fixture.home, "custom-workspace");
      const plan = await adapter.planWrite(fixture.context, {
        ir: makeIr(),
        target: { pluginId: adapter.manifest.id },
        options: { targetMode: "custom-path", targetProjectId: "ws-existing", targetPath: workspacePath },
      });
      expect(plan.mode).toBe("native");
      expect(plan.extensions).toMatchObject({
        databasePath: fixture.dbPath,
        targetPath: workspacePath,
        targetProjectId: "ws-existing",
        targetPathExplicit: true,
      });
      expect(plan.target.path?.absolutePath).toBe(fixture.dbPath);
      expect(plan.target.metadata?.targetPath).toBe(workspacePath);
    } finally {
      await rm(fixture.home, { recursive: true, force: true });
    }
  });

  it("writes native messages, reads them back, verifies, and rolls back without deleting an existing workspace", async () => {
    const fixture = await createFixture({ existingWorkspace: true });
    try {
      const workspacePath = path.join(fixture.home, "existing-workspace");
      const plan = await adapter.planWrite(fixture.context, {
        ir: makeIr(),
        target: { pluginId: adapter.manifest.id },
        options: { targetMode: "choose-existing", targetProjectId: "ws-existing", targetPath: workspacePath },
      });
      const operation = await adapter.beginWrite(fixture.context, plan, {
        operationId: "op-native-roundtrip",
        idempotencyKey: "idem-native-roundtrip",
        planHash: String(plan.extensions?.planHash),
      });
      const result = await adapter.commitWrite(fixture.context, operation, { planHash: String(plan.extensions?.planHash) });
      expect(result.state).toBe("COMMITTED");
      expect(result.verification?.ok).toBe(true);
      expect(result.target.nativeId).toBeTruthy();
      expect(result.target.metadata?.workspaceId).toBe("ws-existing");
      expect(result.target.metadata?.createdWorkspace).toBe(false);

      const db = openFixtureDb(fixture);
      try {
        const thread = db.prepare("SELECT * FROM chat_threads WHERE id = ?").get(result.target.nativeId);
        expect(thread.workspace_id).toBe("ws-existing");
        expect(JSON.parse(thread.metadata).activePath).toHaveLength(2);
        const assistant = db.prepare("SELECT message FROM chat_messages WHERE id = ?").get(`${result.target.nativeId}--entry-assistant`);
        const message = JSON.parse(assistant.message);
        expect(message.role).toBe("assistant");
        expect(message.parts.map((part: any) => part.type)).toEqual(expect.arrayContaining(["reasoning", "text", "tool-Bash"]));
        expect(message.parts.find((part: any) => part.type === "tool-Bash")).toMatchObject({
          toolCallId: "call-1",
          state: "output-available",
          input: { command: "echo ok" },
          output: "ok",
        });
      } finally {
        db.close();
      }

      const read = await adapter.readSession(fixture.context, result.target);
      const blockTypes = read.ir.entries.flatMap((entry) => entry.blocks.map((block) => block.type));
      expect(blockTypes).toEqual(expect.arrayContaining(["text", "reasoning", "tool_call", "tool_result"]));
      expect(read.ir.entries.flatMap((entry) => entry.blocks).map((block) => block.type === "text" ? block.text : "").join("\n")).toContain("hello native Alma");

      const verification = await adapter.verifySession(fixture.context, result.target, { planHash: String(plan.extensions?.planHash) });
      expect(verification.ok).toBe(true);
      const resume = await adapter.resumePlan(fixture.context, result.target);
      expect(resume.mode).toBe("native");

      await adapter.rollbackWrite!(fixture.context, operation);
      const after = openFixtureDb(fixture);
      try {
        expect(after.prepare("SELECT COUNT(*) AS count FROM chat_threads WHERE id = ?").get(result.target.nativeId).count).toBe(0);
        expect(after.prepare("SELECT COUNT(*) AS count FROM chat_messages WHERE thread_id = ?").get(result.target.nativeId).count).toBe(0);
        expect(after.prepare("SELECT COUNT(*) AS count FROM workspaces WHERE id = 'ws-existing'").get().count).toBe(1);
      } finally {
        after.close();
      }
    } finally {
      await rm(fixture.home, { recursive: true, force: true });
    }
  });

  it("removes a workspace created by the write during rollback", async () => {
    const fixture = await createFixture();
    try {
      const workspacePath = path.join(fixture.home, "new-workspace");
      const plan = await adapter.planWrite(fixture.context, {
        ir: makeIr(),
        target: { pluginId: adapter.manifest.id },
        options: { targetMode: "custom-path", targetPath: workspacePath },
      });
      const operation = await adapter.beginWrite(fixture.context, plan, {
        operationId: "op-new-workspace",
        idempotencyKey: "idem-new-workspace",
        planHash: String(plan.extensions?.planHash),
      });
      const result = await adapter.commitWrite(fixture.context, operation, { planHash: String(plan.extensions?.planHash) });
      expect(result.target.metadata?.createdWorkspace).toBe(true);
      await adapter.rollbackWrite!(fixture.context, operation);

      const db = openFixtureDb(fixture);
      try {
        expect(db.prepare("SELECT COUNT(*) AS count FROM workspaces WHERE path = ?").get(workspacePath).count).toBe(0);
        expect(db.prepare("SELECT COUNT(*) AS count FROM chat_threads").get().count).toBe(0);
        expect(db.prepare("SELECT COUNT(*) AS count FROM chat_messages").get().count).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      await rm(fixture.home, { recursive: true, force: true });
    }
  });

  it("rolls back the whole SQLite transaction and throws when a native insert fails", async () => {
    const fixture = await createFixture({ failMessages: true });
    try {
      const plan = await adapter.planWrite(fixture.context, {
        ir: makeIr(),
        target: { pluginId: adapter.manifest.id },
        options: { targetMode: "custom-path", targetPath: path.join(fixture.home, "failed-workspace") },
      });
      const operation = await adapter.beginWrite(fixture.context, plan, {
        operationId: "op-failed-native",
        idempotencyKey: "idem-failed-native",
        planHash: String(plan.extensions?.planHash),
      });
      await expect(adapter.commitWrite(fixture.context, operation, { planHash: String(plan.extensions?.planHash) }))
        .rejects.toMatchObject({ code: "NATIVE_WRITE_FAILED" });

      const db = openFixtureDb(fixture);
      try {
        expect(db.prepare("SELECT COUNT(*) AS count FROM workspaces").get().count).toBe(0);
        expect(db.prepare("SELECT COUNT(*) AS count FROM chat_threads").get().count).toBe(0);
        expect(db.prepare("SELECT COUNT(*) AS count FROM chat_messages").get().count).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      await rm(fixture.home, { recursive: true, force: true });
    }
  });

  it("throws instead of silently handing off when targetProjectId does not match a workspace", async () => {
    const fixture = await createFixture();
    try {
      const plan = await adapter.planWrite(fixture.context, {
        ir: makeIr(),
        target: { pluginId: adapter.manifest.id },
        options: { targetMode: "choose-existing", targetProjectId: "missing-workspace", targetPath: path.join(fixture.home, "missing") },
      });
      const operation = await adapter.beginWrite(fixture.context, plan, {
        operationId: "op-missing-workspace",
        idempotencyKey: "idem-missing-workspace",
        planHash: String(plan.extensions?.planHash),
      });
      await expect(adapter.commitWrite(fixture.context, operation, { planHash: String(plan.extensions?.planHash) }))
        .rejects.toMatchObject({ code: "TARGET_NOT_FOUND" });
    } finally {
      await rm(fixture.home, { recursive: true, force: true });
    }
  });
});
