import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { IR, WritePlan } from "@harnessbridge/protocol";
import claudeCodeAdapter from "../../claude-code/src/index.js";
import codexAdapter from "../../codex/src/index.js";
import dshAdapter from "../../dsh/src/index.js";
import adapter from "../src/index.js";
import { journalPathFor } from "../src/common.js";
import {
  ANTIGRAVITY_OUTSIDE_PROJECT,
  buildNativeConversation,
  installNativeConversation,
  readNativeConversation,
} from "../src/native-writer.js";

type SourceName = "dsh" | "codex" | "claude-code";

interface SourceFixture {
  ir: IR;
  sourceWorkspace: string;
  sourceProjectId: string;
}

function sourceContext(home: string): any {
  return {
    homeDir: home,
    permissions: ["fs.read", "fs.write", "session.read", "session.write"],
    effectiveCapabilities: [],
    log: { debug() {}, info() {}, warn() {}, error() {} },
    reportProgress() {},
  };
}

function antigravityContext(home: string): any {
  return {
    homeDir: home,
    env: { ANTIGRAVITY_HOME: path.join(home, ".gemini", "antigravity") },
    runtimeProbe: { processes: [], probeHub: async () => false },
  };
}

async function dshFixture(home: string): Promise<SourceFixture> {
  const sourceWorkspace = path.join(home, "dsh-source-workspace");
  const sessionDir = path.join(home, ".dsh", "sessions", "encoded", "session-dsh-project-mapping");
  await fs.mkdir(sourceWorkspace, { recursive: true });
  await fs.mkdir(sessionDir, { recursive: true });
  const records = [
    { type: "session", version: 4, id: "session-dsh-project-mapping", cwd: sourceWorkspace, createdAt: 1767225600000, isSeeded: true, origin: "user", delegationDepth: 0 },
    { type: "user/message", seq: 1, time: 1767225601000, data: { id: "u1", role: "user", content: [{ type: "text", text: "DSH 项目映射" }], source: { kind: "user" } } },
    { type: "assistant/message", seq: 2, time: 1767225602000, data: { message: { id: "a1", role: "assistant", content: [{ type: "text", text: "DSH 完成" }], source: { kind: "model", model: "dsh-fixture" } } } },
    { type: "session/title", seq: 3, time: 1767225603000, data: { title: "DSH 项目映射", messageSeqs: [1], source: { kind: "fallback" } } },
  ];
  await fs.writeFile(path.join(sessionDir, "session.v4.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
  const context = sourceContext(home);
  const read = await dshAdapter.readSession(context, {
    pluginId: dshAdapter.manifest.id,
    nativeId: "session-dsh-project-mapping",
    metadata: { root: path.join(home, ".dsh", "sessions") },
  });
  return {
    ir: read.ir,
    sourceWorkspace,
    sourceProjectId: read.ir.session.projectRef?.stableProjectKey ?? "dsh-source-project",
  };
}

async function codexFixture(home: string): Promise<SourceFixture> {
  const sourceWorkspace = path.join(home, "codex-source-workspace");
  const sessionDir = path.join(home, ".codex", "sessions", "2026", "01", "01");
  await fs.mkdir(sourceWorkspace, { recursive: true });
  await fs.mkdir(sessionDir, { recursive: true });
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const records = [
    { timestamp: "2026-01-01T00:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: sessionId, session_id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: sourceWorkspace, cli_version: "fixture" } },
    { timestamp: "2026-01-01T00:00:00.100Z", ordinal: 1, type: "turn_context", payload: { cwd: sourceWorkspace, model: "gpt-fixture" } },
    { timestamp: "2026-01-01T00:00:01.000Z", ordinal: 2, type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "Codex 项目映射" }] } },
    { timestamp: "2026-01-01T00:00:02.000Z", ordinal: 3, type: "response_item", payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "Codex 完成" }] } },
  ];
  await fs.writeFile(path.join(sessionDir, `rollout-2026-01-01T00-00-00-${sessionId}.jsonl`), records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
  const context = sourceContext(home);
  const read = await codexAdapter.readSession(context, {
    pluginId: codexAdapter.manifest.id,
    nativeId: sessionId,
    metadata: { root: path.join(home, ".codex", "sessions") },
  });
  return {
    ir: read.ir,
    sourceWorkspace,
    sourceProjectId: read.ir.session.projectRef?.stableProjectKey ?? "codex-source-project",
  };
}

