import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { IRSchema, type IR } from "@harnessbridge/protocol";
import codexAdapter from "../../codex/src/index.js";
import adapter from "../src/index.js";
import { journalPathFor, sha256, toPathRef } from "../src/common.js";

const READY_PROCESSES = [
  { pid: 41_001, name: "Antigravity.exe" },
  { pid: 41_002, name: "language_server.exe" },
];

async function makeContext(home: string) {
  const dataRoot = path.join(home, ".gemini", "antigravity");
  return {
    homeDir: home,
    env: { ANTIGRAVITY_HOME: dataRoot },
    runtimeProbe: { processes: [], probeHub: async () => false },
  } as any;
}

async function makeInstalledContext(home: string, options: { hubPid?: number; hubAgeMs?: number; reachable?: boolean; processes?: typeof READY_PROCESSES } = {}) {
  const localAppData = path.join(home, "local");
  const installDir = path.join(localAppData, "Programs", "Antigravity");
  const languageServer = path.join(installDir, "resources", "bin", "language_server.exe");
  const appExecutable = path.join(installDir, "Antigravity.exe");
  await mkdir(path.dirname(languageServer), { recursive: true });
  await writeFile(appExecutable, "fake antigravity", "utf8");
  await writeFile(languageServer, "fake language server", "utf8");
  const dataRoot = path.join(home, "data");
  const daemonDir = path.join(dataRoot, "daemon");
  await mkdir(daemonDir, { recursive: true });
  const hubPath = path.join(daemonDir, "hub_test.json");
  await writeFile(hubPath, JSON.stringify({ httpPort: 43_210, csrfToken: "hub-token", pid: options.hubPid ?? 41_002 }), "utf8");
  if (options.hubAgeMs) {
    const modified = new Date(Date.now() - options.hubAgeMs);
    await utimes(hubPath, modified, modified);
  }
  return {
    homeDir: home,
    env: {
      ANTIGRAVITY_HOME: dataRoot,
      LOCALAPPDATA: localAppData,
      PROGRAMFILES: path.join(home, "program-files"),
      "PROGRAMFILES(X86)": path.join(home, "program-files-x86"),
    },
    runtimeProbe: {
      processes: options.processes ?? READY_PROCESSES,
      probeHub: async () => options.reachable ?? true,
    },
  } as any;
}

async function codexFixture(root: string): Promise<{ ir: IR; cwd: string; sourcePath: string }> {
  const cwd = path.join(root, "workspace");
  const sessions = path.join(root, ".codex", "sessions", "2026", "01", "01");
  await mkdir(cwd, { recursive: true });
  await mkdir(sessions, { recursive: true });
  const sourcePath = path.join(sessions, "rollout-2026-01-01T00-00-00-11111111-1111-1111-1111-111111111111.jsonl");
  const records = [
    { timestamp: "2026-01-01T00:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "11111111-1111-1111-1111-111111111111", session_id: "11111111-1111-1111-1111-111111111111", timestamp: "2026-01-01T00:00:00.000Z", cwd, cli_version: "fixture" } },
    { timestamp: "2026-01-01T00:00:00.100Z", ordinal: 1, type: "turn_context", payload: { cwd, model: "gpt-fixture" } },
    { timestamp: "2026-01-01T00:00:00.200Z", ordinal: 2, type: "response_item", payload: { type: "message", id: "s1", role: "developer", content: [{ type: "input_text", text: "system fixture" }] } },
    { timestamp: "2026-01-01T00:00:01.000Z", ordinal: 3, type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "运行 pwd" }] } },
    { timestamp: "2026-01-01T00:00:01.100Z", ordinal: 4, type: "response_item", payload: { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "private thinking" }], encrypted_content: "opaque" } },
    { timestamp: "2026-01-01T00:00:02.000Z", ordinal: 5, type: "response_item", payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "开始执行" }] } },
    { timestamp: "2026-01-01T00:00:02.100Z", ordinal: 6, type: "response_item", payload: { type: "function_call", id: "fc1", call_id: "call-1", name: "shell", arguments: "{\"command\":\"pwd\"}" } },
    { timestamp: "2026-01-01T00:00:02.200Z", ordinal: 7, type: "response_item", payload: { type: "function_call_output", call_id: "call-1", output: "C:\\workspace" } },
    { timestamp: "2026-01-01T00:00:03.000Z", ordinal: 8, type: "response_item", payload: { type: "message", id: "a2", role: "assistant", content: [{ type: "output_text", text: "完成" }] } },
  ];
  await writeFile(sourcePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
  const context = { homeDir: root } as any;
  const read = await codexAdapter.readSession(context, {
    pluginId: codexAdapter.manifest.id,
    nativeId: "11111111-1111-1111-1111-111111111111",
    metadata: { root: path.join(root, ".codex", "sessions") },
  });
  return { ir: read.ir, cwd, sourcePath };
}

