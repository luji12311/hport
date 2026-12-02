import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { IRSchema } from "@harnessbridge/protocol";
import adapter from "../src/index.js";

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
  const home = await fs.mkdtemp(path.join(tmpdir(), "hb-claude-"));
  roots.push(home);
  const cwd = path.join(home, "workspace");
  const project = path.join(home, ".claude", "projects", "encoded");
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  const source = path.join(project, "session-1.jsonl");
  const records = [
    { parentUuid: null, type: "system", uuid: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd, sessionId: "session-1", content: "system" },
    { parentUuid: "s1", type: "user", uuid: "u1", timestamp: "2026-01-01T00:00:01.000Z", cwd, sessionId: "session-1", message: { role: "user", content: "读取文件" } },
    { parentUuid: "u1", type: "assistant", uuid: "a1", timestamp: "2026-01-01T00:00:02.000Z", cwd, sessionId: "session-1", message: { role: "assistant", model: "claude-test", content: [{ type: "thinking", thinking: "先读" }, { type: "tool_use", id: "call-1", name: "read", input: { path: "a.txt" } }] } },
    { parentUuid: "a1", type: "user", uuid: "u2", timestamp: "2026-01-01T00:00:03.000Z", cwd, sessionId: "session-1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: [{ type: "text", text: "ok" }], is_error: false }] } },
    { parentUuid: "u2", type: "assistant", uuid: "a2", timestamp: "2026-01-01T00:00:04.000Z", cwd, sessionId: "session-1", message: { role: "assistant", model: "claude-test", content: [{ type: "text", text: "完成" }] } },
  ];
  await fs.writeFile(source, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return { home, source, cwd };
}

describe("Claude Code adapter", () => {
  it("discovers, reads, plans, atomically writes, verifies and resumes", async () => {
    const { home, source, cwd } = await fixture();
    const context = ctx(home);
    const before = await fs.readFile(source);

    const page = await adapter.listSessions(context);
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0].nativeId).toBe("session-1");

    const read = await adapter.readSession(context, page.sessions[0].path ? { pluginId: adapter.manifest.id, nativeId: "session-1", path: page.sessions[0].path, metadata: { root: page.sessions[0].metadata?.root } } : { pluginId: adapter.manifest.id, nativeId: "session-1" });
    expect(() => IRSchema.parse(read.ir)).not.toThrow();
    expect(read.ir.entries.flatMap((entry) => entry.blocks).filter((block) => block.type === "tool_call")).toHaveLength(1);
    expect(read.ir.entries.flatMap((entry) => entry.blocks).filter((block) => block.type === "tool_result")).toHaveLength(1);

    const targetRoot = path.join(home, "target");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "imported-1", metadata: { root: targetRoot, cwd } },
      options: { conflictPolicy: "skip" },
    });
    await expect(fs.access(targetRoot)).rejects.toThrow();

    const operation = await adapter.beginWrite(context, plan, {
      operationId: "op-1",
      idempotencyKey: "idem-1",
      planHash: String(plan.extensions?.planHash),
    });
    expect(operation.state).toBe("STAGED");
    await expect(fs.access(String(plan.extensions?.targetPath))).rejects.toThrow();

    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(result.state).toBe("COMMITTED");
    expect(result.verification?.ok).toBe(true);
    await expect(fs.access(String(plan.extensions?.targetPath))).resolves.toBeUndefined();
    await expect(fs.access(String(plan.extensions?.manifestPath))).resolves.toBeUndefined();
    expect(await fs.readFile(source)).toEqual(before);

    const resume = await adapter.resumePlan(context, result.target);
    expect(resume.command?.argv).toEqual(["--resume", "imported-1"]);
  });

  it("verifies target entry count when assistant tool results are split into user records", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-1", metadata: { root: path.join(home, ".claude", "projects") } });
    const ir = structuredClone(read.ir);
    const resultEntry = ir.entries.find((entry) => entry.blocks.some((block) => block.type === "tool_result"));
    const resultBlock = resultEntry?.blocks.find((block) => block.type === "tool_result");
    const assistantEntry = ir.entries.find((entry) => entry.blocks.some((block) => block.type === "tool_call"));
    expect(resultBlock).toBeTruthy();
    expect(assistantEntry).toBeTruthy();
    ir.entries = ir.entries.filter((entry) => entry !== resultEntry);
    assistantEntry!.blocks.push(resultBlock!);
    ir.entries.forEach((entry, index) => { entry.seq = index; });
    const targetRoot = path.join(home, "target-split");
    const plan = await adapter.planWrite(context, { ir, target: { pluginId: adapter.manifest.id, nativeId: "split-1", metadata: { root: targetRoot, cwd } } });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-split", idempotencyKey: "idem-split", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(result.state).toBe("COMMITTED");
    expect(result.verification?.checks.find((check) => check.name === "entry-count")?.ok).toBe(true);
  });

  it("writes Claude desktop session metadata and removes it on rollback", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const desktopRoot = path.join(home, "AppData", "Local", "Claude-3p", "claude-code-sessions", "account", "00000000-0000-4000-8000-000000000001");
    await fs.mkdir(desktopRoot, { recursive: true });
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-1", metadata: { root: path.join(home, ".claude", "projects") } });
    const targetRoot = path.join(home, "target-desktop");
    const plan = await adapter.planWrite(context, { ir: read.ir, target: { pluginId: adapter.manifest.id, nativeId: "desktop-1", metadata: { root: targetRoot, cwd } } });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-desktop", idempotencyKey: "idem-desktop", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(result.verification?.checks.find((check) => check.name === "desktop-metadata")?.ok).toBe(true);
    const metadataFiles = (await fs.readdir(desktopRoot)).filter((name) => name.startsWith("local_") && name.endsWith(".json"));
    expect(metadataFiles).toHaveLength(1);
    const metadata = JSON.parse(await fs.readFile(path.join(desktopRoot, metadataFiles[0]), "utf8"));
    expect(metadata).toMatchObject({ cliSessionId: "desktop-1", cwd, title: read.ir.session.title, titleSource: "user" });
    expect(metadata.sessionId).toBe(metadataFiles[0].replace(/\.json$/, ""));
    await adapter.rollbackWrite!(context, operation);
    expect((await fs.readdir(desktopRoot)).filter((name) => name.startsWith("local_") && name.endsWith(".json"))).toHaveLength(0);
  });

  it("uses a custom target path as the workspace and preserves the target project", async () => {
    const { home } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-1", metadata: { root: path.join(home, ".claude", "projects") } });
    const targetRoot = path.join(home, "target-custom");
    const workspace = path.join(home, "workspaces", "custom-project");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "imported-custom", metadata: { root: targetRoot } },
      options: { targetMode: "custom-path", targetProjectId: "target-project", targetPath: workspace },
    });
    expect(plan.target.projectId).toBe("target-project");
    expect(plan.target.metadata).toMatchObject({ targetMode: "custom-path", targetProjectId: "target-project", targetPath: workspace });
    expect(plan.extensions?.cwd).toBe(workspace);

    const operation = await adapter.beginWrite(context, plan, { operationId: "op-custom", idempotencyKey: "idem-custom", planHash: String(plan.extensions?.planHash) });
    await expect(fs.access(workspace)).resolves.toBeUndefined();
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(result.state).toBe("COMMITTED");
    const reread = await adapter.readSession(context, result.target);
    expect(reread.ir.session.cwd?.absolutePath).toBe(workspace);
  });

  it("resolves an existing target project id to its workspace", async () => {
    const { home } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-1", metadata: { root: path.join(home, ".claude", "projects") } });
    const targetRoot = path.join(home, "target-existing");
    const workspace = path.join(home, "workspaces", "existing-project");
    const seedPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "existing-1", metadata: { root: targetRoot } },
      options: { targetMode: "custom-path", targetPath: workspace },
    });
    const seedOperation = await adapter.beginWrite(context, seedPlan, { operationId: "op-seed", idempotencyKey: "idem-seed", planHash: String(seedPlan.extensions?.planHash) });
    await adapter.commitWrite(context, seedOperation, { planHash: String(seedPlan.extensions?.planHash) });

    const page = await adapter.listSessions(context, { filters: { root: targetRoot } });
    const projectId = page.sessions[0]?.projectRef?.stableProjectKey;
    expect(projectId).toBeTruthy();
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "imported-existing", metadata: { root: targetRoot } },
      options: { targetMode: "choose-existing", targetProjectId: projectId },
    });
    expect(plan.extensions?.cwd).toBe(workspace);
    expect(plan.target.projectId).toBe(projectId);
  });

  it("rejects staging when the source fingerprint changed after planning", async () => {
    const { home, source, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-1", metadata: { root: path.join(home, ".claude", "projects") } });
    const targetRoot = path.join(home, "target");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "imported-2", metadata: { root: targetRoot, cwd } },
    });
    await fs.appendFile(source, JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId: "session-1", content: "changed" }) + "\n");
    await expect(adapter.beginWrite(context, plan, { operationId: "op-changed", idempotencyKey: "idem-changed", planHash: String(plan.extensions?.planHash) })).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    await expect(fs.access(targetRoot)).rejects.toThrow();
  });

  it("rolls back new writes and restores overwritten files after failed verification", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-1", metadata: { root: path.join(home, ".claude", "projects") } });
    const targetRoot = path.join(home, "target-rollback");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "rollback-1", metadata: { root: targetRoot, cwd } },
    });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-rollback", idempotencyKey: "idem-rollback", planHash: String(plan.extensions?.planHash) });
    await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    await adapter.rollbackWrite!(context, operation);
    await expect(fs.access(String(plan.extensions?.targetPath))).rejects.toThrow();
    await expect(fs.access(String(plan.extensions?.manifestPath))).rejects.toThrow();

    const seedPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "overwrite-1", metadata: { root: targetRoot, cwd } },
    });
    const seedOperation = await adapter.beginWrite(context, seedPlan, { operationId: "op-seed", idempotencyKey: "idem-seed", planHash: String(seedPlan.extensions?.planHash) });
    await adapter.commitWrite(context, seedOperation, { planHash: String(seedPlan.extensions?.planHash) });
    const oldTarget = await fs.readFile(String(seedPlan.extensions?.targetPath));
    const oldManifest = await fs.readFile(String(seedPlan.extensions?.manifestPath));
    const changedIr = structuredClone(read.ir);
    changedIr.session.title = "覆盖后的 Claude 会话";
    const overwritePlan = await adapter.planWrite(context, {
      ir: changedIr,
      target: { pluginId: adapter.manifest.id, nativeId: "overwrite-1", metadata: { root: targetRoot, cwd } },
      options: { conflictPolicy: "overwrite" },
    });
    const overwriteOperation = await adapter.beginWrite(context, overwritePlan, { operationId: "op-overwrite", idempotencyKey: "idem-overwrite", planHash: String(overwritePlan.extensions?.planHash) });
    const journal = JSON.parse(await fs.readFile(overwriteOperation.journalToken, "utf8"));
    await fs.appendFile(journal.stagedPath, "corrupt\n");
    await expect(adapter.commitWrite(context, overwriteOperation, { planHash: String(overwritePlan.extensions?.planHash) })).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
    expect(await fs.readFile(String(overwritePlan.extensions?.targetPath))).toEqual(oldTarget);
    expect(await fs.readFile(String(overwritePlan.extensions?.manifestPath))).toEqual(oldManifest);
  }, 20_000);

  it("rejects a choose-existing project paired with a different target path", async () => {
    const { home } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-1", metadata: { root: path.join(home, ".claude", "projects") } });
    const targetRoot = path.join(home, "target-existing");
    const workspace = path.join(home, "workspaces", "existing-project");
    const seedPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "existing-1", metadata: { root: targetRoot } },
      options: { targetMode: "custom-path", targetPath: workspace },
    });
    const seedOperation = await adapter.beginWrite(context, seedPlan, { operationId: "op-seed", idempotencyKey: "idem-seed", planHash: String(seedPlan.extensions?.planHash) });
    await adapter.commitWrite(context, seedOperation, { planHash: String(seedPlan.extensions?.planHash) });
    const projectId = (await adapter.listSessions(context, { filters: { root: targetRoot } })).sessions[0]?.projectRef?.stableProjectKey;
    await expect(adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "imported-existing", metadata: { root: targetRoot } },
      options: { targetMode: "choose-existing", targetProjectId: projectId, targetPath: path.join(home, "workspaces", "other-project") },
    })).rejects.toMatchObject({ code: "TARGET_WRITE_CONFLICT" });
  });

  it("honors an aborted signal before staging", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-1", metadata: { root: path.join(home, ".claude", "projects") } });
    const targetRoot = path.join(home, "target-cancelled");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "cancelled-1", metadata: { root: targetRoot, cwd } },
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

  it("uses sessions-index metadata and discovers index-only sessions", async () => {
    const { home, source, cwd } = await fixture();
    const project = path.dirname(source);
    await fs.writeFile(path.join(project, "sessions-index.json"), JSON.stringify({
      version: 1,
      entries: [
        { sessionId: "session-1", fullPath: source, summary: "Indexed title", firstPrompt: "读取文件", messageCount: 5, projectPath: cwd, sessionCwd: cwd, modified: "2026-01-02T00:00:00.000Z" },
        { sessionId: "session-missing", fullPath: path.join(project, "session-missing.jsonl"), summary: "Missing but indexed", messageCount: 2, projectPath: cwd, sessionCwd: cwd },
      ],
    }));
    const context = ctx(home);
    const page = await adapter.listSessions(context);
    expect(page.total).toBe(2);
    expect(page.sessions.find((session) => session.nativeId === "session-1")?.title).toBe("Indexed title");
    expect(page.sessions.find((session) => session.nativeId === "session-missing")?.sourcePresence).toBe("missing");
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-1" });
    expect(read.ir.session.title).toBe("Indexed title");
  });

  it("decodes inline base64 images into portable assets", async () => {
    const { home, source, cwd } = await fixture();
    const record = { parentUuid: null, type: "user", uuid: "u-image", timestamp: "2026-01-01T00:00:05.000Z", cwd, sessionId: "session-1", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } }] } };
    await fs.appendFile(source, JSON.stringify(record) + "\n");
    const read = await adapter.readSession(ctx(home), { pluginId: adapter.manifest.id, nativeId: "session-1" });
    const asset = read.ir.assets.find((item) => item.kind === "image");
    expect(asset).toMatchObject({ mediaType: "image/png", size: 5, storage: { mode: "inline", inlineBase64: "aGVsbG8=" } });
    expect(read.ir.entries.flatMap((entry) => entry.blocks).some((block) => block.type === "image" && block.assetId === asset?.id)).toBe(true);
  });

  it("honors CLAUDE_CONFIG_DIR for discovery", async () => {
    const { home, source } = await fixture();
    const configDir = path.join(home, "custom-claude");
    const target = path.join(configDir, "projects", "encoded", "session-1.jsonl");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target);
    const context = { ...ctx(home), env: { CLAUDE_CONFIG_DIR: configDir } };
    const page = await adapter.listSessions(context);
    expect(page.sessions.map((session) => session.nativeId)).toContain("session-1");
  });

  it("returns a compatible warning for an unknown private schema version", async () => {
    const { home, source } = await fixture();
    const lines = (await fs.readFile(source, "utf8")).trim().split("\n");
    const first = JSON.parse(lines[0]);
    lines[0] = JSON.stringify({ ...first, schemaVersion: 99 });
    await fs.writeFile(source, lines.join("\n") + "\n");
    const read = await adapter.readSession(ctx(home), { pluginId: adapter.manifest.id, nativeId: "session-1", metadata: { root: path.join(home, ".claude", "projects") } });
    expect(read.ir.entries.length).toBeGreaterThan(0);
    expect(read.ir.degradations.find((item) => item.capability === "native_version_pinning")?.details).toMatchObject({ schemaVersion: "99", supportedSchemaVersion: 1 });
  });
});
