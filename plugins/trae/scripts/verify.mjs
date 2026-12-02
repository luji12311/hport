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
const fixtureRoot = await fs.mkdtemp(path.join(scratchRoot, `trae-plugin-verify-${randomUUID()}-`));

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function fileHash(filePath) {
  return sha256(await fs.readFile(filePath));
}

function createMementoFixture(productRoot) {
  const user = path.join(productRoot, "User");
  const workspace = path.join(user, "workspaceStorage", "workspace-1");
  const dbPath = path.join(workspace, "state.vscdb");
  const nativePath = path.join(productRoot, "decrypted-native.db");
  return { user, workspace, dbPath, nativePath };
}

async function writeMementoDatabase(dbPath, workspaceDir) {
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "workspace.json"), JSON.stringify({ folder: "file:///E:/fixture/project" }), "utf8");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
  const insert = db.prepare("INSERT INTO ItemTable(key, value) VALUES (?, ?)");
  insert.run("memento/icube-ai-agent-storage", JSON.stringify({
    currentSessionId: "memento-session-1",
    list: [{
      sessionId: "memento-session-1",
      title: "Memento fixture",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      hasMore: false,
      messages: [
        { id: "m1", role: "user", content: "hello memento", timestamp: "2026-01-01T00:00:00.000Z" },
        { id: "m2", role: "assistant", content: "world memento", timestamp: "2026-01-01T00:00:01.000Z", modelInfo: { display_model_name: "fixture-model" } },
      ],
    }],
  }));
  insert.run("icube-ai-agent-storage-input-history", JSON.stringify([{ inputText: "cached prompt", parsedQuery: ["cached prompt"], multiMedia: [] }]));
  db.close();
}

