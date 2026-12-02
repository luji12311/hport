import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(pluginRoot, "../..");
const scratchRoot = path.join(workspaceRoot, "_scratch");
await fs.mkdir(scratchRoot, { recursive: true });
const temp = await fs.mkdtemp(path.join(scratchRoot, `workbuddy-worker-${Date.now()}-`));
const home = path.join(temp, "home");
const productRoot = path.join(temp, "profile");
const cwd = path.join(temp, "workspace");
const dataRoot = path.join(temp, "plugin-data");
const sourceId = "11111111-1111-4111-8111-111111111111";
const targetId = "22222222-2222-4222-8222-222222222222";
let child;

function slugWindows(value) {
  const parts = value.replace(/\//g, "\\").split("\\").filter(Boolean);
  if (/^[a-zA-Z]:$/.test(parts[0] ?? "")) parts[0] = parts[0].slice(0, 1).toLowerCase();
  return parts.join("-");
}

try {
  const built = spawnSync(process.execPath, [path.join(pluginRoot, "build.mjs")], { cwd: pluginRoot, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);

  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(dataRoot, { recursive: true });
  const transcriptDir = path.join(productRoot, "projects", slugWindows(cwd));
  await fs.mkdir(transcriptDir, { recursive: true });
  const now = Date.now();
  const records = [
    { type: "session-meta", id: `${sourceId}-meta`, sessionId: sourceId, timestamp: now, meta: { cwd, importedFrom: "fixture", importSourceKey: "worker-source" } },
    { type: "custom-title", id: `${sourceId}-title`, sessionId: sourceId, customTitle: "Worker smoke source", timestamp: now },
    { type: "message", id: "u1", sessionId: sourceId, cwd, role: "user", timestamp: now + 1, content: [{ type: "input_text", text: "worker smoke user" }] },
    { type: "message", id: "a1", sessionId: sourceId, cwd, role: "assistant", timestamp: now + 2, content: [{ type: "output_text", text: "worker smoke assistant" }] },
  ];
  await fs.writeFile(path.join(transcriptDir, `${sourceId}.jsonl`), records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");

  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path.join(productRoot, "workbuddy.db"));
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, cwd TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT, custom_title TEXT,
      status TEXT NOT NULL DEFAULT 'Pending', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      last_activity_at INTEGER, deleted_at INTEGER, is_playground INTEGER NOT NULL DEFAULT 0,
      source_mode TEXT, is_background_automation INTEGER, mode TEXT, model TEXT, permission_mode TEXT,
      use_sandbox_cli INTEGER, project_id TEXT, plugin_context_json TEXT, addon_selection TEXT,
      session_settings TEXT, context_window INTEGER, buddy_snapshot_id TEXT, buddy_binding_json TEXT,
      thought_level TEXT, transport TEXT NOT NULL DEFAULT 'local', conversation_origin TEXT, visibility TEXT,
      unread INTEGER NOT NULL DEFAULT 0, space_id TEXT
    );
    CREATE TABLE workspaces (path TEXT PRIMARY KEY, last_opened_at INTEGER NOT NULL);
  `);
  db.prepare(`INSERT INTO sessions
    (id,cwd,user_id,title,custom_title,status,created_at,updated_at,last_activity_at,deleted_at,is_playground,source_mode,is_background_automation,mode,model,permission_mode,use_sandbox_cli,project_id,plugin_context_json,addon_selection,session_settings,context_window,buddy_snapshot_id,buddy_binding_json,thought_level,transport,conversation_origin,visibility,unread,space_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    sourceId, cwd, "worker-user", "Worker smoke source", "Worker smoke source", "completed", now, now + 2, now + 2,
    null, 0, "local", 0, "local", "worker-model", "default", 1, null, null, null, "{}", 200000, null, null, "medium", "local", null, null, 0, null,
  );
  db.close();

  const workerPath = path.join(temp, "plugin-worker.bundle.cjs");
  const workerBuild = await build({
    entryPoints: [path.join(workspaceRoot, "packages", "plugin-sdk", "src", "worker.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: workerPath,
    write: false,
    logLevel: "silent",
  });
  await fs.writeFile(workerPath, workerBuild.outputFiles[0].contents);

  const manifest = JSON.parse(await fs.readFile(path.join(pluginRoot, "plugin.json"), "utf8"));
  const config = {
    pluginId: manifest.id,
    entryPath: path.join(pluginRoot, "dist", "index.js"),
    manifest,
    requestTimeoutMs: 20_000,
    policy: {
      permissions: manifest.permissions,
      pluginRoot,
      dataRoot,
      fs: { readRoots: [productRoot, cwd], writeRoots: [productRoot, dataRoot] },
      env: { inherit: false, allowedKeys: ["WORKBUDDY_CONFIG_DIR", "CODEBUDDY_CONFIG_DIR"] },
      network: { allowHosts: [] },
    },
  };
  const execArgs = [
    "--no-addons",
    "--no-warnings",
    "--unhandled-rejections=strict",
    "--permission",
    `--allow-fs-read=${workerPath}`,
    `--allow-fs-read=${pluginRoot}`,
    `--allow-fs-read=${productRoot}`,
    `--allow-fs-read=${cwd}`,
    `--allow-fs-write=${productRoot}`,
    `--allow-fs-write=${dataRoot}`,
    workerPath,
  ];
  child = spawn(process.execPath, execArgs, {
    cwd: pluginRoot,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      WORKBUDDY_CONFIG_DIR: productRoot,
      HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG: JSON.stringify(config),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const pending = new Map();
  let buffer = "";
  let nextId = 1;
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.id === undefined || !pending.has(message.id)) continue;
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = String(nextId++);
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`worker RPC timeout: ${method}; stderr=${stderr}`));
    }, 20_000);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  const initialized = await rpc("initialize", {
    protocolVersion: "1.0",
    apiVersion: "1.0",
    irVersions: ["1.0"],
    permissions: manifest.permissions,
    limits: {
      maxRpcFrameBytes: manifest.limits.maxRpcFrameBytes,
      maxSessionBytes: manifest.limits.maxSessionBytes,
      maxAssetBytes: manifest.limits.maxAssetBytes,
      operationTimeoutMs: manifest.limits.operationTimeoutMs,
    },
    hostCapabilities: [],
  });
  assert.equal(initialized.pluginInfo.id, manifest.id);

  const page = await rpc("listSessions", { query: { filters: { root: productRoot } } });
  assert.equal(page.sessions.length, 1);
  const read = await rpc("readSession", { ref: { pluginId: manifest.id, nativeId: sourceId, metadata: { root: productRoot } } });
  assert.equal(read.ir.session.source.nativeId, sourceId);

  const plan = await rpc("planWrite", {
    input: {
      ir: read.ir,
      target: { pluginId: manifest.id, nativeId: targetId, metadata: { root: productRoot, cwd } },
      sourceRevisionHash: read.ir.session.source.sourceRevision?.value,
    },
  });
  assert.equal(plan.mode, "native");
  const operation = await rpc("beginWrite", {
    plan,
    operationId: "worker-op",
    idempotencyKey: "worker-idem",
    planHash: plan.extensions.planHash,
  });
  assert.equal(operation.state, "STAGED");
  const result = await rpc("commitWrite", { journalToken: operation.journalToken, planHash: plan.extensions.planHash });
  assert.equal(result.state, "COMMITTED");
  assert.equal(result.verification.ok, true);

  const nativeText = await fs.readFile(plan.extensions.targetPath, "utf8");
  const nativeRecords = nativeText.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(nativeRecords[0].type, "session-meta");
  assert.equal(nativeRecords[0].sessionId, targetId);
  assert(nativeRecords.some((record) => record.type === "message" && record.role === "user" && record.content[0].text === "worker smoke user"));
  assert(nativeRecords.some((record) => record.type === "message" && record.role === "assistant" && record.content[0].text === "worker smoke assistant"));

  const verified = await rpc("verifySession", { ref: result.target, expected: { planHash: plan.extensions.planHash } });
  assert.equal(verified.ok, true);
  const rolledBack = await rpc("rollbackWrite", { operationId: operation.operationId, journalToken: operation.journalToken });
  assert.equal(rolledBack.ok, true);
  await assert.rejects(fs.access(plan.extensions.targetPath));
  await assert.rejects(fs.access(operation.journalToken));

  const checkDb = new DatabaseSync(path.join(productRoot, "workbuddy.db"));
  assert.equal(checkDb.prepare("SELECT COUNT(*) AS count FROM sessions WHERE id = ?").get(targetId).count, 0);
  assert.equal(checkDb.prepare("SELECT COUNT(*) AS count FROM workspaces WHERE path = ?").get(cwd).count, 0);
  checkDb.close();

  console.log(JSON.stringify({ ok: true, pluginId: manifest.id, worker: true, targetId, commit: true, verify: true, rollback: true }));
} finally {
  if (child && child.exitCode === null) {
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 2_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }
  await fs.rm(temp, { recursive: true, force: true });
}