async function claudeCodeFixture(home: string): Promise<SourceFixture> {
  const sourceWorkspace = path.join(home, "claude-source-workspace");
  const projectDir = path.join(home, ".claude", "projects", "encoded");
  await fs.mkdir(sourceWorkspace, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });
  const records = [
    { parentUuid: null, type: "system", uuid: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: sourceWorkspace, sessionId: "session-claude-project-mapping", content: "system" },
    { parentUuid: "s1", type: "user", uuid: "u1", timestamp: "2026-01-01T00:00:01.000Z", cwd: sourceWorkspace, sessionId: "session-claude-project-mapping", message: { role: "user", content: "Claude 项目映射" } },
    { parentUuid: "u1", type: "assistant", uuid: "a1", timestamp: "2026-01-01T00:00:02.000Z", cwd: sourceWorkspace, sessionId: "session-claude-project-mapping", message: { role: "assistant", model: "claude-fixture", content: [{ type: "text", text: "Claude 完成" }] } },
  ];
  await fs.writeFile(path.join(projectDir, "session-claude-project-mapping.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
  const context = sourceContext(home);
  const read = await claudeCodeAdapter.readSession(context, {
    pluginId: claudeCodeAdapter.manifest.id,
    nativeId: "session-claude-project-mapping",
    metadata: { root: path.join(home, ".claude", "projects") },
  });
  return {
    ir: read.ir,
    sourceWorkspace,
    sourceProjectId: read.ir.session.projectRef?.stableProjectKey ?? "claude-source-project",
  };
}

async function sourceFixture(home: string, source: SourceName): Promise<SourceFixture> {
  if (source === "dsh") return dshFixture(home);
  if (source === "codex") return codexFixture(home);
  return claudeCodeFixture(home);
}

async function seedProject(home: string, ir: IR, workspace: string, projectId: string): Promise<void> {
  const conversationId = randomUUID();
  const trajectoryId = randomUUID();
  const title = `seed-${projectId}`;
  const timestamp = "2026-01-01T00:00:03.000Z";
  const build = buildNativeConversation(ir, { conversationId, trajectoryId, title, targetPath: workspace, projectId, timestamp });
  await installNativeConversation(path.join(home, ".gemini", "antigravity"), build, {
    conversationId,
    trajectoryId,
    title,
    targetPath: workspace,
    projectId,
    timestamp,
  });
}

async function commitPlan(ctx: any, plan: WritePlan, operationId: string) {
  const planHash = String(plan.extensions?.planHash);
  const operation = await adapter.beginWrite(ctx, plan, {
    operationId,
    idempotencyKey: `idem-${operationId}`,
    planHash,
  });
  const result = await adapter.commitWrite(ctx, operation, { planHash });
  return { operation, result, planHash };
}

async function summaryRow(home: string, nativeId: string): Promise<any> {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
  const db = new DatabaseSync(path.join(home, ".gemini", "antigravity", "conversation_summaries.db"), { readOnly: true });
  try {
    return db.prepare("SELECT project_id,workspace_uris FROM conversation_summaries WHERE conversation_id=?").get(nativeId);
  } finally {
    db.close();
  }
}

describe("Antigravity target project mapping", () => {
  it.each<SourceName>(["dsh", "codex", "claude-code"])("re-resolves %s source project reuse by target workspace through the full write chain", async (source) => {
    const home = await fs.mkdtemp(path.join(tmpdir(), `hb-antigravity-map-${source}-`));
    try {
      const ctx = antigravityContext(home);
      const fixture = await sourceFixture(home, source);
      const targetWorkspace = path.join(home, `${source}-target-workspace`);
      const targetProjectId = `antigravity-target-${source}`;
      await seedProject(home, fixture.ir, fixture.sourceWorkspace, fixture.sourceProjectId);
      await seedProject(home, fixture.ir, targetWorkspace, targetProjectId);

      const plan = await adapter.planWrite(ctx, {
        ir: fixture.ir,
        target: {
          pluginId: adapter.manifest.id,
          projectId: fixture.sourceProjectId,
          metadata: { targetProjectId: fixture.sourceProjectId },
        },
        options: { targetMode: "reuse-source-project", targetPath: targetWorkspace },
      });

      expect(plan.target.projectId).toBe(targetProjectId);
      expect(plan.target.metadata?.projectMapping).toMatchObject({
        strategy: "reuse-source-project",
        targetProjectId,
        workspacePath: targetWorkspace,
        outcome: "reused",
        degradedToOutsideOfProject: false,
      });
      expect(plan.target.metadata?.projectMapping).toMatchObject({ evidence: expect.arrayContaining(["source-project-id-ignored", "workspace-path"]) });
      expect(plan.extensions?.targetProjectId).toBe(targetProjectId);

      const { operation, result, planHash } = await commitPlan(ctx, plan, `op-map-${source}`);
      const journal = JSON.parse(await fs.readFile(journalPathFor(path.join(home, ".gemini", "antigravity"), operation.operationId), "utf8"));
      expect(journal.projectId).toBe(targetProjectId);
      expect(journal.projectMappingOutcome).toBe("reused");
      expect(result.target.projectId).toBe(targetProjectId);
      expect(result.verification?.ok).toBe(true);
      expect(result.verification?.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "project-id", ok: true, expected: targetProjectId, actual: targetProjectId }),
        expect.objectContaining({ name: "project-id.native", ok: true, expected: targetProjectId, actual: targetProjectId }),
        expect.objectContaining({ name: "project-mapping", ok: true }),
      ]));

      const row = await summaryRow(home, result.target.nativeId!);
      expect(row.project_id).toBe(targetProjectId);
      const native = readNativeConversation(path.join(home, ".gemini", "antigravity", "conversations", `${result.target.nativeId}.db`));
      expect(native.projectId).toBe(targetProjectId);
      expect(native.cwd).toBe(targetWorkspace);
      const verified = await adapter.verifySession(ctx, result.target, { planHash });
      expect(verified.ok).toBe(true);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  }, 20_000);

  it("degrades reuse-source-project to outside-of-project when only the source project id exists", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "hb-antigravity-map-outside-"));
    try {
      const ctx = antigravityContext(home);
      const fixture = await codexFixture(home);
      const targetWorkspace = path.join(home, "unbound-target-workspace");
      await seedProject(home, fixture.ir, fixture.sourceWorkspace, fixture.sourceProjectId);

      const plan = await adapter.planWrite(ctx, {
        ir: fixture.ir,
        target: { pluginId: adapter.manifest.id, projectId: fixture.sourceProjectId },
        options: { targetMode: "reuse-source-project", targetPath: targetWorkspace },
      });
      expect(plan.target.projectId).toBe(ANTIGRAVITY_OUTSIDE_PROJECT);
      expect(plan.target.metadata?.projectMapping).toMatchObject({ outcome: "outside-of-project", degradedToOutsideOfProject: true });
      expect(plan.degradations).toEqual(expect.arrayContaining([
        expect.objectContaining({ capability: "project.mapping", strategy: "text-fallback" }),
      ]));

      const { result } = await commitPlan(ctx, plan, "op-map-outside");
      expect(result.target.projectId).toBe(ANTIGRAVITY_OUTSIDE_PROJECT);
      expect(result.verification?.ok).toBe(true);
      expect((await summaryRow(home, result.target.nativeId!)).project_id).toBe(ANTIGRAVITY_OUTSIDE_PROJECT);
      const native = readNativeConversation(path.join(home, ".gemini", "antigravity", "conversations", `${result.target.nativeId}.db`));
      expect(native.projectId).toBe(ANTIGRAVITY_OUTSIDE_PROJECT);
      expect(native.cwd).toBe(targetWorkspace);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  }, 20_000);

  it("requires custom-path for choose-existing mismatches and degrades custom-path mismatches safely", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "hb-antigravity-map-mismatch-"));
    try {
      const ctx = antigravityContext(home);
      const fixture = await codexFixture(home);
      const targetWorkspace = path.join(home, "custom-target-workspace");
      await seedProject(home, fixture.ir, fixture.sourceWorkspace, fixture.sourceProjectId);

      await expect(adapter.planWrite(ctx, {
        ir: fixture.ir,
        target: { pluginId: adapter.manifest.id },
        options: { targetMode: "choose-existing", targetProjectId: fixture.sourceProjectId, targetPath: targetWorkspace },
      })).rejects.toMatchObject({
        code: "TARGET_WRITE_CONFLICT",
        message: expect.stringContaining("use custom-path"),
      });

      const plan = await adapter.planWrite(ctx, {
        ir: fixture.ir,
        target: { pluginId: adapter.manifest.id },
        options: { targetMode: "custom-path", targetProjectId: fixture.sourceProjectId, targetPath: targetWorkspace },
      });
      expect(plan.target.projectId).toBe(ANTIGRAVITY_OUTSIDE_PROJECT);
      expect(plan.target.metadata?.projectMapping).toMatchObject({ outcome: "outside-of-project", degradedToOutsideOfProject: true });
      const { result } = await commitPlan(ctx, plan, "op-map-custom-mismatch");
      expect(result.target.projectId).toBe(ANTIGRAVITY_OUTSIDE_PROJECT);
      expect(result.verification?.ok).toBe(true);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  }, 20_000);
});
