import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createCursorFixture, hashFile } from "../test/fixture.mjs";

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workspaceRoot = path.resolve(pluginRoot, "../..");
const manifestPath = path.join(pluginRoot, "plugin.json");
const entryPath = path.join(pluginRoot, "dist", "index.js");
const pluginJson = JSON.parse(await fs.readFile(manifestPath, "utf8"));
const loaded = await import(pathToFileURL(entryPath).href);
const { adapter, manifest, default: defaultExport } = loaded;

assert.ok(adapter && manifest, "dist/index.js must export adapter and manifest");
assert.equal(defaultExport, adapter, "dist/index.js default export must equal adapter");
assert.ok(isDeepStrictEqual(pluginJson, manifest), "plugin.json and adapter.manifest must be deeply equal");
assert.equal(manifest.id, "com.harnessbridge.plugin.cursor");
assert.equal(manifest.version, "0.1.0");
assert.equal(manifest.extensions?.readOnly, true);
assert.equal(manifest.extensions?.nativeWrite, "unsupported");
assert.ok(!manifest.capabilities.includes("write"));
assert.ok(!manifest.capabilities.includes("resume.native"));
assert.ok(!manifest.permissions.includes("session.write"));
assert.ok(!manifest.permissions.includes("fs.write"));

const requiredMethods = [
  "detect",
  "listSessions",
  "readSession",
  "planWrite",
  "beginWrite",
  "commitWrite",
  "verifySession",
  "resumePlan",
  "rollbackWrite",
  "operationStatus",
  "cancelOperation",
  "dispose",
];
for (const method of requiredMethods) assert.equal(typeof adapter[method], "function", `adapter missing ${method}`);

const source = await fs.readFile(entryPath, "utf8");
const importPattern = /\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g;
const nonBuiltinImports = [...source.matchAll(importPattern)]
  .map((match) => match[1])
  .filter((specifier) => !specifier.startsWith("node:"));
assert.deepEqual(nonBuiltinImports, [], "dist/index.js must be self-contained");

const scratchRoot = path.join(workspaceRoot, "_scratch");
await fs.mkdir(scratchRoot, { recursive: true });
const temp = await fs.mkdtemp(path.join(scratchRoot, `cursor-plugin-verify-${randomUUID()}-`));

const noopAssetClient = {
  baseUrl: "",
  async upload() { throw new Error("unused"); },
  async head() { throw new Error("unused"); },
  async get() { throw new Error("unused"); },
  async putChunk() { throw new Error("unused"); },
  async complete() { throw new Error("unused"); },
  async delete() { throw new Error("unused"); },
};