async function commitFixture(ctx: any, ir: IR, targetPath: string, operationId = "op-native") {
  const plan = await adapter.planWrite(ctx, {
    ir,
    target: { pluginId: adapter.manifest.id },
    options: { targetPath },
    sourceRevisionHash: ir.session.source.fingerprint?.value,
  });
  const planHash = String(plan.extensions?.planHash);
  const operation = await adapter.beginWrite(ctx, plan, {
    operationId,
    idempotencyKey: `idem-${operationId}`,
    planHash,
  });
  const result = await adapter.commitWrite(ctx, operation, { planHash });
  return { plan, operation, result, planHash };
}

describe("Antigravity adapter", () => {
  it("exposes native SQLite capabilities and detects an empty home", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "hb-antigravity-empty-"));
    try {
      const context = {
        homeDir: home,
        env: {
          ANTIGRAVITY_HOME: path.join(home, ".gemini", "antigravity"),
          LOCALAPPDATA: path.join(home, "local"),
          PROGRAMFILES: path.join(home, "program-files"),
          "PROGRAMFILES(X86)": path.join(home, "program-files-x86"),
          ANTIGRAVITY_EXE: path.join(home, "missing-antigravity.exe"),
          ANTIGRAVITY_AGENTAPI_EXE: path.join(home, "missing-language-server.exe"),
          ANTIGRAVITY_LANGUAGE_SERVER_EXE: path.join(home, "missing-language-server.exe"),
        },
        runtimeProbe: { processes: [], probeHub: async () => false },
      } as any;
      const detection = await adapter.detect(context);
      expect(adapter.manifest.id).toBe("com.harnessbridge.adapter.antigravity");
      expect(adapter.manifest.capabilities).toContain("resume.native");
      expect(adapter.manifest.capabilities).not.toContain("write");
      expect(adapter.manifest.extensions).toMatchObject({ format: "sqlite", nativeWrite: "optional-plugin:com.harnessbridge.plugin.antigravity-native" });
      expect(detection.installed).toBe(false);
      expect(detection.healthy).toBe(false);
      expect(detection.metadata).toMatchObject({ running: false, languageServerRunning: false, writeStrategy: "native-sqlite", contentFormat: "ir", nativeFormat: "antigravity-sqlite" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("detects common install paths, a running language server, and a fresh pid-matched hub", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "hb-antigravity-detect-"));
    try {
      const context = await makeInstalledContext(home, { hubAgeMs: 10 * 24 * 60 * 60 * 1000 });
      const detection = await adapter.detect(context);
      expect(detection.installed).toBe(true);
      expect(detection.healthy).toBe(true);
      expect(detection.executable).toBe(path.join(home, "local", "Programs", "Antigravity", "Antigravity.exe"));
      expect(detection.metadata).toMatchObject({
        running: true,
        antigravityRunning: true,
        languageServerRunning: true,
        hub: { fresh: true, reachable: true, pid: 41_002 },
        writeStrategy: "native-sqlite",
        contentFormat: "ir",
        nativeFormat: "antigravity-sqlite",
        migrationLevel: "native",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("marks a stale hub with a dead language-server pid unhealthy", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "hb-antigravity-stale-"));
    try {
      const context = await makeInstalledContext(home, { hubPid: 999_999, hubAgeMs: 10 * 24 * 60 * 60 * 1000 });
      const detection = await adapter.detect(context);
      expect(detection.installed).toBe(true);
      expect(detection.healthy).toBe(false);
      expect(detection.metadata).toMatchObject({ running: true, hub: { fresh: false, reachable: true, pid: 999_999 } });
      expect(detection.limitations?.join(" ")).toContain("stale");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("writes Codex IR into native SQLite, verifies steps directly, reads back, and rolls back", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "hb-antigravity-native-roundtrip-"));
    try {
      const ctx = await makeContext(home);
      const { ir, cwd, sourcePath } = await codexFixture(home);
      const sourceBefore = await readFile(sourcePath);
      const targetPath = path.join(home, "target-workspace");
      const { plan, operation, result, planHash } = await commitFixture(ctx, ir, targetPath, "op-codex-native");
      expect(plan.mode).toBe("native");
      expect(plan.extensions).toMatchObject({
        nativeFormat: "antigravity-sqlite",
        writeStrategy: "native-sqlite",
        contentFormat: "ir",
        migrationLevel: "native",
      });
      expect(plan.extensions?.content).toBeUndefined();
      expect(plan.losses.length).toBeGreaterThan(0);
      expect(result.state).toBe("COMMITTED");
      expect(result.verification?.ok).toBe(true);
      expect(result.verification?.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "sqlite.integrity", ok: true }),
        expect.objectContaining({ name: "sqlite.trajectory", ok: true }),
        expect.objectContaining({ name: "steps.readable", ok: true }),
        expect.objectContaining({ name: "content.projection", ok: true }),
        expect.objectContaining({ name: "session.listed", ok: true }),
      ]));
      expect(result.target.nativeId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(await readFile(sourcePath)).toEqual(sourceBefore);

      const targetRoot = path.join(home, ".gemini", "antigravity");
      await expect(readFile(path.join(targetRoot, "brain", result.target.nativeId!, "transcript.jsonl"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      const page = await adapter.listSessions(ctx, { search: "运行 pwd" });
      expect(page.total).toBe(1);
      expect(page.sessions[0]?.nativeId).toBe(result.target.nativeId);

      const read = await adapter.readSession(ctx, result.target);
      expect(read.extensions).toMatchObject({ nativeFormat: "antigravity-sqlite", stepCount: 6 });
      const text = read.ir.entries.flatMap((entry) => entry.blocks.map((block) => block.type === "text" ? block.text : "")).join("\n");
      expect(text).toContain("运行 pwd");
      expect(text).toContain("开始执行");
      expect(text).toContain("完成");
      const blocks = read.ir.entries.flatMap((entry) => entry.blocks);
      expect(blocks.filter((block) => block.type === "tool_call")).toEqual([
        expect.objectContaining({ type: "tool_call", id: "call-1", name: "shell", arguments: { command: "pwd" } }),
      ]);
      expect(blocks.filter((block) => block.type === "tool_result")).toEqual([
        expect.objectContaining({ type: "tool_result", toolCallId: "call-1", isError: false }),
      ]);
      expect(read.ir.degradations).toEqual([]);

      const verified = await adapter.verifySession(ctx, result.target, { planHash });
      expect(verified.ok).toBe(true);
      expect(verified.checks.find((check) => check.name === "content.projection")?.ok).toBe(true);

      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
      const summaries = new DatabaseSync(path.join(targetRoot, "conversation_summaries.db"), { readOnly: true });
      try {
        const row = summaries.prepare("SELECT workspace_uris,raw_summary,app_data_dir FROM conversation_summaries WHERE conversation_id=?").get(result.target.nativeId);
        expect(JSON.parse(row.workspace_uris)[0]).toBe(pathToFileURL(targetPath).href);
        expect(row.app_data_dir).toBe("antigravity");
        expect(Buffer.from(row.raw_summary).length).toBeGreaterThan(0);
      } finally {
        summaries.close();
      }

      const manifestPath = String(result.target.metadata?.manifestPath);
      await adapter.rollbackWrite(ctx, operation);
      expect((await adapter.listSessions(ctx)).total).toBe(0);
      await expect(readFile(path.join(targetRoot, "conversations", `${result.target.nativeId}.db`))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(manifestPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      const journal = JSON.parse(await readFile(journalPathFor(targetRoot, operation.operationId), "utf8"));
      expect(journal.state).toBe("ROLLED_BACK");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 20_000);

  it("honors custom target paths and rejects an existing project bound to another workspace", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "hb-antigravity-project-"));
    try {
      const ctx = await makeContext(home);
      const { ir } = await codexFixture(home);
      const workspaceA = path.join(home, "workspace-a");
      const { operation, result } = await commitFixture(ctx, ir, workspaceA, "op-project-seed");
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
      const db = new DatabaseSync(path.join(home, ".gemini", "antigravity", "conversation_summaries.db"), { readOnly: false });
      db.prepare("UPDATE conversation_summaries SET project_id=? WHERE conversation_id=?").run("project-existing", result.target.nativeId);
      db.close();
      const matching = await adapter.planWrite(ctx, {
        ir,
        target: { pluginId: adapter.manifest.id },
        options: { targetMode: "choose-existing", targetProjectId: "project-existing", targetPath: workspaceA },
      });
      expect(matching.target.projectId).toBe("project-existing");
      await expect(adapter.planWrite(ctx, {
        ir,
        target: { pluginId: adapter.manifest.id },
        options: { targetMode: "choose-existing", targetProjectId: "project-existing", targetPath: path.join(home, "workspace-b") },
      })).rejects.toMatchObject({ code: "TARGET_WRITE_CONFLICT" });
      await adapter.rollbackWrite(ctx, operation);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("honors aborted signals before staging and before native installation", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "hb-antigravity-cancel-"));
    try {
      const ctx = await makeContext(home);
      const { ir } = await codexFixture(home);
      const targetPath = path.join(home, "target-workspace");
      const plan = await adapter.planWrite(ctx, {
        ir,
        target: { pluginId: adapter.manifest.id },
        options: { targetPath },
        sourceRevisionHash: ir.session.source.fingerprint?.value,
      });
      const planHash = String(plan.extensions?.planHash);
      const aborted = new AbortController();
      aborted.abort();
      await expect(adapter.beginWrite(ctx, plan, {
        operationId: "op-cancelled-before-begin",
        idempotencyKey: "idem-cancelled-before-begin",
        planHash,
        signal: aborted.signal,
      })).rejects.toMatchObject({ domainCode: "OPERATION_CANCELLED" });
      const operation = await adapter.beginWrite(ctx, plan, {
        operationId: "op-cancelled-before-commit",
        idempotencyKey: "idem-cancelled-before-commit",
        planHash,
      });
      await expect(adapter.commitWrite(ctx, operation, { planHash, signal: aborted.signal })).rejects.toMatchObject({ domainCode: "OPERATION_CANCELLED" });
      expect((await adapter.listSessions(ctx)).total).toBe(0);
      await adapter.rollbackWrite(ctx, operation);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("returns a compatible warning for an unknown private schema user_version", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "hb-antigravity-schema-"));
    try {
      const ctx = await makeContext(home);
      const { ir } = await codexFixture(home);
      const targetPath = path.join(home, "target-workspace");
      const { operation, result } = await commitFixture(ctx, ir, targetPath, "op-schema");
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as any;
      const db = new DatabaseSync(path.join(home, ".gemini", "antigravity", "conversation_summaries.db"), { readOnly: false });
      db.exec("PRAGMA user_version = 7");
      db.close();
      const read = await adapter.readSession(ctx, result.target);
      expect(read.ir.degradations.find((item) => item.capability === "native_version_pinning")?.details).toMatchObject({ userVersion: 7 });
      expect(read.extensions?.nativeSchemaUserVersion).toBe(7);
      await adapter.rollbackWrite(ctx, operation);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("keeps source fingerprint validation and idempotent begin behavior", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "hb-antigravity-idempotent-"));
    try {
      const ctx = await makeContext(home);
      const { ir, sourcePath } = await codexFixture(home);
      const plan = await adapter.planWrite(ctx, {
        ir,
        target: { pluginId: adapter.manifest.id },
        options: { targetPath: path.join(home, "target-workspace") },
        sourceRevisionHash: sha256(await readFile(sourcePath)),
      });
      const planHash = String(plan.extensions?.planHash);
      const operation = await adapter.beginWrite(ctx, plan, { operationId: "op-idem", idempotencyKey: "idem", planHash });
      const repeated = await adapter.beginWrite(ctx, plan, { operationId: "op-idem", idempotencyKey: "idem", planHash });
      expect(repeated.state).toBe("STAGED");
      expect(repeated.journalToken).toBe(operation.journalToken);
      await adapter.rollbackWrite(ctx, operation);
      await writeFile(sourcePath, "changed\n", "utf8");
      await expect(adapter.beginWrite(ctx, plan, { operationId: "op-changed", idempotencyKey: "idem-changed", planHash })).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
