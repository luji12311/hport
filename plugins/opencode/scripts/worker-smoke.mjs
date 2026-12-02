import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(pluginRoot, "../..");
const scratchArg = process.argv.indexOf("--scratch");
const scratchRoot = path.resolve(scratchArg >= 0 && process.argv[scratchArg + 1] ? process.argv[scratchArg + 1] : path.join(workspaceRoot, "_scratch", "opencode-worker-smoke"));
await fs.mkdir(scratchRoot, { recursive: true });
const runRoot = await fs.mkdtemp(path.join(scratchRoot, `worker-${randomUUID()}-`));
const homeDir = path.join(runRoot, "home");
const v1Root = path.join(runRoot, "v1", "opencode");
const v2Root = path.join(runRoot, "v2", "opencode");
const targetRoot = path.join(runRoot, "target", "opencode");
const workspaceDir = path.join(runRoot, "workspace");
const dataRoot = path.join(runRoot, "plugin-data");
const workerPath = path.join(runRoot, "plugin-worker.bundle.cjs");
await fs.mkdir(homeDir, { recursive: true });
await fs.mkdir(v1Root, { recursive: true });
await fs.mkdir(v2Root, { recursive: true });
await fs.mkdir(targetRoot, { recursive: true });
await fs.mkdir(workspaceDir, { recursive: true });
await fs.mkdir(dataRoot, { recursive: true });

const cliCandidates = [
  process.env.OPENCODE_BINARY_V2,
  process.env.OPENCODE_BINARY,
  "E:\\杂\\杂\\_scratch\\opencode-cli-v2\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
].filter(Boolean);
let openCodeExecutable;
for (const candidate of cliCandidates) {
  try {
    if ((await fs.stat(candidate)).isFile()) {
      openCodeExecutable = path.resolve(candidate);
      break;
    }
  } catch {
    // Try next.
  }
}
assert.ok(openCodeExecutable, "OpenCode 2.x CLI is required for worker smoke");

function createV1Fixture() {
  const db = new DatabaseSync(path.join(v1Root, "opencode.db"));
  db.exec(`
    CREATE TABLE project (id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text, icon_color text, time_created integer NOT NULL, time_updated integer NOT NULL, time_initialized integer, sandboxes text NOT NULL, commands text, icon_url_override text);
    CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL, title text NOT NULL, version text NOT NULL, share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text, revert text, permission text, time_created integer NOT NULL, time_updated integer NOT NULL, time_compacting integer, time_archived integer, workspace_id text, path text, agent text, model text, cost real DEFAULT 0, tokens_input integer DEFAULT 0, tokens_output integer DEFAULT 0, tokens_reasoning integer DEFAULT 0, tokens_cache_read integer DEFAULT 0, tokens_cache_write integer DEFAULT 0, metadata text);
    CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  `);
  const now = Date.parse("2026-03-04T05:06:07.000Z");
  db.prepare("INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, sandboxes) VALUES (?, ?, 'git', ?, ?, ?, '[]')").run("d".repeat(40), "E:/fixture/v1", "v1", now, now);
  db.prepare("INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, agent, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("ses_worker_v1", "d".repeat(40), "worker-v1", "E:/fixture/v1", "Worker V1", "1.19.6", now, now + 2, "build", JSON.stringify({ id: "fixture", providerID: "fixture" }));
  db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, 'ses_worker_v1', ?, ?, ?)").run("msg_worker_v1_u", now, now, JSON.stringify({ role: "user", time: { created: now } }));
  db.prepare("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, 'msg_worker_v1_u', 'ses_worker_v1', ?, ?, ?)").run("prt_worker_v1_u", now, now, JSON.stringify({ type: "text", text: "worker v1" }));
  db.close();
}

