import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(pluginRoot, "../..");
const manifestPath = path.join(pluginRoot, "plugin.json");
const entryPath = path.join(pluginRoot, "dist", "index.js");
const pluginFile = JSON.parse(await fs.readFile(manifestPath, "utf8"));
const { entrypoint, ...manifestFile } = pluginFile;
const loaded = await import(pathToFileURL(entryPath).href);
const { adapter, manifest, default: defaultExport } = loaded;

assert.ok(adapter && manifest, "dist/index.js must export adapter and manifest");
assert.equal(defaultExport, adapter, "default export must equal adapter");
assert.deepEqual(manifestFile, manifest, "plugin.json protocol fields and adapter.manifest must be deeply equal");
assert.equal(entrypoint, "./dist/index.js");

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
for (const method of requiredMethods) assert.equal(typeof adapter[method], "function", `adapter is missing ${method}`);

const source = await fs.readFile(entryPath, "utf8");
const importPattern = /\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g;
const nonBuiltinImports = [...source.matchAll(importPattern)].map((match) => match[1]).filter((specifier) => !specifier.startsWith("node:"));
assert.deepEqual(nonBuiltinImports, [], "dist/index.js must only import node: builtins");
assert.deepEqual(manifest.extensions.runtime.fs, {
  read: [
    "~/.local/share/opencode",
    "~/.config/opencode",
    "~/.cache/opencode",
    "~/.local/state/opencode",
  ],
  write: [
    "~/.local/share/opencode",
    "~/.cache/opencode",
    "~/.local/state/opencode",
  ],
});
for (const capability of ["discover", "read", "write", "verify", "resume.native", "resume.handoff", "atomic_write", "source_fingerprint"]) {
  assert.ok(manifest.capabilities.includes(capability), `manifest is missing ${capability}`);
}
for (const permission of ["session.discover", "session.read", "session.write", "fs.read", "fs.write", "env.read", "process.exec"]) {
  assert.ok(manifest.permissions.includes(permission), `manifest is missing ${permission}`);
}
assert.equal(manifest.extensions.nativeWrite, "official-cli-import");
assert.equal(manifest.extensions.readOnly, false);

const scratchArg = process.argv.indexOf("--scratch");
const scratchParent = path.resolve(scratchArg >= 0 && process.argv[scratchArg + 1] ? process.argv[scratchArg + 1] : path.join(workspaceRoot, "_scratch", "opencode-plugin-verify"));
await fs.mkdir(scratchParent, { recursive: true });
const runRoot = await fs.mkdtemp(path.join(scratchParent, `run-${randomUUID()}-`));
const sourceRoot = path.join(runRoot, "source", "opencode");
const sourceDbPath = path.join(sourceRoot, "opencode.db");
const targetRoot = path.join(runRoot, "target", "opencode");
const targetDbPath = path.join(targetRoot, "opencode.db");
const workspaceDir = path.join(runRoot, "workspace");
const sourceV2Root = path.join(runRoot, "source-v2", "opencode");
const sourceV2DbPath = path.join(sourceV2Root, "opencode.db");
const targetV2Root = path.join(runRoot, "target-v2", "opencode");
const workspaceV2Dir = path.join(runRoot, "workspace-v2");
const homeDir = path.join(runRoot, "home");
await fs.mkdir(sourceRoot, { recursive: true });
await fs.mkdir(targetRoot, { recursive: true });
await fs.mkdir(sourceV2Root, { recursive: true });
await fs.mkdir(targetV2Root, { recursive: true });
await fs.mkdir(workspaceDir, { recursive: true });
await fs.mkdir(workspaceV2Dir, { recursive: true });
await fs.mkdir(homeDir, { recursive: true });

