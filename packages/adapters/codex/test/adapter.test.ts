import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { IRSchema } from "@harnessbridge/protocol";
import adapter from "../src/index.js";
import { contentHash } from "../src/common.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function ctx(homeDir: string): any {
  return {
    homeDir,
    permissions: ["fs.read", "fs.write", "session.read", "session.write"],
    effectiveCapabilities: adapter.manifest.capabilities,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    reportProgress() {},
  };
}

async function fixture(): Promise<{ home: string; source: string; cwd: string }> {
  const home = await fs.mkdtemp(path.join(tmpdir(), "hb-codex-"));
  roots.push(home);
  const cwd = path.join(home, "workspace");
  const dir = path.join(home, ".codex", "sessions", "2026", "01", "01");
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  const source = path.join(dir, "rollout-2026-01-01T00-00-00-11111111-1111-1111-1111-111111111111.jsonl");
  const records = [
    { timestamp: "2026-01-01T00:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "11111111-1111-1111-1111-111111111111", session_id: "11111111-1111-1111-1111-111111111111", timestamp: "2026-01-01T00:00:00.000Z", cwd, cli_version: "test" } },
    { timestamp: "2026-01-01T00:00:00.100Z", ordinal: 1, type: "turn_context", payload: { cwd, model: "gpt-test" } },
    { timestamp: "2026-01-01T00:00:01.000Z", ordinal: 2, type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "运行命令" }] } },
    { timestamp: "2026-01-01T00:00:01.100Z", ordinal: 3, type: "event_msg", payload: { type: "user_message", message: "运行命令" } },
    { timestamp: "2026-01-01T00:00:02.000Z", ordinal: 4, type: "response_item", payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "开始" }] } },
    { timestamp: "2026-01-01T00:00:02.100Z", ordinal: 5, type: "response_item", payload: { type: "function_call", id: "fc1", call_id: "call-1", name: "shell", arguments: "{\"command\":\"pwd\"}" } },
    { timestamp: "2026-01-01T00:00:02.200Z", ordinal: 6, type: "response_item", payload: { type: "function_call_output", call_id: "call-1", output: "C:\\workspace" } },
    { timestamp: "2026-01-01T00:00:03.000Z", ordinal: 7, type: "response_item", payload: { type: "message", id: "a2", role: "assistant", content: [{ type: "output_text", text: "完成" }] } },
    { timestamp: "2026-01-01T00:00:03.100Z", ordinal: 8, type: "event_msg", payload: { type: "agent_message", message: "完成" } },
  ];
  await fs.writeFile(source, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return { home, source, cwd };
}

