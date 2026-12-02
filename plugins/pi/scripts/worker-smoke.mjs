import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(pluginRoot, "../..");
const scratchArg = process.argv.indexOf("--scratch");
const scratchRoot = path.resolve(scratchArg >= 0 && process.argv[scratchArg + 1] ? process.argv[scratchArg + 1] : "E:\\杂\\杂\\_scratch\\pi-native-write");
await fs.mkdir(scratchRoot, { recursive: true });
const runRoot = await fs.mkdtemp(path.join(scratchRoot, "worker-"));
const homeDir = path.join(runRoot, "home");
const agentDir = path.join(homeDir, ".pi", "agent");
const sessionRoot = path.join(agentDir, "sessions");
const workspaceDir = path.join(runRoot, "workspace");
const sourcePath = path.join(sessionRoot, "source.jsonl");
const dataRoot = path.join(runRoot, "plugin-data");
const workerPath = path.join(runRoot, "plugin-worker.bundle.cjs");
const sourceId = "worker-source";
const targetId = `worker-target-${Date.now()}`;
const title = "Pi Worker Smoke";
const createdAt = new Date().toISOString();
const messageTimestamp = Date.parse(createdAt);

await fs.mkdir(path.dirname(sourcePath), { recursive: true });
await fs.mkdir(workspaceDir, { recursive: true });
await fs.mkdir(dataRoot, { recursive: true });
const records = [
  { type: "session", version: 3, id: sourceId, timestamp: createdAt, cwd: workspaceDir },
  { type: "message", id: "u1", parentId: null, timestamp: createdAt, message: { role: "user", content: "worker user", timestamp: messageTimestamp } },
  { type: "message", id: "a1", parentId: "u1", timestamp: createdAt, message: { role: "assistant", content: [{ type: "text", text: "worker assistant" }], api: "openai-completions", provider: "worker", model: "worker-model", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: messageTimestamp + 1 } },
  { type: "session_info", id: "n1", parentId: "a1", timestamp: createdAt, name: title },
];
await fs.writeFile(sourcePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
const sourceHashBefore = createHash("sha256").update(await fs.readFile(sourcePath)).digest("hex");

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
    fs: { readRoots: [agentDir], writeRoots: [agentDir, dataRoot] },
    env: { inherit: false, allowedKeys: ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"] },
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
  `--allow-fs-read=${agentDir}`,
  `--allow-fs-write=${agentDir}`,
  `--allow-fs-write=${dataRoot}`,
  workerPath,
], {
  cwd: pluginRoot,
  env: {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: sessionRoot,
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
    }, 20_000);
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
  const read = await rpc("readSession", { ref: { pluginId: manifest.id, nativeId: sourceId, metadata: { root: sessionRoot } } });
  assert.equal(read.ir.session.title, title);
  const plan = await rpc("planWrite", {
    input: {
      ir: read.ir,
      target: { pluginId: manifest.id, nativeId: targetId, metadata: { root: sessionRoot, cwd: workspaceDir } },
    },
  });
  assert.equal(plan.mode, "native");
  const operation = await rpc("beginWrite", {
    plan,
    operationId: `op-${targetId}`,
    idempotencyKey: `idem-${targetId}`,
    planHash: plan.extensions.planHash,
  });
  assert.equal(operation.state, "STAGED");
  const committed = await rpc("commitWrite", { journalToken: operation.journalToken, planHash: plan.extensions.planHash });
  assert.equal(committed.state, "COMMITTED");
  assert.equal(committed.verification.ok, true);
  const verified = await rpc("verifySession", { ref: committed.target, expected: { planHash: plan.extensions.planHash } });
  assert.equal(verified.ok, true);
  const status = await rpc("operation.status", { operationId: operation.operationId });
  assert.equal(status.state, "COMMITTED");
  const rolledBack = await rpc("rollbackWrite", { operationId: operation.operationId, journalToken: operation.journalToken });
  assert.equal(rolledBack.ok, true);
  await assert.rejects(fs.access(plan.extensions.targetPath));
  await assert.rejects(fs.access(plan.extensions.manifestPath));
  const sourceHashAfter = createHash("sha256").update(await fs.readFile(sourcePath)).digest("hex");
  assert.equal(sourceHashAfter, sourceHashBefore);
  console.log(JSON.stringify({
    ok: true,
    pluginId: manifest.id,
    version: manifest.version,
    worker: true,
    targetId,
    commitState: committed.state,
    verifyOk: verified.ok,
    operationState: status.state,
    rollbackOk: rolledBack.ok,
    sourceUnchanged: true,
    runRoot,
    stderrTail: stderr.slice(-500),
  }, null, 2));
} finally {
  child.stdin.end();
  const timeout = setTimeout(() => child.kill(), 5_000);
  const code = await exit;
  clearTimeout(timeout);
  if (code !== 0 && code !== null) throw new Error(`worker exited with ${code}\n${stderr}`);
}
