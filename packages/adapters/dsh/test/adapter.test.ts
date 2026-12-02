import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import * as zlib from "node:zlib";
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

function records(cwd: string) {
  return [
    { type: "session", version: 4, id: "session-dsh-1", cwd, createdAt: 1767225600000, isSeeded: true, origin: "user", delegationDepth: 0 },
    { type: "turn/start", seq: 0, time: 1767225600000, data: { turn: 1 } },
    { type: "step/start", seq: 1, time: 1767225600000, data: { turn: 1, step: 1 } },
    { type: "system/message", seq: 2, time: 1767225600000, surfaceOp: "append", data: { turn: 1, step: 1, message: { id: "sys", role: "system", content: [], source: { kind: "system-prompt" } } } },
    { type: "user/message", seq: 3, time: 1767225601000, surfaceOp: "append", data: { id: "u1", role: "user", content: [{ type: "text", text: "读取文件" }], source: { kind: "user" } } },
    { type: "assistant/message", seq: 4, time: 1767225602000, surfaceOp: "append", data: { turn: 1, step: 1, stream: [], message: { id: "a1", role: "assistant", content: [{ type: "text", text: "开始" }, { type: "tool-call", id: "call-1", name: "read", arguments: "{\"path\":\"a.txt\"}" }], source: { kind: "model", provider: "test", model: "dsh-test" } } } },
    { type: "tool/call", seq: 5, time: 1767225602100, data: { turn: 1, step: 1, callId: "call-1", name: "read", arguments: "{\"path\":\"a.txt\"}" } },
    { type: "tool/result", seq: 6, time: 1767225602200, surfaceOp: "append", sourceEventSeqs: [5], data: { turn: 1, step: 1, message: { id: "r1", role: "tool", source: { kind: "tool", callId: "call-1" }, toolCallId: "call-1", content: [{ type: "tool-result", toolCallId: "call-1", content: [{ type: "text", text: "ok" }], isError: false }] } } },
    { type: "step/end", seq: 7, time: 1767225602300, data: { turn: 1, step: 1 } },
    { type: "turn/end", seq: 8, time: 1767225603000, data: { turn: 1, reason: { kind: "completed" } } },
    { type: "session/title", seq: 9, time: 1767225603100, data: { title: "DSH 测试", messageSeqs: [3], source: { kind: "fallback" } } },
  ];
}

async function fixture(compressed = false): Promise<{ home: string; source: string; cwd: string }> {
  const home = await fs.mkdtemp(path.join(tmpdir(), "hb-dsh-"));
  roots.push(home);
  const cwd = path.join(home, "workspace");
  const dir = path.join(home, ".dsh", "sessions", "encoded", "session-dsh-1");
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  const source = path.join(dir, compressed ? "session.v4.jsonl.zstd" : "session.v4.jsonl");
  const lines = records(cwd).map((record) => JSON.stringify(record));
  if (compressed) {
    const compress = (zlib as unknown as { zstdCompressSync?: (value: string | Buffer) => Buffer }).zstdCompressSync;
    expect(compress).toBeTypeOf("function");
    const split = Math.floor(lines.length / 2);
    await fs.writeFile(source, Buffer.concat([compress!(lines.slice(0, split).join("\n") + "\n"), compress!(lines.slice(split).join("\n") + "\n")]));
  } else {
    await fs.writeFile(source, lines.join("\n") + "\n");
  }
  return { home, source, cwd };
}