function createV2Fixture() {
  const db = new DatabaseSync(path.join(v2Root, "opencode.db"));
  db.exec(`
    CREATE TABLE project (id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text, icon_color text, time_created integer NOT NULL, time_updated integer NOT NULL, time_initialized integer, sandboxes text NOT NULL, commands text, icon_url_override text, time_active integer, time_archived integer);
    CREATE TABLE worktree (project_id text NOT NULL, directory text NOT NULL, strategy text, time_created integer NOT NULL, PRIMARY KEY (project_id, directory));
    CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, fork_session_id text, fork_boundary text, slug text NOT NULL, directory text NOT NULL, path text, title text, version text NOT NULL, share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text, metadata text, cost real DEFAULT 0, tokens_input integer DEFAULT 0, tokens_output integer DEFAULT 0, tokens_reasoning integer DEFAULT 0, tokens_cache_read integer DEFAULT 0, tokens_cache_write integer DEFAULT 0, revert text, permission text, agent text, model text, time_created integer NOT NULL, time_updated integer NOT NULL, time_busy integer, time_idle integer, time_viewed integer, idle_outcome text, time_compacting integer, time_archived integer, time_suspended integer, resume_attempts integer DEFAULT 0);
    CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, PRIMARY KEY (message_id, ordinal));
  `);
  const now = Date.parse("2026-04-05T06:07:08.000Z");
  db.prepare("INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, sandboxes) VALUES (?, ?, 'git', ?, ?, ?, '[]')").run("e".repeat(40), "E:/fixture/v2", "v2", now, now);
  db.prepare("INSERT INTO worktree (project_id, directory, time_created) VALUES (?, ?, ?)").run("e".repeat(40), "E:/fixture/v2", now);
  db.prepare("INSERT INTO session_v2 (id, project_id, slug, directory, path, title, version, agent, model, time_created, time_updated) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)").run("ses_worker_v2", "e".repeat(40), "worker-v2", "E:/fixture/v2", "Worker V2", "2.4.3", "build", JSON.stringify({ id: "fixture", providerID: "fixture" }), now, now + 3);
  db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, 'ses_worker_v2', 'user', 1, ?, ?, ?)").run("msg_worker_v2_u", now, now, JSON.stringify({ time: { created: now }, text: "worker v2 user" }));
  db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, 'ses_worker_v2', 'assistant', 2, ?, ?, ?)").run("msg_worker_v2_a", now + 1, now + 2, JSON.stringify({ time: { created: now + 1, completed: now + 2 }, agent: "build", model: { id: "fixture", providerID: "fixture" }, content: [{ type: "reasoning", text: "worker reasoning" }, { type: "text", text: "worker v2 assistant" }], finish: "stop", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }));
  db.close();
}

createV1Fixture();
createV2Fixture();
const v1DbPath = path.join(v1Root, "opencode.db");
const v2DbPath = path.join(v2Root, "opencode.db");
const hashFile = async (filePath) => createHash("sha256").update(await fs.readFile(filePath)).digest("hex");
const v1HashBefore = await hashFile(v1DbPath);
const v2HashBefore = await hashFile(v2DbPath);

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
  requestTimeoutMs: 30_000,
  policy: {
    permissions: manifest.permissions,
    pluginRoot,
    dataRoot,
    fs: { readRoots: [v1Root, v2Root, targetRoot, path.dirname(openCodeExecutable)], writeRoots: [targetRoot, dataRoot] },
    env: { inherit: false, allowedKeys: ["HOME", "USERPROFILE", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "OPENCODE_BINARY", "OPENCODE_DB", "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP"] },
    network: { allowHosts: [] },
  },
};
const child = spawn(process.execPath, [
  "--no-addons",
  "--no-warnings",
  "--unhandled-rejections=strict",
  "--permission",
  `--allow-fs-read=${workerPath}`,
  `--allow-fs-read=${pluginRoot}`,
  `--allow-fs-read=${v1Root}`,
  `--allow-fs-read=${v2Root}`,
  `--allow-fs-read=${targetRoot}`,
  `--allow-fs-read=${path.dirname(openCodeExecutable)}`,
  `--allow-fs-write=${targetRoot}`,
  `--allow-fs-write=${dataRoot}`,
  "--allow-child-process",
  workerPath,
], {
  cwd: pluginRoot,
  env: {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_DATA_HOME: path.dirname(v2Root),
    OPENCODE_BINARY: openCodeExecutable,
    HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG: JSON.stringify(config),
  },
  windowsHide: true,
  stdio: ["pipe", "pipe", "pipe"],
});