const cliCandidates = [
  process.env.OPENCODE_BINARY,
  "E:\\杂\\杂\\_scratch\\opencode-cli\\node_modules\\opencode-ai\\bin\\opencode.exe",
  "E:\\杂\\杂\\_scratch\\opencode-cli\\node_modules\\.bin\\opencode.exe",
].filter(Boolean);
const cliV2Candidates = [
  process.env.OPENCODE_BINARY_V2,
  "E:\\杂\\杂\\_scratch\\opencode-cli-v2\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
  "E:\\杂\\杂\\_scratch\\opencode-cli-v2\\node_modules\\.bin\\opencode.exe",
].filter(Boolean);
async function findExecutable(candidates) {
  for (const candidate of candidates) {
    try {
      if ((await fs.stat(candidate)).isFile()) return path.resolve(candidate);
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}
const openCodeExecutable = await findExecutable(cliCandidates);
const openCodeV2Executable = await findExecutable(cliV2Candidates);
assert.ok(openCodeExecutable, "OpenCode 1.x CLI oracle is required; set OPENCODE_BINARY to opencode.exe");
assert.ok(openCodeV2Executable, "OpenCode 2.x CLI oracle is required; set OPENCODE_BINARY_V2 to opencode.exe");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function fileHash(filePath) {
  return sha256(await fs.readFile(filePath));
}

function createFixtureDatabase() {
  const db = new DatabaseSync(sourceDbPath);
  db.exec(`
    CREATE TABLE project (
      id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text, icon_color text,
      time_created integer NOT NULL, time_updated integer NOT NULL, time_initialized integer,
      sandboxes text NOT NULL, commands text, icon_url_override text
    );
    CREATE TABLE project_directory (
      project_id text NOT NULL, directory text NOT NULL, type text, strategy text, time_created integer NOT NULL,
      PRIMARY KEY (project_id, directory)
    );
    CREATE TABLE session (
      id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL,
      title text NOT NULL, version text NOT NULL, share_url text, summary_additions integer, summary_deletions integer,
      summary_files integer, summary_diffs text, revert text, permission text, time_created integer NOT NULL,
      time_updated integer NOT NULL, time_compacting integer, time_archived integer, workspace_id text, path text,
      agent text, model text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL,
      tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL,
      tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL, metadata text
    );
    CREATE TABLE message (
      id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL
    );
    CREATE TABLE part (
      id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL
    );
  `);
  const now = Date.parse("2026-01-02T03:04:05.000Z");
  const projectId = "a".repeat(40);
  const forkProjectId = "b".repeat(40);
  const insertProject = db.prepare(`INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, sandboxes) VALUES (?, ?, 'git', ?, ?, ?, '[]')`);
  insertProject.run(projectId, "E:/fixture/opencode", "opencode", now, now);
  insertProject.run(forkProjectId, "E:/fixture/fork", "fork", now, now);
  db.prepare("INSERT INTO project_directory (project_id, directory, time_created) VALUES (?, ?, ?)").run(projectId, "E:/fixture/opencode", now);
  const insertSession = db.prepare(`INSERT INTO session
    (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_archived, path, agent, model, tokens_input, tokens_output, tokens_cache_read)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertSession.run("ses_alpha", projectId, null, "alpha", "E:/fixture/opencode", "OpenCode Verify", "1.19.6", now, now + 10_000, null, "", "build", JSON.stringify({ id: "fixture-model", providerID: "fixture" }), 10, 5, 2);
  insertSession.run("ses_fork", forkProjectId, "ses_alpha", "fork", "E:/fixture/fork", "Forked session", "1.19.6", now + 1, now + 2, null, "", "build", null, 0, 0, 0);
  insertSession.run("ses_archived", projectId, null, "archived", "E:/fixture/opencode", "Archived session", "1.19.6", now + 3, now + 4, now + 5, "", "build", null, 0, 0, 0);
  const insertMessage = db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)");
  const insertPart = db.prepare("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)");
  const message = (id, role, created, extra = {}) => {
    const data = role === "user"
      ? { role, time: { created }, agent: "build", model: { providerID: "fixture", modelID: "fixture-model" }, summary: { diffs: [] }, ...extra }
      : { role, mode: "build", agent: "build", path: { cwd: "E:/fixture/opencode", root: "E:/fixture/opencode" }, cost: 0, tokens: { total: 15, input: 10, output: 5, reasoning: 0, cache: { read: 2, write: 0 } }, modelID: "fixture-model", providerID: "fixture", time: { created, completed: created + 1 }, finish: "stop", ...extra };
    insertMessage.run(id, "ses_alpha", created, created + 1, JSON.stringify(data));
  };
  const part = (id, messageId, type, created, data) => insertPart.run(id, messageId, "ses_alpha", created, created + 1, JSON.stringify({ type, ...data }));
  message("msg_u1", "user", now + 10);
  part("prt_u1_text", "msg_u1", "text", now + 10, { text: "hello opencode" });
  message("msg_a1", "assistant", now + 20, { parentID: "msg_u1", finish: "tool-calls" });
  part("prt_a1_start", "msg_a1", "step-start", now + 20, {});
  part("prt_a1_reason", "msg_a1", "reasoning", now + 21, { text: "inspect files" });
  part("prt_a1_text", "msg_a1", "text", now + 22, { text: "working" });
  part("prt_a1_tool", "msg_a1", "tool", now + 23, { tool: "glob", callID: "call-1", state: { status: "completed", input: { pattern: "**/*" }, output: "a.ts\nb.ts", metadata: {}, title: "glob" } });
  part("prt_a1_finish", "msg_a1", "step-finish", now + 24, { reason: "tool-calls", tokens: { total: 15, input: 10, output: 5, reasoning: 0, cache: { read: 2, write: 0 } }, cost: 0 });
  message("msg_u2", "user", now + 30);
  part("prt_u2_text", "msg_u2", "text", now + 30, { text: "image" });
  part("prt_u2_file", "msg_u2", "file", now + 31, { mime: "image/png", filename: "pixel.png", url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=" });
  message("msg_a2", "assistant", now + 40, { parentID: "msg_u2", finish: "tool-calls" });
  part("prt_a2_start", "msg_a2", "step-start", now + 40, {});
  part("prt_a2_patch", "msg_a2", "patch", now + 41, { hash: "abc123", files: ["E:/fixture/opencode/a.ts"] });
  part("prt_a2_finish", "msg_a2", "step-finish", now + 42, { reason: "tool-calls", tokens: { total: 15, input: 10, output: 5, reasoning: 0, cache: { read: 2, write: 0 } }, cost: 0 });
  message("msg_u3", "user", now + 50);
  message("msg_a3", "assistant", now + 60, { parentID: "msg_u3", error: { name: "FixtureError", data: { message: "expected fixture error" } } });
  insertMessage.run("msg_fork", "ses_fork", now + 100, now + 101, JSON.stringify({ role: "user", time: { created: now + 100 } }));
  insertPart.run("prt_fork", "msg_fork", "ses_fork", now + 100, now + 101, JSON.stringify({ type: "text", text: "fork message" }));
  insertMessage.run("msg_archived", "ses_archived", now + 200, now + 201, JSON.stringify({ role: "user", time: { created: now + 200 } }));
  insertPart.run("prt_archived", "msg_archived", "ses_archived", now + 200, now + 201, JSON.stringify({ type: "text", text: "archived message" }));
  db.close();
}

function createV2FixtureDatabase() {
  const db = new DatabaseSync(sourceV2DbPath);
  db.exec(`
    CREATE TABLE project (
      id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text, icon_color text,
      time_created integer NOT NULL, time_updated integer NOT NULL, time_initialized integer,
      sandboxes text NOT NULL, commands text, icon_url_override text, time_active integer, time_archived integer
    );
    CREATE TABLE worktree (project_id text NOT NULL, directory text NOT NULL, strategy text, time_created integer NOT NULL, PRIMARY KEY (project_id, directory));
    CREATE TABLE session_v2 (
      id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, fork_session_id text, fork_boundary text,
      slug text NOT NULL, directory text NOT NULL, path text, title text, version text NOT NULL, share_url text,
      summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text, metadata text,
      cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL,
      tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL,
      revert text, permission text, agent text, model text, time_created integer NOT NULL, time_updated integer NOT NULL,
      time_busy integer, time_idle integer, time_viewed integer, idle_outcome text, time_compacting integer,
      time_archived integer, time_suspended integer, resume_attempts integer DEFAULT 0 NOT NULL
    );
    CREATE TABLE session_message (
      id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL
    );
    CREATE TABLE session_part (
      message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, PRIMARY KEY (message_id, ordinal)
    );
  `);
  const now = Date.parse("2026-02-03T04:05:06.000Z");
  const projectId = "c".repeat(40);
  db.prepare("INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, sandboxes) VALUES (?, ?, 'git', ?, ?, ?, '[]')").run(projectId, "E:/fixture/opencode-v2", "opencode-v2", now, now);
  db.prepare("INSERT INTO worktree (project_id, directory, time_created) VALUES (?, ?, ?)").run(projectId, "E:/fixture/opencode-v2", now);
  db.prepare(`INSERT INTO session_v2
    (id, project_id, slug, directory, path, title, version, agent, model, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "ses_v2alpha", projectId, "v2-alpha", "E:/fixture/opencode-v2", "", "OpenCode V2 Verify", "2.4.3", "build",
    JSON.stringify({ id: "fixture-model", providerID: "fixture" }), now, now + 20, 3, 4, 1, 2,
  );
  const message = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, 'ses_v2alpha', ?, ?, ?, ?, ?)");
  message.run("msg_v2_u1", "user", 1, now + 1, now + 1, JSON.stringify({ time: { created: now + 1 }, text: "hello v2", files: [{ data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=", mime: "image/png", source: { type: "inline" }, name: "pixel.png" }] }));
  message.run("msg_v2_a1", "assistant", 2, now + 2, now + 10, JSON.stringify({
    time: { created: now + 2, completed: now + 10 },
    agent: "build",
    model: { id: "fixture-model", providerID: "fixture" },
    content: [
      { type: "text", text: "inline text" },
      { type: "tool", id: "call-v2-1", name: "glob", state: { status: "completed", input: { pattern: "**/*" }, content: [{ type: "text", text: "a.ts" }] }, time: { created: now + 4, completed: now + 5 } },
    ],
    finish: "stop",
    cost: 0,
    tokens: { input: 3, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
  }));
  message.run("msg_v2_c1", "compaction", 3, now + 11, now + 11, JSON.stringify({ time: { created: now + 11 }, status: "completed", reason: "auto", summary: "v2 compacted" }));
  db.prepare("INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, 'ses_v2alpha', ?, ?, ?, ?, ?, ?)").run(
    "msg_v2_a1", 0, "reasoning", null, now + 3, now + 3, JSON.stringify({ type: "reasoning", text: "split reasoning" }),
  );
  db.close();
}

createFixtureDatabase();
createV2FixtureDatabase();
const sourceHashBefore = await fileHash(sourceDbPath);
const sourceV2HashBefore = await fileHash(sourceV2DbPath);

const noopAssetClient = {
  baseUrl: "",
  async upload() { throw new Error("unused"); },
  async head() { throw new Error("unused"); },
  async get() { throw new Error("unused"); },
  async putChunk() { throw new Error("unused"); },
  async complete() { throw new Error("unused"); },
  async delete() { throw new Error("unused"); },
};
const baseContext = {
  manifest,
  assetClient: noopAssetClient,
  signal: new AbortController().signal,
  permissions: manifest.permissions,
  effectiveCapabilities: manifest.capabilities,
  reportProgress() {},
  log: { debug() {}, info() {}, warn() {}, error() {} },
};
const sourceCtx = {
  ...baseContext,
  env: { OPENCODE_BINARY: openCodeExecutable, XDG_DATA_HOME: path.dirname(sourceRoot), HOME: homeDir, USERPROFILE: homeDir },
};
const targetCtx = {
  ...baseContext,
  env: { OPENCODE_BINARY: openCodeExecutable, XDG_DATA_HOME: path.dirname(targetRoot), HOME: homeDir, USERPROFILE: homeDir },
};
const sourceV2Ctx = {
  ...baseContext,
  env: { OPENCODE_BINARY: openCodeV2Executable, XDG_DATA_HOME: path.dirname(sourceV2Root), HOME: homeDir, USERPROFILE: homeDir },
};
const targetV2Ctx = {
  ...baseContext,
  env: { OPENCODE_BINARY: openCodeV2Executable, XDG_DATA_HOME: path.dirname(targetV2Root), HOME: homeDir, USERPROFILE: homeDir },
};

function isolatedCliEnv(root) {
  const harnessRoot = path.join(root, ".harnessbridge");
  return {
    ...process.env,
    XDG_DATA_HOME: path.dirname(root),
    XDG_CONFIG_HOME: path.join(harnessRoot, "config"),
    XDG_CACHE_HOME: path.join(harnessRoot, "cache"),
    XDG_STATE_HOME: path.join(harnessRoot, "state"),
    TMP: path.join(harnessRoot, "tmp"),
    TEMP: path.join(harnessRoot, "tmp"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
}

function runCli(root, cwd, args, options = {}) {
  const executable = options.executable ?? openCodeExecutable;
  const prefix = options.style === "v2" ? ["--standalone"] : ["--pure"];
  const result = spawnSync(executable, [...prefix, ...args], {
    cwd,
    env: isolatedCliEnv(root),
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`OpenCode CLI failed: ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

try {
  const detection = await adapter.detect(sourceCtx);
  assert.equal(detection.installed, true);
  assert.equal(detection.healthy, true);
  assert.equal(detection.metadata.nativeWrite, true);
  assert.equal(detection.version, "1.19.6");

  const page = await adapter.listSessions(sourceCtx, { limit: 100 });
  assert.equal(page.total, 2);
  assert.equal(page.sessions.length, 2);
  const alpha = page.sessions.find((session) => session.nativeId === "ses_alpha");
  assert.ok(alpha);
  assert.equal(alpha.title, "OpenCode Verify");
  assert.equal(alpha.messageCount, 6);
  assert.equal(alpha.projectRef.stableProjectKey, `opencode:${"a".repeat(40)}`);
  assert.equal((await adapter.listSessions(sourceCtx, { search: "hello opencode" })).total, 1);
  assert.equal((await adapter.listSessions(sourceCtx, { projectId: alpha.projectRef.stableProjectKey })).total, 1);
  assert.equal((await adapter.listSessions(sourceCtx, { includeArchived: true })).total, 3);
  const firstPage = await adapter.listSessions(sourceCtx, { limit: 1 });
  assert.equal(firstPage.sessions.length, 1);
  assert.equal(firstPage.nextCursor, "offset:1");

  const alphaRef = { pluginId: manifest.id, nativeId: alpha.nativeId, path: alpha.path, metadata: alpha.metadata };
  const read = await adapter.readSession(sourceCtx, alphaRef);
  assert.equal(read.ir.session.title, "OpenCode Verify");
  assert.equal(read.ir.entries.length, 8);
  assert.equal(read.ir.assets.length, 2);
  assert.ok(read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "reasoning" && block.text === "inspect files")));
  assert.ok(read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_call" && block.name === "glob")));
  assert.ok(read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_result" && block.toolCallId === "call-1")));
  assert.ok(read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "image")));
  assert.ok(read.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "artifact")));
  assert.match(read.ir.session.source.fingerprint.value, /^[a-f0-9]{64}$/);

  const sourceVerify = await adapter.verifySession(sourceCtx, alphaRef, { sourceRevisionHash: read.ir.session.source.fingerprint.value });
  assert.equal(sourceVerify.ok, true);

  const nativeId = "ses_verify00000000000000000001";
  const plan = await adapter.planWrite(targetCtx, {
    ir: read.ir,
    target: { pluginId: manifest.id, nativeId, metadata: { root: targetRoot, cwd: workspaceDir } },
    options: { targetPath: workspaceDir, conflictPolicy: "skip" },
  });
  assert.equal(plan.mode, "native");
  assert.equal(plan.extensions.nativeWrite, true);
  assert.equal(plan.extensions.writeSupport, "official-cli-import-v1");
  assert.equal(plan.source.pluginId, manifest.id);
  assert.equal(plan.source.path.absolutePath, sourceDbPath);
  assert.ok(plan.requiredCapabilities.includes("atomic_write"));
  const uuidPlan = await adapter.planWrite(targetCtx, {
    ir: read.ir,
    target: { pluginId: manifest.id, nativeId: "12345678-1234-5678-1234-567812345678", metadata: { root: targetRoot, cwd: workspaceDir } },
    options: { targetPath: workspaceDir, conflictPolicy: "skip" },
  });
  assert.equal(uuidPlan.target.nativeId, "ses_12345678123456781234567812345678");

  const operation = await adapter.beginWrite(targetCtx, plan, { operationId: "op-verify", idempotencyKey: "idem-verify", planHash: plan.extensions.planHash });
  assert.equal(operation.state, "STAGED");
  const repeated = await adapter.beginWrite(targetCtx, plan, { operationId: "op-verify", idempotencyKey: "idem-verify", planHash: plan.extensions.planHash });
  assert.equal(repeated.journalToken, operation.journalToken);
  await assert.rejects(
    adapter.beginWrite(targetCtx, plan, { operationId: "op-verify", idempotencyKey: "different", planHash: plan.extensions.planHash }),
    (error) => error.domainCode === "TARGET_WRITE_CONFLICT",
  );

  const committed = await adapter.commitWrite(targetCtx, operation, { planHash: plan.extensions.planHash });
  assert.equal(committed.state, "COMMITTED");
  assert.equal(committed.verification.ok, true);
  const committedAgain = await adapter.commitWrite(targetCtx, operation, { planHash: plan.extensions.planHash });
  assert.equal(committedAgain.state, "COMMITTED");
  assert.equal(committedAgain.operationId, committed.operationId);

  const listedByCli = JSON.parse(runCli(targetRoot, workspaceDir, ["session", "list", "--format", "json"]));
  assert.ok(listedByCli.some((session) => session.id === nativeId), "official CLI must list the imported session");
  const exportedByCli = JSON.parse(runCli(targetRoot, workspaceDir, ["export", nativeId]));
  assert.equal(exportedByCli.info.id, nativeId);
  assert.equal(exportedByCli.info.title, "OpenCode Verify");
  assert.equal(exportedByCli.messages.length, plan.extensions.nativePayload.messages.length);

  const writeVerify = await adapter.verifySession(targetCtx, committed.target, { planHash: plan.extensions.planHash });
  assert.equal(writeVerify.ok, true);
  assert.ok(writeVerify.checks.some((check) => check.name === "cli-export-semantic-hash" && check.ok));
  const written = await adapter.readSession(targetCtx, committed.target);
  assert.equal(written.ir.session.title, read.ir.session.title);
  assert.equal(written.ir.entries.length, read.ir.entries.length);
  assert.equal(written.ir.entries.filter((entry) => entry.role === "user").length, read.ir.entries.filter((entry) => entry.role === "user").length);
  assert.equal(written.ir.entries.filter((entry) => entry.role === "assistant").length, read.ir.entries.filter((entry) => entry.role === "assistant").length);

  const status = await adapter.operationStatus(targetCtx, operation.operationId);
  assert.equal(status.state, "COMMITTED");
  const nativeResume = await adapter.resumePlan(targetCtx, committed.target);
  assert.equal(nativeResume.mode, "native");
  assert.deepEqual(nativeResume.command.argv, ["--pure", "--session", nativeId]);
  const handoffResume = await adapter.resumePlan(targetCtx, committed.target, { mode: "handoff" });
  assert.equal(handoffResume.mode, "handoff");
  assert.ok(handoffResume.handoff.content.includes("hello opencode"));

  await assert.rejects(
    adapter.readSession(sourceCtx, { pluginId: manifest.id, nativeId: "escape", path: { namespace: "windows", absolutePath: path.join(runRoot, "outside.db"), original: "outside.db" } }),
    (error) => error.domainCode === "PERMISSION_DENIED" || error.domainCode === "SOURCE_NOT_FOUND",
  );

  const duplicatePlan = await adapter.planWrite(targetCtx, {
    ir: read.ir,
    target: { pluginId: manifest.id, nativeId, metadata: { root: targetRoot, cwd: workspaceDir } },
    options: { targetPath: workspaceDir, conflictPolicy: "skip" },
  });
  await assert.rejects(
    adapter.beginWrite(targetCtx, duplicatePlan, { operationId: "op-duplicate", idempotencyKey: "idem-duplicate", planHash: duplicatePlan.extensions.planHash }),
    (error) => error.domainCode === "TARGET_WRITE_CONFLICT",
  );

  const rolledBack = await adapter.rollbackWrite(targetCtx, operation);
  assert.equal(rolledBack.ok, true);
  const journal = JSON.parse(await fs.readFile(operation.journalToken, "utf8"));
  assert.equal(journal.state, "ROLLED_BACK");
  const afterRollbackRaw = runCli(targetRoot, workspaceDir, ["session", "list", "--format", "json"]);
  const afterRollback = afterRollbackRaw.trim() ? JSON.parse(afterRollbackRaw) : [];
  assert.ok(!afterRollback.some((session) => session.id === nativeId), "official CLI rollback must remove the imported session");
  await assert.rejects(fs.access(plan.extensions.manifestPath));
  assert.equal(await fileHash(sourceDbPath), sourceHashBefore, "source database must remain byte-for-byte unchanged");

  const detectionV2 = await adapter.detect(sourceV2Ctx);
  assert.equal(detectionV2.installed, true);
  assert.equal(detectionV2.healthy, true);
  assert.equal(detectionV2.version, "2.4.3");
  const pageV2 = await adapter.listSessions(sourceV2Ctx, { limit: 10 });
  assert.equal(pageV2.total, 1);
  const alphaV2 = pageV2.sessions[0];
  assert.equal(alphaV2.title, "OpenCode V2 Verify");
  assert.equal(alphaV2.metadata.schemaVersion, "v2");
  const readV2 = await adapter.readSession(sourceV2Ctx, { pluginId: manifest.id, nativeId: alphaV2.nativeId, path: alphaV2.path, metadata: alphaV2.metadata });
  assert.equal(readV2.ir.entries.length, 5);
  assert.equal(readV2.ir.assets.length, 1);
  assert.ok(readV2.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "reasoning" && block.text === "split reasoning")));
  assert.ok(readV2.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_call" && block.name === "glob")));
  assert.ok(readV2.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_result" && block.toolCallId === "call-v2-1")));

  const nativeIdV2 = "ses_verifyv2000000000000000001";
  const planV2 = await adapter.planWrite(targetV2Ctx, {
    ir: readV2.ir,
    target: { pluginId: manifest.id, nativeId: nativeIdV2, metadata: { root: targetV2Root, cwd: workspaceV2Dir } },
    options: { targetPath: workspaceV2Dir, conflictPolicy: "skip" },
  });
  assert.equal(planV2.extensions.targetSchema, "v2");
  assert.equal(planV2.extensions.writeSupport, "official-cli-import-v2");
  const operationV2 = await adapter.beginWrite(targetV2Ctx, planV2, { operationId: "op-verify-v2", idempotencyKey: "idem-verify-v2", planHash: planV2.extensions.planHash });
  const committedV2 = await adapter.commitWrite(targetV2Ctx, operationV2, { planHash: planV2.extensions.planHash });
  assert.equal(committedV2.state, "COMMITTED");
  assert.equal(committedV2.verification.ok, true);
  const listedByCliV2 = JSON.parse(runCli(targetV2Root, workspaceV2Dir, ["session", "list", "--format", "json"], { executable: openCodeV2Executable, style: "v2" }));
  assert.ok(listedByCliV2.some((session) => session.id === nativeIdV2));
  const exportedByCliV2 = JSON.parse(runCli(targetV2Root, workspaceV2Dir, ["session", "export", nativeIdV2], { executable: openCodeV2Executable, style: "v2" }));
  assert.equal(exportedByCliV2.info.id, nativeIdV2);
  assert.equal(exportedByCliV2.messages.length, planV2.extensions.nativePayload.messages.length);
  const writeVerifyV2 = await adapter.verifySession(targetV2Ctx, committedV2.target, { planHash: planV2.extensions.planHash });
  assert.equal(writeVerifyV2.ok, true);
  const writtenV2 = await adapter.readSession(targetV2Ctx, committedV2.target);
  assert.equal(writtenV2.ir.entries.length, readV2.ir.entries.length);
  assert.equal(writtenV2.ir.assets.length, readV2.ir.assets.length);
  const nativeResumeV2 = await adapter.resumePlan(targetV2Ctx, committedV2.target);
  assert.deepEqual(nativeResumeV2.command.argv, ["--standalone", "--session", nativeIdV2]);
  const rolledBackV2 = await adapter.rollbackWrite(targetV2Ctx, operationV2);
  assert.equal(rolledBackV2.ok, true);
  const afterRollbackV2Raw = runCli(targetV2Root, workspaceV2Dir, ["session", "list", "--format", "json"], { executable: openCodeV2Executable, style: "v2" });
  const afterRollbackV2 = afterRollbackV2Raw.trim() ? JSON.parse(afterRollbackV2Raw) : [];
  assert.ok(!afterRollbackV2.some((session) => session.id === nativeIdV2));
  assert.equal(await fileHash(sourceV2DbPath), sourceV2HashBefore, "v2 source database must remain byte-for-byte unchanged");

  console.log(JSON.stringify({
    ok: true,
    pluginId: manifest.id,
    version: manifest.version,
    selfContained: true,
    manifestMatchesPluginJson: true,
    runtimeRoots: manifest.extensions.runtime.fs,
    methods: requiredMethods,
    detection: { installed: detection.installed, healthy: detection.healthy, version: detection.version, nativeWrite: detection.metadata.nativeWrite },
    fixture: { sessions: page.total, alphaMessages: alpha.messageCount, alphaEntries: read.ir.entries.length, assets: read.ir.assets.length },
    write: {
      mode: plan.mode,
      strategy: plan.extensions.writeSupport,
      counts: plan.extensions.counts,
      committed: committed.state,
      verified: writeVerify.ok,
      cliListed: true,
      cliExportMessages: exportedByCli.messages.length,
      roundTripEntries: written.ir.entries.length,
      targetId: nativeId,
    },
    writeV2: {
      detectionVersion: detectionV2.version,
      schema: planV2.extensions.targetSchema,
      strategy: planV2.extensions.writeSupport,
      sourceEntries: readV2.ir.entries.length,
      sourceAssets: readV2.ir.assets.length,
      counts: planV2.extensions.counts,
      committed: committedV2.state,
      verified: writeVerifyV2.ok,
      cliListed: true,
      cliExportMessages: exportedByCliV2.messages.length,
      roundTripEntries: writtenV2.ir.entries.length,
      targetId: nativeIdV2,
      resumeArgv: nativeResumeV2.command.argv,
      rollbackOk: rolledBackV2.ok,
    },
    rollback: { ok: rolledBack.ok, journalState: journal.state, cliSessionAbsent: true },
    sourceUnchanged: true,
    sourceV2Unchanged: true,
    runRoot,
  }, null, 2));
} finally {
  await fs.rm(runRoot, { recursive: true, force: true });
}
