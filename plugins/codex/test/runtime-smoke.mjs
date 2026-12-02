import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(pluginRoot, "../..");
const temp = await fs.mkdtemp(path.join(tmpdir(), "hb-codex-worker-"));
const home = path.join(temp, "home");
const codexHome = path.join(home, ".codex");
const cwd = path.join(temp, "workspace");
const sourceRoot = path.join(codexHome, "sessions");
const sourceDir = path.join(sourceRoot, "2026", "01", "01");
const sourceId = "11111111-1111-1111-1111-111111111111";
const targetId = "22222222-2222-2222-2222-222222222222";
let child;

try {
  const built = spawnSync(process.execPath, [path.join(pluginRoot, "build.mjs")], { cwd: pluginRoot, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);

  await fs.mkdir(sourceDir, { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  const source = path.join(sourceDir, `rollout-2026-01-01T00-00-00-${sourceId}.jsonl`);
  const records = [
    { timestamp: "2026-01-01T00:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: sourceId, session_id: sourceId, timestamp: "2026-01-01T00:00:00.000Z", cwd, cli_version: "0.130.0", originator: "codex_cli_rs", source: "cli", model_provider: "openai" } },
    { timestamp: "2026-01-01T00:00:00.100Z", ordinal: 1, type: "turn_context", payload: { cwd, model: "gpt-test", approval_policy: "on-request", sandbox_policy: { type: "workspace-write" } } },
    { timestamp: "2026-01-01T00:00:01.000Z", ordinal: 2, type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "worker smoke user" }] } },
    { timestamp: "2026-01-01T00:00:02.000Z", ordinal: 3, type: "response_item", payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "worker smoke assistant" }] } },
  ];
  await fs.writeFile(source, records.map((record) => JSON.stringify(record)).join("\n") + "\n");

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
  const dataRoot = path.join(temp, "plugin-data");
  const config = {
    pluginId: manifest.id,
    entryPath: path.join(pluginRoot, "dist", "index.js"),
    manifest,
    requestTimeoutMs: 20_000,
    policy: {
      permissions: manifest.permissions,
      pluginRoot,
      dataRoot,
      fs: { readRoots: [codexHome], writeRoots: [codexHome, dataRoot] },
      env: { inherit: false, allowedKeys: [] },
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
    `--allow-fs-read=${codexHome}`,
    `--allow-fs-write=${codexHome}`,
    `--allow-fs-write=${dataRoot}`,
    workerPath,
  ];
  child = spawn(process.execPath, execArgs, {
    cwd: pluginRoot,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: codexHome,
      HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG: JSON.stringify(config),
      ELECTRON_RUN_AS_NODE: "1",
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
      reject(new Error(`worker RPC timeout: ${method}`));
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

  const page = await rpc("listSessions", { query: { filters: { root: sourceRoot } } });
  assert.equal(page.sessions.length, 1);
  const read = await rpc("readSession", { ref: { pluginId: manifest.id, nativeId: sourceId, metadata: { root: sourceRoot } } });
  assert.equal(read.ir.session.source.nativeId, sourceId);

  const plan = await rpc("planWrite", {
    input: {
      ir: read.ir,
      target: { pluginId: manifest.id, nativeId: targetId, metadata: { root: sourceRoot, cwd } },
    },
  });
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
  const nativeMeta = nativeText.trim().split("\n").map((line) => JSON.parse(line)).find((record) => record.type === "session_meta");
  assert.equal(nativeMeta.payload.source, "cli");
  assert.equal(nativeMeta.payload.session_id, targetId);
  const sessionIndexPath = path.join(codexHome, "session_index.jsonl");
  const sessionIndex = (await fs.readFile(sessionIndexPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(sessionIndex.find((record) => record.id === targetId)?.thread_name, "worker smoke user");
  const verified = await rpc("verifySession", { ref: result.target, expected: { planHash: plan.extensions.planHash } });
  assert.equal(verified.ok, true);
  const rolledBack = await rpc("rollbackWrite", { operationId: operation.operationId, journalToken: operation.journalToken });
  assert.equal(rolledBack.ok, true);
  await assert.rejects(fs.access(plan.extensions.targetPath));
  await assert.rejects(fs.access(sessionIndexPath));

  const pluginModule = await import(pathToFileURL(path.join(pluginRoot, "dist", "index.js")).href);
  assert.equal(pluginModule.default, pluginModule.adapter);
  console.log(JSON.stringify({ ok: true, pluginId: manifest.id, worker: true, targetId, rollback: true }));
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
