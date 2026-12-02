import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifestPath = path.join(pluginRoot, "plugin.json");
const entryPath = path.join(pluginRoot, "dist", "index.js");
const pluginFile = JSON.parse(await fs.readFile(manifestPath, "utf8"));
const { entrypoint, ...manifestFile } = pluginFile;
const loaded = await import(pathToFileURL(entryPath).href);
const { adapter, manifest, default: defaultExport } = loaded;

if (!adapter || !manifest) throw new Error("dist/index.js must export adapter and manifest");
if (defaultExport !== adapter) throw new Error("dist/index.js default export must equal adapter");
if (!isDeepStrictEqual(manifestFile, manifest)) throw new Error("plugin.json protocol fields and adapter.manifest are not deeply equal");
if (entrypoint !== "./dist/index.js") throw new Error("plugin.json.entrypoint must be ./dist/index.js");
if (manifest.id !== "com.harnessbridge.plugin.workbuddy" || manifest.version !== "0.2.0") throw new Error("Unexpected WorkBuddy plugin identity");
if (manifest.extensions?.readOnly !== false || manifest.extensions?.nativeWrite !== "sqlite+jsonl-atomic-v1") throw new Error("WorkBuddy manifest must declare native write support");
if (!isDeepStrictEqual(manifest.extensions?.storageRoots, manifest.extensions?.runtime?.fs?.read)) throw new Error("WorkBuddy storageRoots and runtime read roots differ");
if (!isDeepStrictEqual(manifest.extensions?.storageRoots, manifest.extensions?.runtime?.fs?.write)) throw new Error("WorkBuddy storageRoots and runtime write roots differ");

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
];
const missingMethods = requiredMethods.filter((method) => typeof adapter[method] !== "function");
if (missingMethods.length > 0) throw new Error(`adapter is missing methods: ${missingMethods.join(", ")}`);

const source = await fs.readFile(entryPath, "utf8");
const importPattern = /\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g;
const nonBuiltinImports = [...source.matchAll(importPattern)]
  .map((match) => match[1])
  .filter((specifier) => !specifier.startsWith("node:"));
if (nonBuiltinImports.length > 0) throw new Error(`dist/index.js contains non-builtin imports: ${nonBuiltinImports.join(", ")}`);

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const scratchRoot = path.resolve(pluginRoot, "..", "..", "_scratch");
await fs.mkdir(scratchRoot, { recursive: true });
const fixtureRoot = await fs.mkdtemp(path.join(scratchRoot, `workbuddy-plugin-verify-${randomUUID()}-`));

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function fileHash(filePath) {
  return sha256(await fs.readFile(filePath));
}