describe("Codex adapter", () => {
  it("preserves rollout record families without duplicate user messages", async () => {
    const { home, source, cwd } = await fixture();
    const context = ctx(home);
    const before = await fs.readFile(source);
    const page = await adapter.listSessions(context);
    expect(page.sessions).toHaveLength(1);

    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: page.sessions[0].nativeId, metadata: { root: page.sessions[0].metadata?.root } });
    expect(() => IRSchema.parse(read.ir)).not.toThrow();
    expect(read.ir.entries.filter((entry) => entry.role === "user")).toHaveLength(2);
    expect(read.ir.entries.flatMap((entry) => entry.blocks).filter((block) => block.type === "tool_call")).toHaveLength(1);
    expect(read.ir.entries.flatMap((entry) => entry.blocks).filter((block) => block.type === "tool_result")).toHaveLength(1);

    const targetRoot = path.join(home, "target");
    const plan = await adapter.planWrite(context, { ir: read.ir, target: { pluginId: adapter.manifest.id, nativeId: "22222222-2222-2222-2222-222222222222", metadata: { root: targetRoot, cwd } } });
    await expect(fs.access(targetRoot)).rejects.toThrow();
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-codex", idempotencyKey: "idem-codex", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(result.state).toBe("COMMITTED");
    expect(result.verification?.ok).toBe(true);

    const written = await fs.readFile(String(plan.extensions?.targetPath), "utf8");
    const types = written.trim().split("\n").map((line) => JSON.parse(line).type);
    expect(types).toContain("session_meta");
    expect(types).toContain("response_item");
    expect(types).toContain("event_msg");
    expect(await fs.readFile(source)).toEqual(before);

    const reread = await adapter.readSession(context, result.target);
    expect(reread.ir.entries.filter((entry) => entry.role === "user")).toHaveLength(2);
    expect((await adapter.resumePlan(context, result.target)).command?.argv).toEqual(["resume", "22222222-2222-2222-2222-222222222222"]);
  });

  it("reads zstd subagents as independent project-mode threads and ignores backups", async () => {
    const { home, cwd } = await fixture();
    const rootId = "11111111-1111-1111-1111-111111111111";
    const childId = "22222222-2222-2222-2222-222222222222";
    await fs.writeFile(path.join(home, ".codex", ".codex-global-state.json"), JSON.stringify({
      "local-projects": { "legacy-project": { id: "legacy-project", name: "Fixture Project", rootPaths: [cwd] } },
      "thread-project-assignments": { [rootId]: { projectKind: "local", projectId: "legacy-project" } },
      "projectless-thread-ids": [],
      "app-server-project-id-by-legacy-project-id-by-host": {},
    }));
    const childRecords = [
      { timestamp: "2026-01-01T00:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: childId, session_id: rootId, timestamp: "2026-01-01T00:00:00.000Z", cwd, cli_version: "test" } },
      { timestamp: "2026-01-01T00:00:01.000Z", ordinal: 1, type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "child task" }] } },
    ];
    const childPath = path.join(home, ".codex", "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-01-${childId}.jsonl.zst`);
    await fs.writeFile(childPath, zstdCompressSync(Buffer.from(childRecords.map((record) => JSON.stringify(record)).join("\n") + "\n")));
    const backupPath = path.join(home, ".codex", "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-02-${rootId}.backup.jsonl`);
    await fs.writeFile(backupPath, JSON.stringify(childRecords[0]) + "\n");

    const context = ctx(home);
    const page = await adapter.listSessions(context);
    expect(page.total).toBe(2);
    const child = page.sessions.find((session) => session.nativeId === childId);
    expect(child).toMatchObject({ sessionKind: "subagent", sessionMode: "project", projectRef: { stableProjectKey: "codex-project:legacy-project", name: "Fixture Project" } });
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: childId, metadata: { root: path.join(home, ".codex", "sessions") } });
    expect(read.ir.session.lineage?.parentSessionId).toBe(rootId);
    expect(read.ir.session.sessionMode).toBe("project");
  });

  it("preserves empty user entries across a native write roundtrip", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111", metadata: { root: path.join(home, ".codex", "sessions") } });
    const ir = IRSchema.parse({
      ...read.ir,
      entries: [
        ...read.ir.entries,
        { id: "empty-user", seq: read.ir.entries.length, role: "user", blocks: [] },
        { id: "empty-reasoning", seq: read.ir.entries.length + 1, role: "assistant", blocks: [{ type: "reasoning", visibility: "opaque" }] },
      ],
    });
    const plan = await adapter.planWrite(context, { ir, target: { pluginId: adapter.manifest.id, nativeId: "22222222-2222-2222-2222-222222222222", metadata: { root: path.join(home, "target-empty"), cwd } } });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-empty", idempotencyKey: "idem-empty", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    const reread = await adapter.readSession(context, result.target);
    expect(reread.ir.entries).toHaveLength(ir.entries.length);
  });

  it("binds a custom target workspace without creating it outside runtime roots", async () => {
    const { home } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111", metadata: { root: path.join(home, ".codex", "sessions") } });
    const targetRoot = path.join(home, "target-custom");
    const workspace = path.join(home, "workspaces", "custom-project");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "22222222-2222-2222-2222-222222222222", metadata: { root: targetRoot } },
      options: { targetMode: "custom-path", targetProjectId: "target-project", targetPath: workspace },
    });
    expect(plan.target.projectId).toBe("target-project");
    expect(plan.target.metadata).toMatchObject({ targetMode: "custom-path", targetProjectId: "target-project", targetPath: workspace });
    expect(plan.extensions?.cwd).toBe(workspace);

    const operation = await adapter.beginWrite(context, plan, { operationId: "op-custom", idempotencyKey: "idem-custom", planHash: String(plan.extensions?.planHash) });
    await expect(fs.access(workspace)).rejects.toThrow();
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(result.state).toBe("COMMITTED");
    const reread = await adapter.readSession(context, result.target);
    expect(reread.ir.session.cwd?.absolutePath).toBe(workspace);
  });

  it("uses a safe default approval policy and honors an explicit policy", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111", metadata: { root: path.join(home, ".codex", "sessions") } });
    const defaultPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "22222222-2222-2222-2222-222222222222", metadata: { root: path.join(home, "target-default"), cwd } },
    });
    const defaultOperation = await adapter.beginWrite(context, defaultPlan, { operationId: "op-default-policy", idempotencyKey: "idem-default-policy", planHash: String(defaultPlan.extensions?.planHash) });
    const defaultResult = await adapter.commitWrite(context, defaultOperation, { planHash: String(defaultPlan.extensions?.planHash) });
    const defaultRecords = (await fs.readFile(String(defaultPlan.extensions?.targetPath), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(defaultRecords.find((record) => record.type === "turn_context").payload).toMatchObject({ approval_policy: "on-request", sandbox_policy: { type: "workspace-write" } });
    expect(defaultResult.verification?.checks.find((check) => check.name === "approval-policy")?.ok).toBe(true);

    const explicitPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "33333333-3333-3333-3333-333333333333", metadata: { root: path.join(home, "target-explicit"), cwd } },
      options: { policy: { approvalPolicy: "on-failure", sandboxPolicy: { type: "read-only" } } },
    });
    const explicitOperation = await adapter.beginWrite(context, explicitPlan, { operationId: "op-explicit-policy", idempotencyKey: "idem-explicit-policy", planHash: String(explicitPlan.extensions?.planHash) });
    await adapter.commitWrite(context, explicitOperation, { planHash: String(explicitPlan.extensions?.planHash) });
    const explicitRecords = (await fs.readFile(String(explicitPlan.extensions?.targetPath), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(explicitRecords.find((record) => record.type === "turn_context").payload).toMatchObject({ approval_policy: "on-failure", sandbox_policy: { type: "read-only" } });
  });

  it("rolls back new writes and restores overwritten files after failed verification", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111", metadata: { root: path.join(home, ".codex", "sessions") } });
    const targetRoot = path.join(home, "target-rollback");
    const nativeId = "44444444-4444-4444-4444-444444444444";
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId, metadata: { root: targetRoot, cwd } },
    });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-rollback", idempotencyKey: "idem-rollback", planHash: String(plan.extensions?.planHash) });
    await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    await adapter.rollbackWrite!(context, operation);
    await expect(fs.access(String(plan.extensions?.targetPath))).rejects.toThrow();
    await expect(fs.access(String(plan.extensions?.manifestPath))).rejects.toThrow();

    const seedPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId, metadata: { root: targetRoot, cwd } },
    });
    const seedOperation = await adapter.beginWrite(context, seedPlan, { operationId: "op-seed", idempotencyKey: "idem-seed", planHash: String(seedPlan.extensions?.planHash) });
    await adapter.commitWrite(context, seedOperation, { planHash: String(seedPlan.extensions?.planHash) });
    const oldTarget = await fs.readFile(String(seedPlan.extensions?.targetPath));
    const oldManifest = await fs.readFile(String(seedPlan.extensions?.manifestPath));
    const changedIr = structuredClone(read.ir);
    changedIr.session.title = "覆盖后的 Codex 会话";
    const overwritePlan = await adapter.planWrite(context, {
      ir: changedIr,
      target: { pluginId: adapter.manifest.id, nativeId, metadata: { root: targetRoot, cwd } },
      options: { conflictPolicy: "overwrite" },
    });
    const overwriteOperation = await adapter.beginWrite(context, overwritePlan, { operationId: "op-overwrite", idempotencyKey: "idem-overwrite", planHash: String(overwritePlan.extensions?.planHash) });
    const journal = JSON.parse(await fs.readFile(overwriteOperation.journalToken, "utf8"));
    await fs.appendFile(journal.stagedPath, "corrupt\n");
    await expect(adapter.commitWrite(context, overwriteOperation, { planHash: String(overwritePlan.extensions?.planHash) })).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
    expect(await fs.readFile(String(overwritePlan.extensions?.targetPath))).toEqual(oldTarget);
    expect(await fs.readFile(String(overwritePlan.extensions?.manifestPath))).toEqual(oldManifest);
  }, 20_000);

  it("honors an aborted signal before staging", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111", metadata: { root: path.join(home, ".codex", "sessions") } });
    const targetRoot = path.join(home, "target-cancelled");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "55555555-5555-5555-5555-555555555555", metadata: { root: targetRoot, cwd } },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(adapter.beginWrite(context, plan, {
      operationId: "op-cancelled",
      idempotencyKey: "idem-cancelled",
      planHash: String(plan.extensions?.planHash),
      signal: controller.signal,
    })).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    await expect(fs.access(targetRoot)).rejects.toThrow();
  });

  it("uses session_index.jsonl thread names for list and read", async () => {
    const { home } = await fixture();
    await fs.writeFile(path.join(home, ".codex", "session_index.jsonl"), JSON.stringify({
      id: "11111111-1111-1111-1111-111111111111",
      thread_name: "Indexed Codex title",
      updated_at: "2026-01-02T00:00:00.000Z",
    }) + "\n");
    const context = ctx(home);
    const page = await adapter.listSessions(context);
    expect(page.sessions[0]?.title).toBe("Indexed Codex title");
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    expect(read.ir.session.title).toBe("Indexed Codex title");
  });

  it("decodes inline data-url images into portable assets", async () => {
    const { home, source, cwd } = await fixture();
    const record = { timestamp: "2026-01-01T00:00:04.000Z", ordinal: 9, type: "response_item", payload: { type: "message", id: "u-image", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" }] } };
    await fs.appendFile(source, JSON.stringify(record) + "\n");
    const read = await adapter.readSession(ctx(home), { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const asset = read.ir.assets.find((item) => item.kind === "image");
    expect(asset).toMatchObject({ mediaType: "image/png", size: 5, storage: { mode: "inline", inlineBase64: "aGVsbG8=" } });
    expect(read.ir.entries.flatMap((entry) => entry.blocks).some((block) => block.type === "image" && block.assetId === asset?.id)).toBe(true);
  });

  it("honors CODEX_HOME for discovery", async () => {
    const { home, source } = await fixture();
    const codexHome = path.join(home, "custom-codex");
    const target = path.join(codexHome, "sessions", "2026", "01", "01", path.basename(source));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target);
    const context = { ...ctx(home), env: { CODEX_HOME: codexHome } };
    const page = await adapter.listSessions(context);
    expect(page.sessions.map((session) => session.nativeId)).toContain("11111111-1111-1111-1111-111111111111");
  });

  it("returns a compatible warning for an unknown private schema version", async () => {
    const { home, source } = await fixture();
    const lines = (await fs.readFile(source, "utf8")).trim().split("\n");
    const first = JSON.parse(lines[0]);
    first.payload.schemaVersion = 99;
    lines[0] = JSON.stringify(first);
    await fs.writeFile(source, lines.join("\n") + "\n");
    const read = await adapter.readSession(ctx(home), { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111", metadata: { root: path.join(home, ".codex", "sessions") } });
    expect(read.ir.entries.length).toBeGreaterThan(0);
    expect(read.ir.degradations.find((item) => item.capability === "native_version_pinning")?.details).toMatchObject({ schemaVersion: "99", supportedSchemaVersion: 1 });
  });

  it("writes native cli metadata so default Codex source filters can list the session", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const targetRoot = path.join(home, "target-native-source");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "66666666-6666-6666-6666-666666666666", metadata: { root: targetRoot, cwd } },
    });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-native-source", idempotencyKey: "idem-native-source", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    const records = (await fs.readFile(String(plan.extensions?.targetPath), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(records.find((record) => record.type === "session_meta").payload).toMatchObject({
      source: "cli",
      cli_version: "test",
      model_provider: "openai",
    });
    expect(result.verification?.checks.find((check) => check.name === "native-source")?.ok).toBe(true);
  });

  it("preserves reasoning encryption, empty entries, tool errors and block order with distinct count semantics", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const ir = IRSchema.parse({
      ...read.ir,
      assets: [],
      degradations: [],
      entries: [
        { id: "reason-text", seq: 0, role: "assistant", blocks: [{ type: "reasoning", text: "思考", encrypted: "cipher", visibility: "plaintext" }, { type: "text", text: "before" }] },
        { id: "call-text", seq: 1, role: "assistant", blocks: [{ type: "tool_call", id: "call-order", name: "shell", arguments: { command: "pwd" } }, { type: "text", text: "after" }] },
        { id: "tool-error", seq: 2, role: "user", blocks: [{ type: "tool_result", toolCallId: "call-order", content: [{ type: "text", text: "boom" }], isError: true }] },
        { id: "empty-user", seq: 3, role: "user", blocks: [] },
        { id: "empty-reasoning", seq: 4, role: "assistant", blocks: [{ type: "reasoning", visibility: "opaque" }] },
      ],
    });
    const targetRoot = path.join(home, "target-symmetry");
    const plan = await adapter.planWrite(context, {
      ir,
      target: { pluginId: adapter.manifest.id, nativeId: "77777777-7777-7777-7777-777777777777", metadata: { root: targetRoot, cwd } },
    });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-symmetry", idempotencyKey: "idem-symmetry", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    const records = (await fs.readFile(String(plan.extensions?.targetPath), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const responseTypes = records.filter((record) => record.type === "response_item").map((record) => record.payload.type);
    expect(responseTypes).toEqual(["reasoning", "message", "function_call", "message", "function_call_output", "message", "reasoning"]);
    expect(records.some((record) => record.type === "event_msg" && record.payload.type === "agent_message" && record.payload.message.includes("思考"))).toBe(false);
    expect(records.find((record) => record.type === "turn_context").payload.summary).toBe("auto");
    expect(records.find((record) => record.type === "event_msg" && record.payload.type === "agent_reasoning").payload.text).toBe("思考");
    expect(records.find((record) => record.type === "response_item" && record.payload.type === "reasoning").payload).toMatchObject({
      summary: [{ type: "summary_text", text: "思考" }],
      content: [],
      encrypted_content: "cipher",
    });
    expect(records.find((record) => record.type === "response_item" && record.payload.type === "function_call_output").payload).toMatchObject({ call_id: "call-order", output: "boom", is_error: true });

    const reread = await adapter.readSession(context, result.target);
    const blocks = reread.ir.entries.flatMap((entry) => entry.blocks);
    expect(blocks.filter((block) => block.type === "reasoning")).toHaveLength(2);
    expect(blocks.find((block) => block.type === "reasoning" && block.text === "思考")).toMatchObject({ encrypted: "cipher" });
    expect(blocks.find((block) => block.type === "tool_result")).toMatchObject({ toolCallId: "call-order", isError: true });
    expect(reread.ir.entries.some((entry) => entry.role === "user" && entry.blocks.length === 0)).toBe(true);
    expect(reread.ir.entries.length).toBeGreaterThan(ir.entries.length);
    const manifest = JSON.parse(await fs.readFile(String(plan.extensions?.manifestPath), "utf8"));
    expect(manifest).toMatchObject({ sourceEntryCount: 5, targetRecordCount: records.length, parsedEntryCount: reread.ir.entries.length });
    expect(result.verification?.ok).toBe(true);
  });

  it("honors CODEX_HOME for write planning, commit and verification", async () => {
    const { home, cwd } = await fixture();
    const codexHome = path.join(home, "custom-codex-write");
    const context = { ...ctx(home), env: { CODEX_HOME: codexHome } };
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111", metadata: { root: path.join(home, ".codex", "sessions") } });
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "88888888-8888-8888-8888-888888888888", metadata: { cwd } },
    });
    expect(plan.extensions?.targetRoot).toBe(path.join(codexHome, "sessions"));
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-codex-home-write", idempotencyKey: "idem-codex-home-write", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(String(plan.extensions?.targetPath)).toContain(path.join(codexHome, "sessions"));
    expect(result.verification?.ok).toBe(true);
  });

  it("rejects a missing source after planning and a changed source after staging", async () => {
    const { home, source, cwd } = await fixture();
    const sourceBytes = await fs.readFile(source);
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const missingRoot = path.join(home, "target-missing-source");
    const missingPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "99999999-9999-9999-9999-999999999999", metadata: { root: missingRoot, cwd } },
    });
    await fs.rm(source);
    await expect(adapter.beginWrite(context, missingPlan, { operationId: "op-missing-source", idempotencyKey: "idem-missing-source", planHash: String(missingPlan.extensions?.planHash) })).rejects.toMatchObject({ code: "SOURCE_NOT_FOUND" });
    await expect(fs.access(missingRoot)).rejects.toThrow();
    await fs.writeFile(source, sourceBytes);

    const changedRoot = path.join(home, "target-changed-source");
    const changedPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", metadata: { root: changedRoot, cwd } },
    });
    const changedOperation = await adapter.beginWrite(context, changedPlan, { operationId: "op-changed-source", idempotencyKey: "idem-changed-source", planHash: String(changedPlan.extensions?.planHash) });
    await fs.appendFile(source, JSON.stringify({ timestamp: "2026-01-01T00:00:09.000Z", ordinal: 99, type: "event_msg", payload: { type: "task_complete" } }) + "\n");
    await expect(adapter.commitWrite(context, changedOperation, { planHash: String(changedPlan.extensions?.planHash) })).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    await expect(fs.access(String(changedPlan.extensions?.targetPath))).rejects.toThrow();
  });

  it("rejects a tampered target path even when the caller recomputes the plan hash", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const targetRoot = path.join(home, "target-tamper");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", metadata: { root: targetRoot, cwd } },
    });
    const outside = path.join(home, "outside-rollout.jsonl");
    const tampered = structuredClone(plan);
    tampered.extensions!.targetPath = outside;
    tampered.target.path = { ...tampered.target.path!, absolutePath: outside, original: outside, normalized: outside };
    const { planHash: _oldHash, ...extensions } = tampered.extensions!;
    tampered.extensions = { ...extensions, planHash: contentHash({ ...tampered, extensions }) };
    await expect(adapter.beginWrite(context, tampered, { operationId: "op-tamper", idempotencyKey: "idem-tamper", planHash: String(tampered.extensions.planHash) })).rejects.toMatchObject({ code: "INVALID_NATIVE_FORMAT" });
    await expect(fs.access(outside)).rejects.toThrow();
  });

  it("rejects invalid target ids and resolves omitted ids deterministically", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const targetRoot = path.join(home, "target-id");
    await expect(adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "not-a-uuid", metadata: { root: targetRoot, cwd } },
    })).rejects.toMatchObject({ code: "INVALID_NATIVE_FORMAT" });
    const first = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, metadata: { root: targetRoot, cwd } },
    });
    const second = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, metadata: { root: targetRoot, cwd } },
    });
    expect(first.target.nativeId).toBe("11111111-1111-1111-1111-111111111111");
    expect(first.extensions?.targetPath).toBe(second.extensions?.targetPath);
  });

  it("restores exact overwritten bytes on rollback after a successful commit", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const targetRoot = path.join(home, "target-overwrite-rollback");
    const nativeId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const seedPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId, metadata: { root: targetRoot, cwd } },
    });
    const seedOperation = await adapter.beginWrite(context, seedPlan, { operationId: "op-seed-success", idempotencyKey: "idem-seed-success", planHash: String(seedPlan.extensions?.planHash) });
    await adapter.commitWrite(context, seedOperation, { planHash: String(seedPlan.extensions?.planHash) });
    const oldTarget = await fs.readFile(String(seedPlan.extensions?.targetPath));
    const oldManifest = await fs.readFile(String(seedPlan.extensions?.manifestPath));
    const changedIr = structuredClone(read.ir);
    changedIr.session.title = "overwrite committed";
    const overwritePlan = await adapter.planWrite(context, {
      ir: changedIr,
      target: { pluginId: adapter.manifest.id, nativeId, metadata: { root: targetRoot, cwd } },
      options: { conflictPolicy: "overwrite" },
    });
    const overwriteOperation = await adapter.beginWrite(context, overwritePlan, { operationId: "op-overwrite-success", idempotencyKey: "idem-overwrite-success", planHash: String(overwritePlan.extensions?.planHash) });
    await adapter.commitWrite(context, overwriteOperation, { planHash: String(overwritePlan.extensions?.planHash) });
    expect(await fs.readFile(String(overwritePlan.extensions?.targetPath))).not.toEqual(oldTarget);
    await adapter.rollbackWrite!(context, overwriteOperation);
    expect(await fs.readFile(String(overwritePlan.extensions?.targetPath))).toEqual(oldTarget);
    expect(await fs.readFile(String(overwritePlan.extensions?.manifestPath))).toEqual(oldManifest);
    expect((await fs.readdir(path.dirname(String(overwritePlan.extensions?.targetPath)))).some((name) => name.includes(".bak"))).toBe(false);
  });

  it("fails verification for malformed rollouts and wrong target ids, and resumes path-only refs", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const targetRoot = path.join(home, "target-verify");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "dddddddd-dddd-dddd-dddd-dddddddddddd", metadata: { root: targetRoot, cwd } },
    });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-verify", idempotencyKey: "idem-verify", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    const wrongId = await adapter.verifySession(context, { ...result.target, nativeId: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee" });
    expect(wrongId.ok).toBe(false);
    expect(wrongId.checks.find((check) => check.name === "target-id")?.ok).toBe(false);

    const emptyPath = path.join(targetRoot, "empty.jsonl");
    await fs.writeFile(emptyPath, "");
    const empty = await adapter.verifySession(context, {
      ...result.target,
      nativeId: undefined,
      path: { ...result.target.path!, absolutePath: emptyPath, original: emptyPath, normalized: emptyPath },
    });
    expect(empty.ok).toBe(false);
    expect(empty.checks.find((check) => check.name === "session-meta")?.ok).toBe(false);

    const resume = await adapter.resumePlan(context, { pluginId: adapter.manifest.id, path: result.target.path, metadata: { root: targetRoot } });
    expect(resume.command?.argv).toEqual(["resume", "dddddddd-dddd-dddd-dddd-dddddddddddd"]);
    expect(resume.command?.cwd?.absolutePath).toBe(cwd);
  });

  it("keeps empty event reasoning and treats response reasoning as authoritative", async () => {
    const { home, source } = await fixture();
    await fs.appendFile(source, JSON.stringify({ timestamp: "2026-01-01T00:00:04.000Z", ordinal: 9, type: "event_msg", payload: { type: "agent_reasoning", text: "" } }) + "\n");
    const context = ctx(home);
    const first = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    expect(first.ir.entries.flatMap((entry) => entry.blocks).find((block) => block.type === "reasoning")).toMatchObject({ visibility: "opaque" });
    await fs.appendFile(source, [
      JSON.stringify({ timestamp: "2026-01-01T00:00:05.000Z", ordinal: 10, type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "native reasoning" }], content: [], encrypted_content: null } }),
      JSON.stringify({ timestamp: "2026-01-01T00:00:05.100Z", ordinal: 11, type: "event_msg", payload: { type: "agent_reasoning", text: "duplicate reasoning" } }),
    ].join("\n") + "\n");
    const second = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    expect(second.ir.entries.flatMap((entry) => entry.blocks).filter((block) => block.type === "reasoning")).toEqual([
      expect.objectContaining({ text: "native reasoning", encrypted: undefined }),
    ]);
  });

  it("writes the native session_index title and restores the exact prior index on rollback", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const targetRoot = path.join(home, "target-index");
    const indexPath = path.join(home, "session_index.jsonl");
    const previousIndex = JSON.stringify({ id: "other-thread", thread_name: "Other title", updated_at: "2026-01-01T00:00:00.000Z" }) + "\n";
    await fs.writeFile(indexPath, previousIndex);
    const ir = structuredClone(read.ir);
    ir.session.title = "Migrated Codex title";
    const plan = await adapter.planWrite(context, {
      ir,
      target: { pluginId: adapter.manifest.id, nativeId: "ffffffff-ffff-ffff-ffff-ffffffffffff", metadata: { root: targetRoot, cwd } },
    });
    expect(plan.extensions?.sessionIndexPath).toBe(indexPath);
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-index", idempotencyKey: "idem-index", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    const indexRecords = (await fs.readFile(indexPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(indexRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "other-thread", thread_name: "Other title" }),
      expect.objectContaining({ id: "ffffffff-ffff-ffff-ffff-ffffffffffff", thread_name: "Migrated Codex title" }),
    ]));
    expect(result.verification?.checks.find((check) => check.name === "session-index")?.ok).toBe(true);
    await adapter.rollbackWrite!(context, operation);
    expect(await fs.readFile(indexPath, "utf8")).toBe(previousIndex);
  });

  it("rejects a session_index changed after staging without publishing the rollout", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "11111111-1111-1111-1111-111111111111" });
    const targetRoot = path.join(home, "target-index-conflict");
    const indexPath = path.join(home, "session_index.jsonl");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "12121212-1212-1212-1212-121212121212", metadata: { root: targetRoot, cwd } },
    });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-index-conflict", idempotencyKey: "idem-index-conflict", planHash: String(plan.extensions?.planHash) });
    const concurrent = JSON.stringify({ id: "concurrent-thread", thread_name: "Concurrent title", updated_at: "2026-01-02T00:00:00.000Z" }) + "\n";
    await fs.writeFile(indexPath, concurrent);
    await expect(adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) })).rejects.toMatchObject({ code: "TARGET_WRITE_CONFLICT" });
    await expect(fs.access(String(plan.extensions?.targetPath))).rejects.toThrow();
    expect(await fs.readFile(indexPath, "utf8")).toBe(concurrent);
    await adapter.rollbackWrite!(context, operation);
    expect(await fs.readFile(indexPath, "utf8")).toBe(concurrent);
  });
});
