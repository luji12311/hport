import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(pluginRoot, "../..");
const scratchRoot = path.join(workspaceRoot, "_scratch", "qwen-code-worker");
await fs.mkdir(scratchRoot, { recursive: true });
const runRoot = await fs.mkdtemp(path.join(scratchRoot, "run-"));
const home = path.join(runRoot, "home");
const qwenHome = path.join(home, ".qwen");
const cwd = path.join(runRoot, "workspace");
const projectBucket = cwd.replace(/[^a-zA-Z0-9]/g, "-");
const chatsDir = path.join(qwenHome, "projects", projectBucket, "chats");
const sourceId = "11111111-1111-1111-1111-111111111111";
const archivedId = "33333333-3333-3333-3333-333333333333";
const previewId = "44444444-4444-4444-4444-444444444444";
const sourcePath = path.join(chatsDir, `${sourceId}.jsonl`);
const previewPath = path.join(qwenHome, "projects", "preview-bucket", `${previewId}.jsonl`);
const dataRoot = path.join(runRoot, "plugin-data");
const workerPath = path.join(runRoot, "plugin-worker.bundle.cjs");
let child;

try {
  const built = spawnSync(process.execPath, [path.join(pluginRoot, "build.mjs")], { cwd: pluginRoot, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);

  await fs.mkdir(chatsDir, { recursive: true });
  await fs.mkdir(path.join(chatsDir, "archive"), { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(dataRoot, { recursive: true });
  const createdAt = "2026-11-29T00:00:00.000Z";
  const records = [
    {
      uuid: "u1", parentUuid: null, sessionId: sourceId, timestamp: createdAt, type: "user", cwd, version: "0.29.1",
      message: { role: "user", parts: [{ text: "worker smoke user" }] },
      systemPayload: { displayText: "worker smoke user", hookContext: "" },
    },
    {
      uuid: "a1", parentUuid: "u1", sessionId: sourceId, timestamp: "2026-11-29T00:00:01.000Z", type: "assistant", cwd, version: "0.29.1", model: "qwen-test",
      message: { role: "assistant", parts: [{ text: "worker smoke thought", thought: true }, { text: "worker smoke assistant" }] },
    },
    {
      uuid: "a1", parentUuid: "u1", sessionId: sourceId, timestamp: "2026-11-29T00:00:01.500Z", type: "assistant", cwd, version: "0.29.1", model: "qwen-test",
      message: { role: "assistant", parts: [{ functionCall: { id: "call-1", name: "read_file", args: { path: "README.md" } } }, { inlineData: { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" } }] },
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    },
    {
      uuid: "t1", parentUuid: "a1", sessionId: sourceId, timestamp: "2026-11-29T00:00:02.000Z", type: "tool_result", cwd, version: "0.29.1",
      message: { role: "user", parts: [{ functionResponse: { id: "call-1", name: "read_file", response: { output: "worker smoke tool result" } } }] },
      toolCallResult: { callId: "call-1", status: "success" },
    },
    {
      uuid: "s1", parentUuid: "t1", sessionId: sourceId, timestamp: "2026-11-29T00:00:03.000Z", type: "system", subtype: "custom_title", cwd, version: "0.29.1",
      systemPayload: { customTitle: "Qwen Worker Smoke", titleSource: "manual" },
    },
  ];
  await fs.writeFile(sourcePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  await fs.writeFile(sourcePath.replace(/\.jsonl$/i, ".title.json"), JSON.stringify({ version: 1, displayName: "Sidecar Must Lose", source: "auto", updatedAt: createdAt }, null, 2) + "\n", "utf8");
  const archivedPath = path.join(chatsDir, "archive", `${archivedId}.jsonl`);
  await fs.writeFile(archivedPath, `${JSON.stringify({ ...records[0], uuid: "au1", sessionId: archivedId, message: { role: "user", parts: [{ text: "archived worker" }] }, systemPayload: { displayText: "archived worker", hookContext: "" } })}\n`, "utf8");
  await fs.mkdir(path.dirname(previewPath), { recursive: true });
  const previewRecords = [
    { type: "user", uuid: "p1", parentUuid: null, isSidechain: false, sessionId: previewId, timestamp: createdAt, cwd, version: "1.0.0", message: { role: "user", content: [{ type: "text", text: "preview user" }] } },
    { type: "attachment", uuid: "p-attach", parentUuid: "p1", isSidechain: false, sessionId: previewId, timestamp: "2026-11-29T00:00:00.500Z", cwd, version: "1.0.0", userType: "external", attachment: { type: "file", name: "README.md" } },
    { type: "assistant", uuid: "p2", parentUuid: "p-attach", isSidechain: false, sessionId: previewId, timestamp: "2026-11-29T00:00:01.000Z", cwd, version: "1.0.0", message: { role: "assistant", content: [{ type: "thinking", thinking: "preview thought", signature: "preview-signature" }, { type: "text", text: "preview assistant" }, { type: "tool_use", id: "preview-call", name: "read_file", input: { path: "README.md" } }] } },
    { type: "user", uuid: "p3", parentUuid: "p2", isSidechain: false, sessionId: previewId, timestamp: "2026-11-29T00:00:02.000Z", cwd, version: "1.0.0", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "preview-call", content: [{ type: "text", text: "preview tool result" }], is_error: false }] } },
    { type: "custom-title", sessionId: previewId, customTitle: "Preview Transcript Smoke" },
    { type: "active-leaf", sessionId: previewId, leafUuid: "p3", explicit: false, timestamp: 1793289602000 },
  ];
  await fs.writeFile(previewPath, `${previewRecords.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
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
      fs: { readRoots: [qwenHome, pluginRoot, workerPath], writeRoots: [dataRoot] },
      env: { inherit: false, allowedKeys: ["HOME", "USERPROFILE", "QWEN_HOME", "QWEN_RUNTIME_DIR", "QWEN_CONFIG_DIR", "QWEN_CLI_HOME", "QWEN_CONFIG_DIR_NAME"] },
      network: { allowHosts: [] },
    },
  };
  child = spawn(process.execPath, [
    "--no-addons",
    "--no-warnings",
    "--unhandled-rejections=strict",
    "--permission", `--allow-fs-read=${workerPath}`,
    "--permission", `--allow-fs-read=${pluginRoot}`,
    "--permission", `--allow-fs-read=${qwenHome}`,
    "--permission", `--allow-fs-write=${dataRoot}`,
    workerPath,
  ], {
    cwd: pluginRoot,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG: JSON.stringify(config),
      ELECTRON_RUN_AS_NODE: "1",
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
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = String(nextId++);
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`worker RPC timeout: ${method}\n${stderr}`));
    }, 20_000);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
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
  assert.equal(initialized.effectiveCapabilities.includes("write"), false);
  assert.equal(initialized.effectiveCapabilities.includes("resume.native"), false);

  const detection = await rpc("detect");
  assert.equal(detection.installed, true);
  assert.equal(detection.metadata.readOnly, true);

  const page = await rpc("listSessions", { query: { limit: 100 } });
  assert.equal(page.total, 2);
  const sourceSummary = page.sessions.find((session) => session.nativeId === sourceId);
  assert.equal(sourceSummary.title, "Qwen Worker Smoke");
  assert.equal(sourceSummary.metadata.parserProfile, "qwen-code-chat-v1");
  const archivedPage = await rpc("listSessions", { query: { includeArchived: true, limit: 100 } });
  assert.equal(archivedPage.total, 3);

  const previewRead = await rpc("readSession", { ref: { pluginId: manifest.id, nativeId: previewId, metadata: { root: qwenHome } } });
  assert.equal(previewRead.ir.extensions.parserProfile, "qwen-code-transcript-v1");
  assert.equal(previewRead.ir.extensions.storageLayout, "direct");
  assert.equal(previewRead.ir.session.title, "Preview Transcript Smoke");
  assert.deepEqual(previewRead.ir.entries.map((entry) => entry.role), ["user", "system", "assistant", "user"]);
  assert.equal(previewRead.ir.entries[2].blocks.some((block) => block.type === "reasoning" && block.text === "preview thought" && block.signature === "preview-signature"), true);
  assert.equal(previewRead.ir.entries[2].blocks.some((block) => block.type === "tool_call" && block.id === "preview-call"), true);
  assert.equal(previewRead.ir.entries[3].blocks.some((block) => block.type === "tool_result" && block.toolCallId === "preview-call"), true);

  const read = await rpc("readSession", { ref: { pluginId: manifest.id, nativeId: sourceId, metadata: { root: qwenHome } } });
  assert.equal(read.ir.session.source.nativeId, sourceId);
  assert.equal(read.ir.session.title, "Qwen Worker Smoke");
  assert.equal(read.ir.extensions.parserProfile, "qwen-code-chat-v1");
  assert.deepEqual(read.ir.entries.map((entry) => entry.role), ["user", "assistant", "user"]);
  assert.equal(read.ir.entries[1].blocks.some((block) => block.type === "reasoning" && block.text === "worker smoke thought"), true);
  assert.equal(read.ir.entries[1].blocks.some((block) => block.type === "tool_call" && block.id === "call-1"), true);
  assert.equal(read.ir.entries[2].blocks.some((block) => block.type === "tool_result" && block.toolCallId === "call-1"), true);
  assert.equal(read.ir.entries[1].usage.totalTokens, 15);
  assert.equal(read.ir.assets.some((asset) => asset.kind === "image" && asset.storage.mode === "inline"), true);
  assert.equal(read.ir.entries[1].blocks.some((block) => block.type === "image"), true);

  const verifiedSource = await rpc("verifySession", { ref: { pluginId: manifest.id, nativeId: sourceId, metadata: { root: qwenHome } }, expected: { sourceRevisionHash: read.ir.session.source.fingerprint.value } });
  assert.equal(verifiedSource.ok, true);

  const plan = await rpc("planWrite", {
    input: {
      ir: read.ir,
      target: { pluginId: manifest.id, nativeId: "22222222-2222-2222-2222-222222222222", metadata: { root: qwenHome, cwd } },
    },
  });
  assert.equal(plan.mode, "handoff");
  assert.equal(plan.extensions.nativeWrite, false);
  const operation = await rpc("beginWrite", { plan, operationId: "worker-op", idempotencyKey: "worker-idem", planHash: plan.extensions.planHash });
  assert.equal(operation.state, "STAGED");
  const status = await rpc("operation.status", { operationId: operation.operationId });
  assert.equal(status.state, "STAGED");
  await assert.rejects(rpc("commitWrite", { journalToken: operation.journalToken, planHash: plan.extensions.planHash }), (error) => {
    const payload = JSON.parse(error.message);
    return payload.data?.domainCode === "CAPABILITY_UNAVAILABLE";
  });
  const verifiedTarget = await rpc("verifySession", { ref: { pluginId: manifest.id, nativeId: sourceId, metadata: { root: qwenHome } }, expected: { planHash: plan.extensions.planHash } });
  assert.equal(verifiedTarget.ok, false);
  assert.equal(verifiedTarget.checks.some((check) => check.name === "native-write-committed" && check.ok === false), true);
  const resume = await rpc("resumePlan", { ref: { pluginId: manifest.id, nativeId: sourceId, metadata: { root: qwenHome } }, mode: "native" });
  assert.equal(resume.mode, "handoff");
  assert.equal(resume.extensions.nativeResume, false);
  assert.match(resume.handoff.content, /worker smoke assistant/);
  const rolledBack = await rpc("rollbackWrite", { operationId: operation.operationId, journalToken: operation.journalToken });
  assert.equal(rolledBack.ok, true);

  await assert.rejects(rpc("readSession", { ref: { pluginId: manifest.id, nativeId: sourceId, path: { namespace: "windows", absolutePath: path.join(runRoot, "outside.jsonl"), original: path.join(runRoot, "outside.jsonl") } } }), (error) => {
    const payload = JSON.parse(error.message);
    return payload.data?.domainCode === "PERMISSION_DENIED";
  });

  const pluginModule = await import(pathToFileURL(path.join(pluginRoot, "dist", "index.js")).href);
  const previewRootDetection = await pluginModule.adapter.detect({
    env: { HOME: home, USERPROFILE: home, QWEN_HOME: "", QWEN_RUNTIME_DIR: "", QWEN_CONFIG_DIR: "", QWEN_CLI_HOME: "", QWEN_CONFIG_DIR_NAME: ".qwen-preview" },
    signal: new AbortController().signal,
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  assert.equal(previewRootDetection.storageRoots[0].absolutePath, path.join(home, ".qwen-preview"));
  assert.equal(previewRootDetection.metadata.rootSource, "QWEN_CONFIG_DIR_NAME");

  const sourceHashAfter = createHash("sha256").update(await fs.readFile(sourcePath)).digest("hex");
  assert.equal(sourceHashAfter, sourceHashBefore);
  console.log(JSON.stringify({ ok: true, pluginId: manifest.id, worker: true, sourceId, archivedId, previewId, profile: "qwen-code-chat-v1", previewProfile: "qwen-code-transcript-v1/direct", handoffOnly: true, rollback: true, sourceUnchanged: true, runRoot, stderrTail: stderr.slice(-500) }, null, 2));
} finally {
  if (child && child.exitCode === null) {
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 3_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }
  await fs.rm(runRoot, { recursive: true, force: true });
}