let buffer = "";
let stderr = "";
let nextId = 1;
const pending = new Map();
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => { stderr += chunk; });
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).replace(/\r$/, "");
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    const request = pending.get(message.id);
    if (!request) continue;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(JSON.stringify(message.error)));
    else request.resolve(message.result);
  }
});
const exit = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
function rpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = String(nextId++);
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`worker RPC timeout: ${method}\n${stderr}`));
    }, 40_000);
    pending.set(id, {
      resolve(value) { clearTimeout(timer); resolve(value); },
      reject(error) { clearTimeout(timer); reject(error); },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

try {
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
  const detected = await rpc("detect", {});
  assert.equal(detected.version, "2.4.3");
  const v1Read = await rpc("readSession", { ref: { pluginId: manifest.id, nativeId: "ses_worker_v1", path: { namespace: "windows", absolutePath: v1DbPath, original: v1DbPath }, metadata: { root: v1Root } } });
  assert.equal(v1Read.ir.session.title, "Worker V1");
  const v2Read = await rpc("readSession", { ref: { pluginId: manifest.id, nativeId: "ses_worker_v2", path: { namespace: "windows", absolutePath: v2DbPath, original: v2DbPath }, metadata: { root: v2Root } } });
  assert.equal(v2Read.ir.session.title, "Worker V2");
  assert.ok(v2Read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "reasoning")));
  const targetId = `ses_workertarget${Date.now()}`;
  const plan = await rpc("planWrite", { input: { ir: v2Read.ir, target: { pluginId: manifest.id, nativeId: targetId, metadata: { root: targetRoot, cwd: workspaceDir } }, options: { targetPath: workspaceDir, conflictPolicy: "skip" } } });
  assert.equal(plan.extensions.targetSchema, "v2");
  const operation = await rpc("beginWrite", { plan, operationId: "worker-write-op", idempotencyKey: "worker-write-idem", planHash: plan.extensions.planHash });
  assert.equal(operation.state, "STAGED");
  const committed = await rpc("commitWrite", { journalToken: operation.journalToken, planHash: plan.extensions.planHash });
  assert.equal(committed.state, "COMMITTED");
  assert.equal(committed.verification.ok, true);
  const verified = await rpc("verifySession", { ref: committed.target, expected: { planHash: plan.extensions.planHash } });
  assert.equal(verified.ok, true);
  const status = await rpc("operation.status", { operationId: operation.operationId });
  assert.equal(status.state, "COMMITTED");
  const resume = await rpc("resumePlan", { ref: committed.target, mode: "native" });
  assert.deepEqual(resume.command.argv, ["--standalone", "--session", targetId]);
  const rolledBack = await rpc("rollbackWrite", { operationId: operation.operationId, journalToken: operation.journalToken });
  assert.equal(rolledBack.ok, true);
  await assert.rejects(fs.access(plan.extensions.manifestPath));
  assert.equal(await hashFile(v1DbPath), v1HashBefore);
  assert.equal(await hashFile(v2DbPath), v2HashBefore);
  console.log(JSON.stringify({
    ok: true,
    pluginId: manifest.id,
    version: manifest.version,
    worker: true,
    cliVersion: detected.version,
    readV1Entries: v1Read.ir.entries.length,
    readV2Entries: v2Read.ir.entries.length,
    targetSchema: plan.extensions.targetSchema,
    commitState: committed.state,
    verifyOk: verified.ok,
    operationState: status.state,
    resumeArgv: resume.command.argv,
    rollbackOk: rolledBack.ok,
    sourcesUnchanged: true,
    runRoot,
    stderrTail: stderr.slice(-500),
  }, null, 2));
} finally {
  child.stdin.end();
  const timeout = setTimeout(() => child.kill(), 5_000);
  const code = await exit;
  clearTimeout(timeout);
  if (code !== 0 && code !== null) throw new Error(`worker exited with ${code}\n${stderr}`);
  await fs.rm(runRoot, { recursive: true, force: true });
}
