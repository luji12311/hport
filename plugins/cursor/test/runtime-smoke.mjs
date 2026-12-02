import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createCursorFixture, hashFile } from "./fixture.mjs";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(pluginRoot, "../..");
const scratchRoot = path.join(workspaceRoot, "_scratch");
await fs.mkdir(scratchRoot, { recursive: true });
const temp = await fs.mkdtemp(path.join(scratchRoot, `cursor-worker-${randomUUID()}-`));
let child;

try {
  const built = spawnSync(process.execPath, [path.join(pluginRoot, "build.mjs")], { cwd: pluginRoot, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);

  const fixture = await createCursorFixture(temp);
  const before = await hashFile(fixture.dbPath);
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
      dataRoot: temp,
      fs: { readRoots: [fixture.userRoot, fixture.installRoot], writeRoots: [] },
      env: { inherit: false, allowedKeys: ["CURSOR_USER_DIR", "CURSOR_INSTALL_DIR", "CURSOR_VERSION", "HOME", "USERPROFILE"] },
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
    `--allow-fs-read=${fixture.userRoot}`,
    `--allow-fs-read=${fixture.installRoot}`,
    workerPath,
  ];
  child = spawn(process.execPath, execArgs, {
    cwd: pluginRoot,
    env: {
      ...process.env,
      HOME: temp,
      USERPROFILE: temp,
      CURSOR_USER_DIR: fixture.userRoot,
      CURSOR_INSTALL_DIR: fixture.installRoot,
      CURSOR_VERSION: "3.31.15",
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
      if (message.error) {
        const error = new Error(message.error.message);
        error.rpcError = message.error;
        request.reject(error);
      } else {
        request.resolve(message.result);
      }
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

  const detection = await rpc("detect");
  assert.equal(detection.installed, true);
  assert.equal(detection.healthy, true);
  assert.equal(detection.version, "3.31.15");

  const page = await rpc("listSessions", { query: { limit: 100 } });
  assert.equal(page.total, 1);
  const read = await rpc("readSession", { ref: fixture.ref });
  assert.equal(read.ir.entries.length, 5);
  assert.equal(read.ir.extensions.cursor.orderSource, "composerConvHeaders");
  assert.equal(read.ir.assets.length, 2);

  const verified = await rpc("verifySession", {
    ref: fixture.ref,
    expected: { sourceRevisionHash: read.ir.session.source.sourceRevision.value },
  });
  assert.equal(verified.ok, true);

  const plan = await rpc("planWrite", {
    input: {
      ir: read.ir,
      target: { pluginId: manifest.id, nativeId: "worker-handoff", metadata: { root: fixture.userRoot } },
      sourceRevisionHash: read.ir.session.source.sourceRevision.value,
    },
  });
  assert.equal(plan.mode, "handoff");
  const operation = await rpc("beginWrite", {
    plan,
    operationId: "worker-op",
    idempotencyKey: "worker-idem",
    planHash: plan.extensions.planHash,
  });
  assert.equal(operation.state, "STAGED");

  let commitError;
  try {
    await rpc("commitWrite", { journalToken: operation.journalToken, planHash: plan.extensions.planHash });
  } catch (error) {
    commitError = error;
  }
  assert.equal(commitError?.rpcError?.data?.domainCode, "CAPABILITY_UNAVAILABLE");

  const status = await rpc("operation.status", { operationId: operation.operationId });
  assert.equal(status.state, "STAGED");
  const rollback = await rpc("rollbackWrite", { operationId: operation.operationId, journalToken: operation.journalToken });
  assert.equal(rollback.ok, true);

  const after = await hashFile(fixture.dbPath);
  assert.equal(after, before, "Cursor database changed during worker smoke");
  console.log(JSON.stringify({ ok: true, pluginId: manifest.id, worker: true, version: detection.version, sessions: page.total, entries: read.ir.entries.length, assets: read.ir.assets.length, writeMode: plan.mode, commitDomainCode: commitError.rpcError.data.domainCode, databaseUnchanged: true }, null, 2));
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