try {
  const fixture = await createCursorFixture(temp);
  const before = {
    db: await hashFile(fixture.dbPath),
    workspace: await hashFile(path.join(fixture.workspaceRoot, fixture.workspaceId, "workspace.json")),
    product: await hashFile(path.join(fixture.installRoot, "resources", "app", "product.json")),
  };
  const ctx = {
    manifest,
    assetClient: noopAssetClient,
    signal: new AbortController().signal,
    permissions: manifest.permissions,
    effectiveCapabilities: manifest.capabilities,
    env: {
      CURSOR_USER_DIR: fixture.userRoot,
      CURSOR_INSTALL_DIR: fixture.installRoot,
      CURSOR_VERSION: "3.31.15",
    },
    homeDir: temp,
    reportProgress() {},
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };

  const detection = await adapter.detect(ctx);
  assert.equal(detection.installed, true);
  assert.equal(detection.healthy, true);
  assert.equal(detection.version, "3.31.15");
  assert.equal(detection.metadata?.composerSchemaVersion, 18);
  assert.equal(detection.metadata?.bubbleSchemaVersion, 3);

  const page = await adapter.listSessions(ctx, { limit: 100 });
  assert.equal(page.total, 1);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].nativeId, fixture.composerId);
  assert.equal(page.sessions[0].projectRef?.stableProjectKey, "cursor:ws-1");

  const read = await adapter.readSession(ctx, fixture.ref);
  assert.equal(read.ir.session.source.nativeId, fixture.composerId);
  assert.equal(read.ir.session.source.nativeVersion, "3.31.15");
  assert.equal(read.ir.session.cwd?.absolutePath, fixture.workspacePath);
  assert.equal(read.ir.entries.length, 5);
  assert.equal(read.ir.extensions?.cursor?.orderSource, "composerConvHeaders");
  assert.equal(read.ir.extensions?.cursor?.targetRecordCount, 5);
  assert.ok(!read.ir.extensions?.cursor?.rawBubbleIds.includes("x1"));
  assert.ok(read.ir.entries.some((entry) => entry.role === "user" && entry.blocks.some((block) => block.type === "text" && block.text === "hello cursor")));
  assert.ok(read.ir.entries.some((entry) => entry.role === "assistant" && entry.blocks.some((block) => block.type === "text" && block.text === "hello from assistant")));
  assert.ok(read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_call" && block.name === "read_file_v2" && block.id === "call-1")));
  assert.ok(read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_result" && block.toolCallId === "call-1")));
  assert.ok(read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "reasoning" && block.text === "reasoning text" && block.visibility === "plaintext")));
  assert.ok(read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "reasoning" && block.visibility === "opaque" && block.signature === "opaque-signature")));
  assert.equal(read.ir.assets.length, 2);
  assert.ok(read.ir.assets.some((asset) => asset.kind === "image" && asset.storage.mode === "inline"));
  assert.ok(read.ir.assets.some((asset) => asset.name === "notes.txt" && asset.storage.mode === "reference"));

  const sourceRevision = read.ir.session.source.sourceRevision?.value;
  assert.match(sourceRevision, /^[a-f0-9]{64}$/);
  const sourceVerify = await adapter.verifySession(ctx, fixture.ref, { sourceRevisionHash: sourceRevision });
  assert.equal(sourceVerify.ok, true);

  const plan = await adapter.planWrite(ctx, {
    ir: read.ir,
    target: { pluginId: manifest.id, nativeId: "handoff-target", metadata: { root: fixture.userRoot } },
    sourceRevisionHash: sourceRevision,
  });
  assert.equal(plan.mode, "handoff");
  assert.equal(plan.extensions?.nativeWrite, false);
  assert.equal(plan.source.pluginId, manifest.id);
  assert.equal(plan.source.path?.absolutePath, fixture.dbPath);
  assert.ok(plan.degradations?.some((item) => item.capability === "write" && item.severity === "error"));
  assert.match(plan.extensions?.handoffContent, /hello cursor/);

  const operation = await adapter.beginWrite(ctx, plan, {
    operationId: "op-verify",
    idempotencyKey: "idem-verify",
    planHash: plan.extensions.planHash,
  });
  assert.equal(operation.state, "STAGED");
  const repeated = await adapter.beginWrite(ctx, plan, {
    operationId: "op-verify",
    idempotencyKey: "idem-verify",
    planHash: plan.extensions.planHash,
  });
  assert.equal(repeated.journalToken, operation.journalToken);
  const status = await adapter.operationStatus(ctx, operation.operationId);
  assert.equal(status.state, "STAGED");

  let commitError;
  try {
    await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  } catch (error) {
    commitError = error;
  }
  assert.equal(commitError?.domainCode, "CAPABILITY_UNAVAILABLE");

  const writeVerify = await adapter.verifySession(ctx, fixture.ref, { planHash: plan.extensions.planHash });
  assert.equal(writeVerify.ok, false);
  assert.ok(writeVerify.checks.some((check) => check.name === "native-write-committed" && check.ok === false));

  const resume = await adapter.resumePlan(ctx, fixture.ref, { mode: "native" });
  assert.equal(resume.mode, "handoff");
  assert.equal(resume.extensions?.nativeResume, false);
  assert.match(resume.handoff?.content, /hello from assistant/);

  const rollback = await adapter.rollbackWrite(ctx, operation);
  assert.equal(rollback.ok, true);
  const cancelled = await adapter.cancelOperation(ctx, operation.operationId);
  assert.equal(cancelled.ok, true);

  const after = {
    db: await hashFile(fixture.dbPath),
    workspace: await hashFile(path.join(fixture.workspaceRoot, fixture.workspaceId, "workspace.json")),
    product: await hashFile(path.join(fixture.installRoot, "resources", "app", "product.json")),
  };
  assert.deepEqual(after, before, "Cursor fixtures changed during read/plan/begin/commit/verify/rollback");

  console.log(JSON.stringify({
    ok: true,
    pluginId: manifest.id,
    version: manifest.version,
    selfContained: true,
    manifestMatchesPluginJson: true,
    methods: requiredMethods,
    detection: { installed: detection.installed, healthy: detection.healthy, version: detection.version },
    sessions: page.total,
    entries: read.ir.entries.length,
    assets: read.ir.assets.length,
    orderSource: read.ir.extensions?.cursor?.orderSource,
    writeMode: plan.mode,
    commitDomainCode: commitError.domainCode,
    sourceVerifyOk: sourceVerify.ok,
    nativeWriteVerifyOk: writeVerify.ok,
    rollbackOk: rollback.ok,
    fixturesUnchanged: true,
  }, null, 2));
} finally {
  adapter.dispose?.();
  await fs.rm(temp, { recursive: true, force: true });
}