function slugWindows(cwd) {
  const parts = cwd.replace(/\//g, "\\").split("\\").filter(Boolean);
  if (/^[a-zA-Z]:$/.test(parts[0] ?? "")) parts[0] = parts[0].slice(0, 1).toLowerCase();
  return parts.join("-");
}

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
  const productRoot = path.join(fixtureRoot, ".workbuddy");
  const dbPath = path.join(productRoot, "workbuddy.db");
  const cwd = path.join(fixtureRoot, "workspace");
  await fs.mkdir(cwd, { recursive: true });
  const transcriptDir = path.join(productRoot, "projects", slugWindows(cwd));
  const transcriptPath = path.join(transcriptDir, "sess-1.jsonl");
  await fs.mkdir(transcriptDir, { recursive: true });
  const records = [
    { type: "session-meta", id: "sess-1-meta", sessionId: "sess-1", timestamp: 1767225600000, meta: { cwd, importedFrom: "fixture", importSourceKey: "fixture-key" } },
    { type: "custom-title", id: "sess-1-title", sessionId: "sess-1", customTitle: "WorkBuddy fixture", timestamp: 1767225600000 },
    { type: "message", id: "m1", sessionId: "sess-1", role: "user", content: [{ type: "input_text", text: "hello WorkBuddy" }], timestamp: 1767225601000 },
    { type: "reasoning", id: "r1", sessionId: "sess-1", rawContent: "inspect fixture", timestamp: 1767225602000 },
    { type: "function_call", callId: "call-1", sessionId: "sess-1", name: "read_file", arguments: "{\"path\":\"index.ts\"}", timestamp: 1767225603000 },
    { type: "function_call_result", callId: "call-1", sessionId: "sess-1", status: "success", output: "export {};", timestamp: 1767225604000 },
    { type: "message", id: "m2", sessionId: "sess-1", role: "assistant", content: [{ type: "output_text", text: "fixture complete" }], timestamp: 1767225605000 },
  ];
  await fs.writeFile(transcriptPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      user_id TEXT NOT NULL,
      title TEXT,
      custom_title TEXT,
      status TEXT NOT NULL DEFAULT 'Pending',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_activity_at INTEGER,
      deleted_at INTEGER,
      is_playground INTEGER NOT NULL DEFAULT 0,
      source_mode TEXT,
      is_background_automation INTEGER,
      mode TEXT,
      permission_mode TEXT,
      use_sandbox_cli INTEGER,
      project_id TEXT,
      plugin_context_json TEXT,
      addon_selection TEXT,
      session_settings TEXT,
      context_window INTEGER,
      buddy_snapshot_id TEXT,
      buddy_binding_json TEXT,
      thought_level TEXT,
      space_id TEXT,
      transport TEXT NOT NULL DEFAULT 'local',
      conversation_origin TEXT,
      visibility TEXT,
      unread INTEGER NOT NULL DEFAULT 0,
      model TEXT
    );
    CREATE TABLE workspaces (
      path TEXT PRIMARY KEY,
      last_opened_at INTEGER NOT NULL
    );
  `);
  const insert = db.prepare(`INSERT INTO sessions
    (id,cwd,user_id,title,custom_title,status,created_at,updated_at,last_activity_at,deleted_at,project_id,space_id,transport,model)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insert.run("sess-1", cwd, "user-1", "AI title", "WorkBuddy fixture", "completed", 1767225600000, 1767225605000, 1767225605000, null, "project-1", "space-1", "local", "fixture-model");
  insert.run("sess-archived", "C:\\Users\\Test\\WorkBuddy\\Archived", "user-1", "Archived fixture", null, "archived", 1767225600000, 1767225606000, 1767225606000, null, null, null, "local", null);
  db.close();

  const transcriptOnlyRoot = path.join(fixtureRoot, "transcript-only");
  const transcriptOnlyPath = path.join(transcriptOnlyRoot, "projects", "Users-Test-Project", "sess-only.jsonl");
  await fs.mkdir(path.dirname(transcriptOnlyPath), { recursive: true });
  await fs.writeFile(transcriptOnlyPath, [
    { type: "session-meta", sessionId: "sess-only", timestamp: 1767225700000, meta: { cwd: "/Users/Test/Project" } },
    { type: "custom-title", sessionId: "sess-only", customTitle: "Transcript only", timestamp: 1767225700000 },
    { type: "message", id: "only-1", sessionId: "sess-only", role: "user", content: [{ type: "input_text", text: "transcript fallback" }], timestamp: 1767225701000 },
  ].map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");

  const outsidePath = path.join(fixtureRoot, "outside.jsonl");
  await fs.writeFile(outsidePath, JSON.stringify({ type: "message", id: "outside", sessionId: "outside", role: "user", content: [{ type: "input_text", text: "outside" }], timestamp: 1767225800000 }) + "\n", "utf8");

  const before = { db: await fileHash(dbPath), transcript: await fileHash(transcriptPath) };
  const ctx = {
    manifest,
    assetClient: noopAssetClient,
    signal: new AbortController().signal,
    permissions: manifest.permissions,
    effectiveCapabilities: manifest.capabilities,
    env: { WORKBUDDY_CONFIG_DIR: productRoot },
    homeDir: fixtureRoot,
    reportProgress() {},
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };

  const detection = await adapter.detect(ctx);
  if (!detection.installed || !detection.healthy) throw new Error(`detect failed: ${JSON.stringify(detection)}`);
  if (detection.version !== undefined || detection.metadata?.versionSource !== "unavailable") throw new Error("detect must report desktop version as unknown");

  const activePage = await adapter.listSessions(ctx, { limit: 100 });
  if (activePage.total !== 1 || activePage.sessions[0]?.nativeId !== "sess-1") throw new Error(`listSessions active filter failed: ${JSON.stringify(activePage)}`);
  const allPage = await adapter.listSessions(ctx, { limit: 100, includeArchived: true });
  if (allPage.total !== 2) throw new Error(`listSessions includeArchived failed: ${JSON.stringify(allPage)}`);

  const ref = {
    pluginId: manifest.id,
    nativeId: "sess-1",
    path: { namespace: "windows", absolutePath: transcriptPath, original: transcriptPath, normalized: transcriptPath, resolution: "native" },
    metadata: { root: productRoot, dbPath, transcriptPath },
  };
  const read = await adapter.readSession(ctx, ref);
  if (read.ir.entries.length !== 5) throw new Error(`readSession entry count mismatch: ${read.ir.entries.length}`);
  if (!read.ir.entries[0].blocks.some((block) => block.type === "text" && block.text === "hello WorkBuddy")) throw new Error("user text mismatch");
  if (!read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "reasoning" && block.text === "inspect fixture"))) throw new Error("reasoning mismatch");
  if (!read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_call" && block.id === "call-1" && block.name === "read_file"))) throw new Error("tool call mismatch");
  if (!read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_result" && block.toolCallId === "call-1"))) throw new Error("tool result mismatch");
  if (read.ir.session.title !== "WorkBuddy fixture") throw new Error(`title mismatch: ${read.ir.session.title}`);
  if (read.ir.extensions?.targetRecordCount !== 7 || read.ir.extensions?.parsedEntryCount !== 5) throw new Error("count semantics mismatch");

  const sourceVerify = await adapter.verifySession(ctx, ref, { sourceRevisionHash: read.ir.session.source.sourceRevision?.value });
  if (!sourceVerify.ok) throw new Error(`source verify failed: ${JSON.stringify(sourceVerify)}`);

  const targetId = "22222222-3333-4444-8888-999999999999";
  const plan = await adapter.planWrite(ctx, {
    ir: read.ir,
    target: { pluginId: manifest.id, nativeId: targetId, metadata: { root: productRoot, cwd } },
    sourceRevisionHash: read.ir.session.source.sourceRevision?.value,
  });
  if (plan.mode !== "native" || plan.extensions?.nativeWrite !== true) throw new Error("planWrite must be native");
  if (plan.target.nativeId !== targetId || plan.target.metadata?.transcriptPath !== path.join(transcriptDir, `${targetId}.jsonl`)) throw new Error("planWrite target layout mismatch");
  if (plan.source.pluginId !== read.ir.session.source.pluginId) throw new Error("WorkBuddy planWrite must preserve the real source pluginId");
  const sourcePath = read.ir.session.source.locator.filePath ?? read.ir.session.source.locator.path ?? read.ir.session.source.locator.transcriptPath ?? read.ir.session.source.locator.dbPath ?? read.ir.session.source.sourceRoot?.absolutePath;
  if (plan.source.path?.absolutePath !== sourcePath) throw new Error(`WorkBuddy planWrite must preserve the real source file path: ${JSON.stringify({ plan: plan.source.path, ir: read.ir.session.source })}`);

  const operation = await adapter.beginWrite(ctx, plan, {
    operationId: "op-verify",
    idempotencyKey: "idem-verify",
    planHash: plan.extensions.planHash,
  });
  if (operation.state !== "STAGED") throw new Error("beginWrite must stage on disk");
  const repeatedOperation = await adapter.beginWrite(ctx, plan, {
    operationId: "op-verify",
    idempotencyKey: "idem-verify",
    planHash: plan.extensions.planHash,
  });
  if (repeatedOperation.operationId !== operation.operationId || repeatedOperation.journalToken !== operation.journalToken) throw new Error("beginWrite idempotency failed");

  const committed = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  if (committed.state !== "COMMITTED" || !committed.verification?.ok) throw new Error(`commitWrite failed: ${JSON.stringify(committed)}`);
  const repeatedCommit = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  if (!isDeepStrictEqual(repeatedCommit, committed)) throw new Error("commitWrite idempotency failed");

  const targetRef = { ...ref, nativeId: targetId, path: plan.target.path, metadata: plan.target.metadata };
  const writeVerify = await adapter.verifySession(ctx, targetRef, { planHash: plan.extensions.planHash });
  if (!writeVerify.ok || !writeVerify.checks.some((check) => check.name === "native-write-committed" && check.ok)) throw new Error(`write verify failed: ${JSON.stringify(writeVerify)}`);

  const verifyDb = new DatabaseSync(dbPath);
  const targetRow = verifyDb.prepare("SELECT * FROM sessions WHERE id = ?").get(targetId);
  const workspaceRow = verifyDb.prepare("SELECT * FROM workspaces WHERE path = ?").get(cwd);
  verifyDb.close();
  if (!targetRow || targetRow.custom_title !== "WorkBuddy fixture" || targetRow.cwd !== cwd) throw new Error("native SQLite row mismatch");
  if (JSON.parse(targetRow.session_settings).harnessbridge.planHash !== plan.extensions.planHash) throw new Error("native session settings plan hash mismatch");
  if (!workspaceRow) throw new Error("native workspace row missing");
  const targetTranscript = await fs.readFile(path.join(transcriptDir, `${targetId}.jsonl`), "utf8");
  const targetRecords = targetTranscript.trim().split("\n").map((line) => JSON.parse(line));
  if (targetRecords[0]?.type !== "session-meta" || targetRecords[1]?.type !== "custom-title") throw new Error("native transcript metadata mismatch");
  if (!targetRecords.some((record) => record.type === "message" && record.role === "user" && record.content?.[0]?.text === "hello WorkBuddy")) throw new Error("native user message mismatch");
  if (!targetRecords.some((record) => record.type === "message" && record.role === "assistant" && record.content?.[0]?.text === "fixture complete")) throw new Error("native assistant message mismatch");
  if (!targetRecords.some((record) => record.type === "function_call" && record.callId === "call-1")) throw new Error("native tool call mismatch");
  if (!targetRecords.some((record) => record.type === "function_call_result" && record.callId === "call-1")) throw new Error("native tool result mismatch");

  const status = await adapter.operationStatus(ctx, operation.operationId);
  if (status.state !== "COMMITTED") throw new Error(`operation status mismatch: ${JSON.stringify(status)}`);

  const resume = await adapter.resumePlan(ctx, targetRef, { mode: "native" });
  if (resume.mode !== "handoff" || !resume.handoff?.content.includes("hello WorkBuddy")) throw new Error("resumePlan must remain handoff-only");

  const rollback = await adapter.rollbackWrite(ctx, operation);
  if (!rollback.ok) throw new Error("rollbackWrite failed");
  const rollbackDb = new DatabaseSync(dbPath);
  const rolledBackRow = rollbackDb.prepare("SELECT * FROM sessions WHERE id = ?").get(targetId);
  const rolledBackWorkspace = rollbackDb.prepare("SELECT * FROM workspaces WHERE path = ?").get(cwd);
  const archivedRow = rollbackDb.prepare("SELECT id FROM sessions WHERE id = ?").get("sess-archived");
  rollbackDb.close();
  if (rolledBackRow || rolledBackWorkspace) throw new Error("rollback left native SQLite rows");
  if (!archivedRow) throw new Error("rollback removed an unrelated session");
  await assert.rejects(fs.access(path.join(transcriptDir, `${targetId}.jsonl`)));
  await assert.rejects(fs.access(operation.journalToken));

  const transcriptOnlyPage = await adapter.listSessions(ctx, { filters: { root: transcriptOnlyRoot }, limit: 100 });
  if (transcriptOnlyPage.total !== 1 || transcriptOnlyPage.sessions[0]?.nativeId !== "sess-only") throw new Error(`transcript-only fallback failed: ${JSON.stringify(transcriptOnlyPage)}`);
  const transcriptOnlyRead = await adapter.readSession(ctx, {
    pluginId: manifest.id,
    nativeId: "sess-only",
    path: { namespace: "posix", absolutePath: transcriptOnlyPath, original: transcriptOnlyPath, normalized: transcriptOnlyPath, resolution: "native" },
    metadata: { root: transcriptOnlyRoot },
  });
  if (transcriptOnlyRead.ir.entries.length !== 1) throw new Error("transcript-only read failed");

  let escapeError;
  try {
    await adapter.readSession(ctx, {
      pluginId: manifest.id,
      nativeId: "outside",
      path: { namespace: "windows", absolutePath: outsidePath, original: outsidePath, normalized: outsidePath, resolution: "native" },
    });
  } catch (error) {
    escapeError = error;
  }
  if (escapeError?.domainCode !== "SOURCE_NOT_FOUND") throw new Error(`path escape negative test failed: ${escapeError}`);

  const afterTranscriptHash = await fileHash(transcriptPath);
  if (afterTranscriptHash !== before.transcript) throw new Error("WorkBuddy source transcript changed during native write verification");
  const finalDb = new DatabaseSync(dbPath);
  const finalRows = finalDb.prepare("SELECT id FROM sessions ORDER BY id").all();
  finalDb.close();
  if (JSON.stringify(finalRows) !== JSON.stringify([{ id: "sess-1" }, { id: "sess-archived" }])) throw new Error(`WorkBuddy fixture session set changed after rollback: ${JSON.stringify(finalRows)}`);

  console.log(JSON.stringify({
    ok: true,
    pluginId: manifest.id,
    version: manifest.version,
    selfContained: true,
    manifestMatchesPluginJson: true,
    runtimeRootsMatch: true,
    methods: requiredMethods,
    detection: { installed: detection.installed, healthy: detection.healthy, versionKnown: false },
    activeSessions: activePage.total,
    allSessions: allPage.total,
    entries: read.ir.entries.length,
    targetRecords: read.ir.extensions?.targetRecordCount,
    writeMode: plan.mode,
    commitState: committed.state,
    commitIdempotent: true,
    sourceVerifyOk: sourceVerify.ok,
    nativeWriteVerifyOk: writeVerify.ok,
    nativeRowWritten: true,
    nativeTranscriptWritten: true,
    nativeWorkspaceWritten: true,
    resumeMode: resume.mode,
    rollbackOk: rollback.ok,
    rollbackRemovedRow: true,
    rollbackRemovedTranscript: true,
    rollbackRemovedWorkspace: true,
    rollbackRemovedJournal: true,
    transcriptOnlyFallback: true,
    pathEscapeRejected: true,
    sourceTranscriptUnchanged: true,
    unrelatedSessionsPreserved: true,
  }, null, 2));
} finally {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}