describe("DSH adapter", () => {
  it("reads and writes V4 events with tool pairing and atomic manifest", async () => {
    const { home, source, cwd } = await fixture();
    const context = ctx(home);
    const before = await fs.readFile(source);
    const page = await adapter.listSessions(context);
    expect(page.sessions).toHaveLength(1);

    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-dsh-1", metadata: { root: page.sessions[0].metadata?.root } });
    expect(() => IRSchema.parse(read.ir)).not.toThrow();
    expect(read.ir.entries.flatMap((entry) => entry.blocks).filter((block) => block.type === "tool_call")).toHaveLength(1);
    expect(read.ir.entries.flatMap((entry) => entry.blocks).filter((block) => block.type === "tool_result")).toHaveLength(1);

    const targetRoot = path.join(home, "target");
    const plan = await adapter.planWrite(context, { ir: read.ir, target: { pluginId: adapter.manifest.id, nativeId: "session-imported", metadata: { root: targetRoot, cwd } } });
    await expect(fs.access(targetRoot)).rejects.toThrow();
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-dsh", idempotencyKey: "idem-dsh", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(result.state).toBe("COMMITTED");
    expect(result.verification?.ok).toBe(true);
    expect(await fs.readFile(source)).toEqual(before);

    const native = await fs.readFile(String(plan.extensions?.targetPath), "utf8");
    const nativeRecords = native.trim().split("\n").map((line) => JSON.parse(line));
    expect(nativeRecords[0]).toMatchObject({ type: "session", version: 4, id: "session-imported" });
    expect(nativeRecords[0].seq).toBeUndefined();
    expect(nativeRecords.some((record) => record.type === "tool/result" && record.sourceEventSeqs?.length === 1)).toBe(true);
    expect((await adapter.resumePlan(context, result.target)).command?.argv).toEqual(["resume", "session-imported"]);
  });

  it("decodes every frame in a concatenated zstd V4 log", async () => {
    const { home, source } = await fixture(true);
    const context = ctx(home);
    const page = await adapter.listSessions(context);
    expect(page.sessions).toHaveLength(1);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-dsh-1", path: page.sessions[0].path, metadata: { root: page.sessions[0].metadata?.root } });
    expect(read.ir.session.title).toBe("DSH 测试");
    expect(read.ir.entries.some((entry) => entry.role === "assistant")).toBe(true);
    expect(read.extensions?.filePath).toBeDefined();
    expect(source).toContain("session.v4.jsonl.zstd");
  });

  it("writes V4 zstd when the target policy requests compression", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-dsh-1", metadata: { root: path.join(home, ".dsh", "sessions") } });
    const targetRoot = path.join(home, "target-zstd");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "session-zstd", metadata: { root: targetRoot, cwd, policy: { compression: "zstd" } } },
    });
    expect(String(plan.extensions?.targetPath)).toMatch(/session\.v4\.jsonl\.zstd$/);
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-dsh-zstd", idempotencyKey: "idem-dsh-zstd", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(result.state).toBe("COMMITTED");
    expect(result.verification?.ok).toBe(true);
    const reread = await adapter.readSession(context, result.target);
    expect(reread.ir.extensions?.compression).toBe("zstd");
  });

  it("reads session titles from later zstd frames in large files", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "hb-dsh-multiframe-"));
    roots.push(home);
    const cwd = path.join(home, "workspace");
    const dir = path.join(home, ".dsh", "sessions", "encoded", "session-dsh-multi");
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });
    const source = path.join(dir, "session.v4.jsonl.zstd");
    const compress = (zlib as unknown as { zstdCompressSync?: (value: string | Buffer) => Buffer }).zstdCompressSync;
    expect(compress).toBeTypeOf("function");
    const session = { type: "session", version: 4, id: "session-dsh-multi", cwd, createdAt: 1767225600000, isSeeded: true, origin: "user", delegationDepth: 0 };
    const title = { type: "session/title", seq: 1, time: 1767225601000, data: { title: "多帧标题", messageSeqs: [], source: { kind: "fallback" } } };
    const padding = { type: "system/message", seq: 2, time: 1767225602000, data: { message: { role: "system", content: [{ type: "text", text: randomBytes(700000).toString("base64") }] } } };
    await fs.writeFile(source, Buffer.concat([
      compress!(JSON.stringify(session) + "\n"),
      compress!(JSON.stringify(title) + "\n"),
      compress!(JSON.stringify(padding) + "\n"),
    ]));
    expect((await fs.stat(source)).size).toBeGreaterThan(512 * 1024);
    const page = await adapter.listSessions(ctx(home), { includeSubagents: true });
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0].title).toBe("多帧标题");
    expect(page.sessions[0].projectRef?.name).toBe("workspace");
    expect(page.sessions[0].messageCount).toBeGreaterThan(0);
    expect(page.sessions[0].metadata?.discovery).toBe("frame-stream");
  });

  it("uses the final session title after later zstd frames", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "hb-dsh-final-title-"));
    roots.push(home);
    const cwd = path.join(home, "workspace");
    const dir = path.join(home, ".dsh", "sessions", "encoded", "session-dsh-final-title");
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });
    const source = path.join(dir, "session.v4.jsonl.zstd");
    const compress = (zlib as unknown as { zstdCompressSync?: (value: string | Buffer) => Buffer }).zstdCompressSync;
    expect(compress).toBeTypeOf("function");
    const firstFrame = [
      { type: "session", version: 4, id: "session-dsh-final-title", cwd, createdAt: 1767225600000, isSeeded: true, origin: "user", delegationDepth: 0 },
      { type: "user/message", seq: 1, time: 1767225601000, data: { role: "user", content: [{ type: "text", text: "旧标题" }] } },
      { type: "session/title", seq: 2, time: 1767225602000, data: { title: "旧标题", messageSeqs: [1], source: { kind: "fallback" } } },
    ].map((record) => JSON.stringify(record)).join("\n") + "\n";
    const paddingFrame = JSON.stringify({ type: "system/message", seq: 3, time: 1767225602500, data: { message: { role: "system", content: [{ type: "text", text: randomBytes(700000).toString("base64") }] } } }) + "\n";
    const finalFrame = JSON.stringify({ type: "session/title", seq: 4, time: 1767225603000, data: { title: "最终标题", messageSeqs: [1], source: { kind: "fallback" } } }) + "\n";
    await fs.writeFile(source, Buffer.concat([compress!(firstFrame), compress!(paddingFrame), compress!(finalFrame)]));

    const page = await adapter.listSessions(ctx(home));
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0].title).toBe("最终标题");
    expect(page.sessions[0].messageCount).toBe(2);
  });

  it("uses a valid user message as the prefix title fallback", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "hb-dsh-user-title-"));
    roots.push(home);
    const cwd = path.join(home, "workspace");
    const dir = path.join(home, ".dsh", "sessions", "encoded", "session-dsh-user-title");
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });
    const source = path.join(dir, "session.v4.jsonl.zstd");
    const compress = (zlib as unknown as { zstdCompressSync?: (value: string | Buffer) => Buffer }).zstdCompressSync;
    expect(compress).toBeTypeOf("function");
    const firstFrame = [
      { type: "session", version: 4, id: "session-dsh-user-title", cwd, createdAt: 1767225600000, isSeeded: true, origin: "user", delegationDepth: 0 },
      { type: "user/message", seq: 1, time: 1767225601000, data: { role: "user", content: [{ type: "text", text: "用户消息标题" }] } },
    ].map((record) => JSON.stringify(record)).join("\n") + "\n";
    const laterFrame = JSON.stringify({ type: "system/message", seq: 2, time: 1767225602000, data: { message: { role: "system", content: [{ type: "text", text: randomBytes(700000).toString("base64") }] } } }) + "\n";
    await fs.writeFile(source, Buffer.concat([compress!(firstFrame), compress!(laterFrame)]));
    expect((await fs.stat(source)).size).toBeGreaterThan(512 * 1024);

    const page = await adapter.listSessions(ctx(home));
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0].title).toBe("用户消息标题");
    expect(page.sessions[0].projectRef?.name).toBe("workspace");
  });

  it("streams a single zstd frame larger than 256 KiB", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "hb-dsh-large-frame-"));
    roots.push(home);
    const cwd = path.join(home, "workspace");
    const dir = path.join(home, ".dsh", "sessions", "encoded", "session-dsh-large-frame");
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });
    const source = path.join(dir, "session.v4.jsonl.zstd");
    const compress = (zlib as unknown as { zstdCompressSync?: (value: string | Buffer) => Buffer }).zstdCompressSync;
    expect(compress).toBeTypeOf("function");
    const sessionFrame = JSON.stringify({ type: "session", version: 4, id: "session-dsh-large-frame", cwd, createdAt: 1767225600000, isSeeded: true, origin: "user", delegationDepth: 0 }) + "\n";
    const titleLine = JSON.stringify({ type: "session/title", seq: 1, time: 1767225601000, data: { title: "大帧标题", messageSeqs: [], source: { kind: "fallback" } } }) + "\n";
    const paddingLine = JSON.stringify({ type: "system/message", seq: 2, time: 1767225602000, data: { message: { role: "system", content: [{ type: "text", text: randomBytes(700000).toString("base64") }] } } }) + "\n";
    const largeFrame = compress!(titleLine + paddingLine);
    expect(largeFrame.length).toBeGreaterThan(256 * 1024);
    await fs.writeFile(source, Buffer.concat([compress!(sessionFrame), largeFrame]));

    const page = await adapter.listSessions(ctx(home));
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0].title).toBe("大帧标题");
    expect(page.sessions[0].messageCount).toBe(1);
    expect(page.sessions[0].metadata?.degradation).toBeUndefined();
  });

  it("degrades a truncated single zstd frame without aborting listSessions", async () => {
    const { home, source } = await fixture(true);
    const bytes = await fs.readFile(source);
    await fs.writeFile(source, bytes.subarray(0, bytes.length - 1));

    const page = await adapter.listSessions(ctx(home));
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0].metadata?.degradation).toBeTypeOf("string");
  });

  it("degrades a valid zstd log with a truncated tail frame", async () => {
    const { home, source } = await fixture(true);
    const valid = await fs.readFile(source);
    const compress = (zlib as unknown as { zstdCompressSync?: (value: string | Buffer) => Buffer }).zstdCompressSync;
    expect(compress).toBeTypeOf("function");
    const tail = compress!(Buffer.from('{"type":"system/message"'));
    await fs.writeFile(source, Buffer.concat([valid, tail.subarray(0, tail.length - 1)]));

    const page = await adapter.listSessions(ctx(home));
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0].metadata?.degradation).toBeTypeOf("string");
  });

  it("parses UTF-8 characters split across stream chunks", async () => {
    const { home, source, cwd } = await fixture(false);
    const sessionLine = JSON.stringify({ type: "session", version: 4, id: "session-dsh-1", cwd, createdAt: 1767225600000, isSeeded: true, origin: "user", delegationDepth: 0 }) + "\n";
    const titleLine = JSON.stringify({ type: "session/title", seq: 2, time: 1767225602000, data: { title: "跨块标题", messageSeqs: [], source: { kind: "fallback" } } }) + "\n";
    const prefix = '{"type":"system/message","data":{"message":{"role":"system","content":[{"type":"text","';
    const suffix = '"}]}}}\n';
    const paddingLength = 65535 - Buffer.byteLength(prefix);
    const systemLine = prefix + "a".repeat(paddingLength) + "汉" + suffix;
    await fs.writeFile(source, sessionLine + systemLine + titleLine);

    const page = await adapter.listSessions(ctx(home));
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0].title).toBe("跨块标题");
    expect(page.sessions[0].metadata?.degradation).toBeUndefined();
  });

  it("keeps list and read identity stable for edge records", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "hb-dsh-edge-"));
    roots.push(home);
    const cwd = path.join(home, "workspace");
    const dir = path.join(home, ".dsh", "sessions", "encoded", "session-dsh-edge");
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });
    const source = path.join(dir, "session.v4.jsonl");
    const lines = [
      { type: "session/title", seq: 0, time: 1767225600000, data: { title: "Good" } },
      { type: "session/title", seq: 1, time: 1767225600001, data: { title: "session-dsh-edge" } },
      { type: "session", version: 4, id: "bad id", cwd, createdAt: 1767225600000, isSeeded: true, origin: "user", delegationDepth: 0 },
      { type: "tool/call", seq: 2, time: 1767225601000, data: { callId: "", name: "read", arguments: "{}" } },
      { type: "tool/call", seq: 3, time: 1767225601001, data: { callId: "", name: "read", arguments: "{}" } },
      { type: "user/message", seq: 4, time: 1767225602000, data: { role: "user", content: [{ type: "text", text: "hello" }] } },
    ];
    await fs.writeFile(source, lines.map((line) => JSON.stringify(line)).join("\n"));

    const page = await adapter.listSessions(ctx(home));
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0].nativeId).toBe("session-dsh-edge");
    expect(page.sessions[0].title).toBe("Good");
    expect(page.sessions[0].messageCount).toBe(2);
    const read = await adapter.readSession(ctx(home), { pluginId: adapter.manifest.id, nativeId: page.sessions[0].nativeId, path: page.sessions[0].path, metadata: { root: page.sessions[0].metadata?.root } });
    expect(read.ir.session.id).toBe("session-dsh-edge");
    expect(read.ir.session.title).toBe("Good");
  });

  it("degrades an oversized streamed JSONL record instead of buffering it", async () => {
    const { home, source, cwd } = await fixture(true);
    const compress = (zlib as unknown as { zstdCompressSync?: (value: string | Buffer) => Buffer }).zstdCompressSync;
    expect(compress).toBeTypeOf("function");
    const session = { type: "session", version: 4, id: "session-dsh-1", cwd, createdAt: 1767225600000, isSeeded: true, origin: "user", delegationDepth: 0 };
    const oversized = {
      type: "user/message",
      seq: 1,
      time: 1767225601000,
      data: { role: "user", content: [{ type: "text", text: "a".repeat(16 * 1024 * 1024 + 1) }] },
    };
    await fs.writeFile(source, compress!(JSON.stringify(session) + "\n" + JSON.stringify(oversized) + "\n"));

    const read = await adapter.readSession(ctx(home), {
      pluginId: adapter.manifest.id,
      nativeId: "session-dsh-1",
      metadata: { root: path.join(home, ".dsh", "sessions") },
    });
    expect(read.extensions?.degraded).toBe(true);
    expect(read.degradations?.[0]?.details?.code).toBe("QUOTA_EXCEEDED");
  });

  it("degrades a corrupt zstd file without aborting listSessions", async () => {
    const { home } = await fixture();
    const dir = path.join(home, ".dsh", "sessions", "encoded", "session-dsh-corrupt");
    await fs.mkdir(dir, { recursive: true });
    const source = path.join(dir, "session.v4.jsonl.zstd");
    await fs.writeFile(source, randomBytes(600 * 1024));

    const page = await adapter.listSessions(ctx(home));
    expect(page.sessions).toHaveLength(2);
    const corrupt = page.sessions.find((session) => session.nativeId === "session-dsh-corrupt");
    expect(corrupt).toBeDefined();
    expect(corrupt?.title).toBe("未命名会话");
    expect(corrupt?.metadata?.degradation).toBeTypeOf("string");
  });

  it("blocks migration when a corrupt source returns an error degradation", async () => {
    const { home, source, cwd } = await fixture(true);
    const bytes = await fs.readFile(source);
    await fs.writeFile(source, bytes.subarray(0, bytes.length - 1));
    const context = ctx(home);
    const page = await adapter.listSessions(context);
    const read = await adapter.readSession(context, {
      pluginId: adapter.manifest.id,
      nativeId: "session-dsh-1",
      path: page.sessions[0].path,
      metadata: { root: page.sessions[0].metadata?.root },
    });
    expect(read.extensions).toMatchObject({ degraded: true, migratable: false });
    expect(read.ir.degradations[0]).toMatchObject({ strategy: "error", severity: "error" });
    const targetRoot = path.join(home, "blocked-target");
    await expect(adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "blocked", metadata: { root: targetRoot, cwd } },
    })).rejects.toMatchObject({ code: "SOURCE_DEGRADED" });
    await expect(fs.access(targetRoot)).rejects.toThrow();
  });

  it("rolls back a committed new session and restores an overwritten session after failed verification", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-dsh-1", metadata: { root: path.join(home, ".dsh", "sessions") } });
    const targetRoot = path.join(home, "target-rollback");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "session-rollback", metadata: { root: targetRoot, cwd } },
    });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-rollback", idempotencyKey: "idem-rollback", planHash: String(plan.extensions?.planHash) });
    await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    await adapter.rollbackWrite!(context, operation);
    await expect(fs.access(String(plan.extensions?.targetPath))).rejects.toThrow();
    await expect(fs.access(String(plan.extensions?.manifestPath))).rejects.toThrow();

    const seedPlan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "session-overwrite", metadata: { root: targetRoot, cwd } },
    });
    const seedOperation = await adapter.beginWrite(context, seedPlan, { operationId: "op-seed-overwrite", idempotencyKey: "idem-seed-overwrite", planHash: String(seedPlan.extensions?.planHash) });
    await adapter.commitWrite(context, seedOperation, { planHash: String(seedPlan.extensions?.planHash) });
    const oldTarget = await fs.readFile(String(seedPlan.extensions?.targetPath));
    const oldManifest = await fs.readFile(String(seedPlan.extensions?.manifestPath));
    const changedIr = structuredClone(read.ir);
    changedIr.session.title = "覆盖后的标题";
    const overwritePlan = await adapter.planWrite(context, {
      ir: changedIr,
      target: { pluginId: adapter.manifest.id, nativeId: "session-overwrite", metadata: { root: targetRoot, cwd } },
      options: { conflictPolicy: "overwrite" },
    });
    const overwriteOperation = await adapter.beginWrite(context, overwritePlan, { operationId: "op-overwrite", idempotencyKey: "idem-overwrite", planHash: String(overwritePlan.extensions?.planHash) });
    const journal = JSON.parse(await fs.readFile(overwriteOperation.journalToken, "utf8"));
    await fs.appendFile(journal.stagedPath, "corrupt\n");
    await expect(adapter.commitWrite(context, overwriteOperation, { planHash: String(overwritePlan.extensions?.planHash) })).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
    expect(await fs.readFile(String(overwritePlan.extensions?.targetPath))).toEqual(oldTarget);
    expect(await fs.readFile(String(overwritePlan.extensions?.manifestPath))).toEqual(oldManifest);
    expect((await fs.readdir(path.dirname(String(overwritePlan.extensions?.targetPath)))).some((name) => name.includes(".bak"))).toBe(false);
  }, 20_000);

  it("honors an aborted signal before staging", async () => {
    const { home, cwd } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-dsh-1", metadata: { root: path.join(home, ".dsh", "sessions") } });
    const targetRoot = path.join(home, "target-cancelled");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "session-cancelled", metadata: { root: targetRoot, cwd } },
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

  it("degrades an unknown native schema version with V4-compatible mapping", async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), "hb-dsh-schema-"));
    roots.push(home);
    const cwd = path.join(home, "workspace");
    const dir = path.join(home, ".dsh", "sessions", "encoded", "session-dsh-v5");
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });
    const source = path.join(dir, "session.v5.jsonl");
    const nativeRecords = records(cwd);
    nativeRecords[0] = { ...nativeRecords[0], version: 5 };
    await fs.writeFile(source, nativeRecords.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const context = ctx(home);
    const page = await adapter.listSessions(context);
    expect(page.sessions[0]?.metadata).toMatchObject({ nativeSchemaVersion: 5 });
    expect(page.sessions[0]?.metadata?.degradation).toContain("V4-compatible");
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-dsh-v5", path: page.sessions[0].path, metadata: { root: page.sessions[0].metadata?.root } });
    expect(read.ir.degradations.find((item) => item.capability === "native_version_pinning")?.details).toMatchObject({ nativeSchemaVersion: 5, supportedSchemaVersion: 4 });
  });

  it("binds a custom target path and project id through verification", async () => {
    const { home } = await fixture();
    const context = ctx(home);
    const read = await adapter.readSession(context, { pluginId: adapter.manifest.id, nativeId: "session-dsh-1", metadata: { root: path.join(home, ".dsh", "sessions") } });
    const targetRoot = path.join(home, "target-custom");
    const workspace = path.join(home, "workspaces", "custom-project");
    const plan = await adapter.planWrite(context, {
      ir: read.ir,
      target: { pluginId: adapter.manifest.id, nativeId: "session-custom", metadata: { root: targetRoot } },
      options: { targetMode: "custom-path", targetProjectId: "project-dsh", targetPath: workspace },
    });
    expect(plan.target.projectId).toBe("project-dsh");
    expect(plan.target.metadata).toMatchObject({ targetProjectId: "project-dsh", targetPath: workspace, targetPathExplicit: true });
    expect(plan.extensions).toMatchObject({ cwd: workspace, targetProjectId: "project-dsh", targetPathExplicit: true });
    const operation = await adapter.beginWrite(context, plan, { operationId: "op-custom", idempotencyKey: "idem-custom", planHash: String(plan.extensions?.planHash) });
    const result = await adapter.commitWrite(context, operation, { planHash: String(plan.extensions?.planHash) });
    expect(result.verification?.checks.find((check) => check.name === "workspace.bound")?.ok).toBe(true);
    expect(result.verification?.checks.find((check) => check.name === "project-id")?.ok).toBe(true);
  });
});