async function writeNativeDatabase(dbPath) {
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE project (project_id TEXT PRIMARY KEY, name TEXT, absolute_path TEXT);
    CREATE TABLE chat_session (session_id TEXT PRIMARY KEY, session_title TEXT, created_at INTEGER, updated_at INTEGER, project_id TEXT, deleted_at INTEGER, session_type TEXT, work_mode TEXT);
    CREATE TABLE chat_message (message_id TEXT PRIMARY KEY, session_id TEXT, message_role TEXT, message_index INTEGER, created_at INTEGER, deleted_at INTEGER, message_type TEXT);
    CREATE TABLE chat_message_general (message_id TEXT PRIMARY KEY, content TEXT);
    CREATE TABLE chat_message_task (message_id TEXT PRIMARY KEY, content TEXT, summary TEXT);
  `);
  db.prepare("INSERT INTO project VALUES (?, ?, ?)").run("project-1", "Native fixture", "E:/fixture/native");
  db.prepare("INSERT INTO chat_session VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("native-session-1", "Native fixture", 1767225600, 1767225660, "project-1", 0, "main", "builder");
  const message = db.prepare("INSERT INTO chat_message VALUES (?, ?, ?, ?, ?, ?, ?)");
  message.run("n1", "native-session-1", "user", 0, 1767225600, 0, "general");
  message.run("n2", "native-session-1", "assistant", 1, 1767225601, 0, "task");
  db.prepare("INSERT INTO chat_message_general VALUES (?, ?)").run("n1", JSON.stringify([{ type: "text", text_content: "hello native" }]));
  db.prepare("INSERT INTO chat_message_task VALUES (?, ?, ?)").run("n2", JSON.stringify({
    messages: [
      { plan_item: { reasoning_content: "native reasoning", tool_call_info: { id: "tool-1", name: "Read", params: { filePath: "a.ts" }, result: { status: "success", data: { content: "native tool output" } } } } },
      { plan_item: { tool_call_info: { name: "finish", params: { summary: "native answer" } } } },
    ],
  }), null);
  db.close();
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
  const productRoot = path.join(fixtureRoot, "Trae CN");
  const { workspace, dbPath, nativePath } = createMementoFixture(productRoot);
  await fs.mkdir(path.join(productRoot, "resources", "app"), { recursive: true });
  await fs.writeFile(path.join(productRoot, "resources", "app", "product.json"), JSON.stringify({ applicationName: "trae-cn", appVersion: "3.4.24" }), "utf8");
  await writeMementoDatabase(dbPath, workspace);
  await writeNativeDatabase(nativePath);
  const encryptedPath = path.join(productRoot, "ModularData", "ai-agent", "database.db");
  await fs.mkdir(path.dirname(encryptedPath), { recursive: true });
  await fs.writeFile(encryptedPath, Buffer.from("00112233445566778899aabbccddeeff", "hex"));

  const before = { memento: await fileHash(dbPath), native: await fileHash(nativePath), encrypted: await fileHash(encryptedPath) };
  const ctx = {
    manifest,
    assetClient: noopAssetClient,
    signal: new AbortController().signal,
    permissions: manifest.permissions,
    effectiveCapabilities: manifest.capabilities,
    env: { TRAE_HOME: productRoot, TRAE_DECRYPTED_DB: nativePath },
    homeDir: fixtureRoot,
    reportProgress() {},
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };

  const detection = await adapter.detect(ctx);
  if (!detection.installed || detection.version !== "3.4.24") throw new Error(`detect failed: ${JSON.stringify(detection)}`);
  if (!detection.metadata?.nativeDatabases?.some((item) => item.encrypted)) throw new Error("detect did not report encrypted native database");

  const page = await adapter.listSessions(ctx, { limit: 100 });
  if (page.total !== 2 || page.sessions.length !== 2) throw new Error(`listSessions failed: ${JSON.stringify(page)}`);

  const mementoRef = page.sessions.find((item) => item.metadata?.sourceKind === "memento");
  const nativeRef = page.sessions.find((item) => item.metadata?.sourceKind === "native-db");
  if (!mementoRef || !nativeRef) throw new Error("listSessions did not return both source kinds");

  const mementoRead = await adapter.readSession(ctx, {
    pluginId: manifest.id,
    nativeId: mementoRef.nativeId,
    path: mementoRef.path,
    metadata: mementoRef.metadata,
  });
  if (mementoRead.ir.entries.length !== 2) throw new Error("memento read did not preserve two messages");
  if (!mementoRead.ir.entries[0].blocks.some((block) => block.type === "text" && block.text === "hello memento")) throw new Error("memento user text mismatch");

  const nativeRead = await adapter.readSession(ctx, {
    pluginId: manifest.id,
    nativeId: nativeRef.nativeId,
    path: nativeRef.path,
    metadata: nativeRef.metadata,
  });
  if (nativeRead.ir.entries.length !== 2) throw new Error("native read did not preserve two messages");
  if (!nativeRead.ir.entries[1].blocks.some((block) => block.type === "tool_call" && block.name === "Read")) throw new Error("native tool call mismatch");
  if (!nativeRead.ir.entries[1].blocks.some((block) => block.type === "tool_result" && block.toolCallId === "tool-1" && !block.isError)) throw new Error("native tool result mismatch");
  if (!nativeRead.ir.entries[1].blocks.some((block) => block.type === "text" && block.text === "native answer")) throw new Error("native finish summary mismatch");

  const plan = await adapter.planWrite(ctx, {
    ir: mementoRead.ir,
    target: { pluginId: manifest.id, nativeId: "imported", metadata: { root: productRoot } },
    sourceRevisionHash: mementoRead.ir.session.source.sourceRevision?.value,
  });
  if (plan.mode !== "handoff" || plan.extensions?.nativeWrite !== false) throw new Error("planWrite must be handoff-only");
  if (!plan.degradations?.some((item) => item.capability === "write" && item.severity === "error")) throw new Error("planWrite missing explicit write degradation");
  if (plan.source.pluginId !== mementoRead.ir.session.source.pluginId) throw new Error("TRAE planWrite must preserve the real source pluginId");
  const mementoSourcePath = mementoRead.ir.session.source.locator.filePath ?? mementoRead.ir.session.source.locator.path;
  if (plan.source.path?.absolutePath !== mementoSourcePath) throw new Error(`TRAE planWrite must preserve the real source file path: ${JSON.stringify({ plan: plan.source.path, ir: mementoRead.ir.session.source })}`);

  const operation = await adapter.beginWrite(ctx, plan, {
    operationId: "op-verify",
    idempotencyKey: "idem-verify",
    planHash: plan.extensions.planHash,
  });
  if (operation.state !== "STAGED") throw new Error("beginWrite must stage in memory");

  let commitError;
  try {
    await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  } catch (error) {
    commitError = error;
  }
  if (commitError?.domainCode !== "CAPABILITY_UNAVAILABLE") throw new Error(`commitWrite degradation mismatch: ${commitError}`);

  const sourceVerify = await adapter.verifySession(ctx, {
    pluginId: manifest.id,
    nativeId: mementoRef.nativeId,
    path: mementoRef.path,
    metadata: mementoRef.metadata,
  }, { sourceRevisionHash: mementoRead.ir.session.source.sourceRevision?.value });
  if (!sourceVerify.ok) throw new Error(`source verify failed: ${JSON.stringify(sourceVerify)}`);

  const writeVerify = await adapter.verifySession(ctx, {
    pluginId: manifest.id,
    nativeId: mementoRef.nativeId,
    path: mementoRef.path,
    metadata: mementoRef.metadata,
  }, { planHash: plan.extensions.planHash });
  if (writeVerify.ok || !writeVerify.checks.some((check) => check.name === "native-write-committed" && !check.ok)) throw new Error("write verify must explicitly fail native commit");

  const rollback = await adapter.rollbackWrite(ctx, operation);
  if (!rollback.ok) throw new Error("rollbackWrite failed");

  const after = { memento: await fileHash(dbPath), native: await fileHash(nativePath), encrypted: await fileHash(encryptedPath) };
  if (!isDeepStrictEqual(before, after)) throw new Error("TRAE fixture databases changed during read/plan/begin/commit/verify/rollback");

  console.log(JSON.stringify({
    ok: true,
    pluginId: manifest.id,
    version: manifest.version,
    selfContained: true,
    manifestMatchesPluginJson: true,
    methods: requiredMethods,
    detection: { installed: detection.installed, version: detection.version, encryptedNative: true },
    sessions: page.total,
    mementoEntries: mementoRead.ir.entries.length,
    nativeEntries: nativeRead.ir.entries.length,
    writeMode: plan.mode,
    commitDomainCode: commitError.domainCode,
    sourceVerifyOk: sourceVerify.ok,
    nativeWriteVerifyOk: writeVerify.ok,
    rollbackOk: rollback.ok,
    fixturesUnchanged: true,
  }, null, 2));
} finally {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}
