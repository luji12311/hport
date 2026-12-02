import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { build } from "esbuild";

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
  "operationStatus",
  "cancelOperation",
  "dispose",
];
const missingMethods = requiredMethods.filter((method) => typeof adapter[method] !== "function");
if (missingMethods.length > 0) throw new Error(`adapter is missing methods: ${missingMethods.join(", ")}`);

const source = await fs.readFile(entryPath, "utf8");
const importPattern = /\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g;
const nonBuiltinImports = [...source.matchAll(importPattern)]
  .map((match) => match[1])
  .filter((specifier) => !specifier.startsWith("node:"));
if (nonBuiltinImports.length > 0) throw new Error(`dist/index.js contains non-builtin imports: ${nonBuiltinImports.join(", ")}`);

const runtimeFs = manifest.extensions?.runtime?.fs;
if (!isDeepStrictEqual(runtimeFs, { read: ["~"], write: ["~/.aider"] })) throw new Error(`Aider runtime fs roots are incorrect: ${JSON.stringify(runtimeFs)}`);
if (!manifest.capabilities.includes("write") || !manifest.capabilities.includes("atomic_write")) throw new Error("Aider manifest must declare write and atomic_write capabilities");
if (!manifest.permissions.includes("fs.write") || !manifest.permissions.includes("session.write")) throw new Error("Aider manifest must declare fs.write and session.write permissions");
if (manifest.extensions?.nativeWrite !== "official-markdown-custom-file-atomic" || manifest.extensions?.readOnly !== false) throw new Error("Aider manifest must declare native Markdown write support");

const scratchRoot = path.resolve(pluginRoot, "..", "..", "_scratch");
await fs.mkdir(scratchRoot, { recursive: true });
const fixtureRoot = await fs.mkdtemp(path.join(scratchRoot, `aider-plugin-verify-${randomUUID()}-`));
const homeDir = path.join(fixtureRoot, "home");
const projectDir = path.join(homeDir, "project-alpha");
const aiderRoot = path.join(homeDir, ".aider", "harnessbridge");
const sourcePath = path.join(projectDir, ".aider.chat.history.md");
const corruptPath = path.join(projectDir, "empty.md");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function fileHash(filePath) {
  return sha256(await fs.readFile(filePath));
}

const fixtureText = `# aider chat started at 2026-01-02 03:04:05

#### hello aider
#### second line

Hello from Aider.

> tool output line 1
> tool output line 2

#### follow up

Follow-up answer.

# aider chat started at 2026-02-03 04:05:06

#### another session

Another answer.
`;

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
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(aiderRoot, { recursive: true });
  await fs.writeFile(sourcePath, fixtureText, "utf8");
  await fs.writeFile(corruptPath, "", "utf8");

  const workerPath = path.join(fixtureRoot, "plugin-worker.bundle.cjs");
  await build({
    entryPoints: [path.resolve(pluginRoot, "..", "..", "packages", "plugin-sdk", "src", "worker.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: workerPath,
    logLevel: "silent",
  });
  const runtimeHome = path.join(fixtureRoot, "runtime-home");
  const runtimeAiderRoot = path.join(runtimeHome, ".aider", "harnessbridge");
  const runtimeSourcePath = path.join(runtimeHome, ".aider.chat.history.md");
  await fs.mkdir(runtimeAiderRoot, { recursive: true });
  await fs.writeFile(runtimeSourcePath, fixtureText, "utf8");
  const workerDataRoot = path.join(fixtureRoot, "worker-data");
  const workerConfig = {
    pluginId: manifest.id,
    entryPath,
    manifest,
    requestTimeoutMs: 15000,
    policy: {
      permissions: manifest.permissions,
      pluginRoot,
      dataRoot: workerDataRoot,
      fs: { readRoots: [runtimeHome], writeRoots: [runtimeAiderRoot, workerDataRoot] },
      env: { inherit: false, allowedKeys: ["HOME", "USERPROFILE", "AIDER_VERSION", "AIDER_CHAT_HISTORY_FILE"] },
      network: { allowHosts: [] },
    },
  };
  const worker = spawn(process.execPath, [
    "--no-addons",
    "--no-warnings",
    "--unhandled-rejections=strict",
    "--permission",
    `--allow-fs-read=${workerPath}`,
    `--allow-fs-read=${pluginRoot}`,
    `--allow-fs-read=${runtimeHome}`,
    `--allow-fs-write=${runtimeAiderRoot}`,
    `--allow-fs-write=${workerDataRoot}`,
    workerPath,
  ], {
    cwd: pluginRoot,
    env: {
      ...process.env,
      HOME: runtimeHome,
      USERPROFILE: runtimeHome,
      AIDER_VERSION: "0.47.2-dev",
      HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG: JSON.stringify(workerConfig),
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let workerStderr = "";
  let workerBuffer = "";
  const workerResponses = new Map();
  worker.stderr.on("data", (chunk) => { workerStderr += chunk.toString("utf8"); });
  worker.stdout.on("data", (chunk) => {
    workerBuffer += chunk.toString("utf8");
    let newline = workerBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = workerBuffer.slice(0, newline).replace(/\r$/, "");
      workerBuffer = workerBuffer.slice(newline + 1);
      if (line.trim()) {
        try {
          const record = JSON.parse(line);
          if (record.id) workerResponses.set(record.id, record);
        } catch {
          // Diagnostics are carried on stderr; stdout is strict JSONL.
        }
      }
      newline = workerBuffer.indexOf("\n");
    }
  });
  const workerExit = new Promise((resolve) => worker.once("exit", (code) => resolve(code)));
  function workerRpc(id, method, params) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = setInterval(() => {
        const response = workerResponses.get(id);
        if (response) {
          clearInterval(poll);
          resolve(response);
        } else if (Date.now() - started > 15000) {
          clearInterval(poll);
          reject(new Error(`worker RPC timed out: ${method}\n${workerStderr}`));
        }
      }, 10);
      worker.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  const workerInit = await workerRpc("init", "initialize", {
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
  if (workerInit.error) throw new Error(`worker initialize failed: ${JSON.stringify(workerInit.error)}\n${workerStderr}`);
  const workerDetect = await workerRpc("detect", "detect", {});
  if (workerDetect.error || workerDetect.result?.version !== "0.47.2-dev") throw new Error(`worker detect failed: ${JSON.stringify(workerDetect)}\n${workerStderr}`);
  const workerList = await workerRpc("list", "listSessions", { query: { limit: 10 } });
  if (workerList.error || workerList.result?.total !== 2) throw new Error(`worker listSessions failed: ${JSON.stringify(workerList)}\n${workerStderr}`);
  const workerSummary = workerList.result.sessions[0];
  const workerRead = await workerRpc("read", "readSession", {
    ref: {
      pluginId: manifest.id,
      nativeId: workerSummary.nativeId,
      path: workerSummary.path,
      metadata: workerSummary.metadata,
    },
  });
  if (workerRead.error || workerRead.result?.ir?.entries?.length !== 5) throw new Error(`worker readSession failed: ${JSON.stringify(workerRead)}\n${workerStderr}`);
  const workerPlan = await workerRpc("plan", "planWrite", {
    input: {
      ir: workerRead.result.ir,
      target: { pluginId: manifest.id, nativeId: "worker-imported", metadata: { root: runtimeAiderRoot } },
    },
  });
  if (workerPlan.error || workerPlan.result?.mode !== "native") throw new Error(`worker planWrite failed: ${JSON.stringify(workerPlan)}\n${workerStderr}`);
  const workerOperation = await workerRpc("begin", "beginWrite", {
    plan: workerPlan.result,
    operationId: "worker-write-op",
    idempotencyKey: "worker-write-idem",
    planHash: workerPlan.result.extensions.planHash,
  });
  if (workerOperation.error || workerOperation.result?.state !== "STAGED") throw new Error(`worker beginWrite failed: ${JSON.stringify(workerOperation)}\n${workerStderr}`);
  const workerCommit = await workerRpc("commit", "commitWrite", { journalToken: workerOperation.result.journalToken, planHash: workerPlan.result.extensions.planHash });
  if (workerCommit.error || workerCommit.result?.state !== "COMMITTED" || workerCommit.result?.verification?.ok !== true) throw new Error(`worker commitWrite failed: ${JSON.stringify(workerCommit)}\n${workerStderr}`);
  const workerVerify = await workerRpc("verify", "verifySession", { ref: workerCommit.result.target, expected: { planHash: workerPlan.result.extensions.planHash } });
  if (workerVerify.error || workerVerify.result?.ok !== true) throw new Error(`worker verifySession failed: ${JSON.stringify(workerVerify)}\n${workerStderr}`);
  const workerRollback = await workerRpc("rollback", "rollbackWrite", { operationId: workerOperation.result.operationId, journalToken: workerOperation.result.journalToken });
  if (workerRollback.error || workerRollback.result?.ok !== true) throw new Error(`worker rollbackWrite failed: ${JSON.stringify(workerRollback)}\n${workerStderr}`);
  worker.stdin.end();
  const workerExitCode = await workerExit;
  if (workerExitCode !== 0) throw new Error(`worker exited with ${workerExitCode}\n${workerStderr}`);

  const ctx = {
    manifest,
    assetClient: noopAssetClient,
    signal: new AbortController().signal,
    permissions: manifest.permissions,
    effectiveCapabilities: manifest.capabilities,
    env: { HOME: homeDir, USERPROFILE: homeDir, AIDER_VERSION: "0.47.2-dev" },
    homeDir,
    reportProgress() {},
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };

  const detection = await adapter.detect(ctx);
  if (!detection.installed || detection.version !== "0.47.2-dev") throw new Error(`detect failed: ${JSON.stringify(detection)}`);
  if (detection.metadata?.readOnly !== false || detection.metadata?.nativeWrite !== true) throw new Error("detect must report native write support");

  const page = await adapter.listSessions(ctx, { filters: { root: projectDir }, limit: 100 });
  if (page.total !== 2 || page.sessions.length !== 2) throw new Error(`listSessions failed: ${JSON.stringify(page)}`);
  const first = page.sessions.find((item) => item.title.includes("hello aider"));
  if (!first || first.messageCount !== 4) throw new Error(`first session summary mismatch: ${JSON.stringify(first)}`);
  if ((await adapter.listSessions(ctx, { filters: { root: projectDir }, search: "another answer" })).total !== 1) throw new Error("Aider search failed");
  const firstPage = await adapter.listSessions(ctx, { filters: { root: projectDir }, limit: 1 });
  if (firstPage.sessions.length !== 1 || firstPage.nextCursor !== "offset:1") throw new Error("Aider pagination failed");

  const firstRef = { pluginId: manifest.id, nativeId: first.nativeId, path: first.path, metadata: first.metadata };
  const firstRead = await adapter.readSession(ctx, firstRef);
  if (firstRead.ir.entries.length !== 5) throw new Error(`Aider IR count mismatch: ${firstRead.ir.entries.length}`);
  if (firstRead.ir.entries.filter((entry) => entry.role === "user").length !== 2) throw new Error("Aider user role mismatch");
  if (firstRead.ir.entries.filter((entry) => entry.role === "assistant").length !== 2) throw new Error("Aider assistant role mismatch");
  if (!firstRead.ir.entries.some((entry) => entry.role === "system" && entry.blocks.some((block) => block.type === "text" && block.text.includes("tool output line 1")))) throw new Error("Aider tool output was not preserved");
  if (!/^[a-f0-9]{64}$/.test(firstRead.ir.session.source.sourceRevision?.value ?? "")) throw new Error("Aider source fingerprint is missing");

  const sourceHash = await fileHash(sourcePath);
  const plan = await adapter.planWrite(ctx, {
    ir: firstRead.ir,
    target: { pluginId: manifest.id, nativeId: "imported-session", metadata: { root: aiderRoot } },
  });
  if (plan.mode !== "native" || plan.extensions?.nativeWrite !== true) throw new Error("Aider planWrite must produce a native write plan");
  if (plan.source.pluginId !== firstRead.ir.session.source.pluginId) throw new Error("Aider planWrite must preserve the real source pluginId");
  if (plan.source.path?.absolutePath !== sourcePath) throw new Error("Aider planWrite must preserve the real source file path");
  const operation = await adapter.beginWrite(ctx, plan, { operationId: "op-verify", idempotencyKey: "idem-verify", planHash: plan.extensions.planHash });
  if (operation.state !== "STAGED") throw new Error("Aider beginWrite must stage native artifacts");
  const stagedStatus = await adapter.operationStatus(ctx, operation.operationId);
  if (stagedStatus.state !== "STAGED") throw new Error(`Aider staged operationStatus failed: ${JSON.stringify(stagedStatus)}`);
  const repeated = await adapter.beginWrite(ctx, plan, { operationId: "op-verify", idempotencyKey: "idem-verify", planHash: plan.extensions.planHash });
  if (repeated.journalToken !== operation.journalToken) throw new Error("Aider beginWrite idempotency failed");
  let idempotencyError;
  try {
    await adapter.beginWrite(ctx, plan, { operationId: "op-verify", idempotencyKey: "different-key", planHash: plan.extensions.planHash });
  } catch (error) {
    idempotencyError = error;
  }
  if (idempotencyError?.domainCode !== "TARGET_WRITE_CONFLICT") throw new Error(`Aider idempotency key conflict guard failed: ${idempotencyError}`);

  const committed = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  if (committed.state !== "COMMITTED" || committed.verification?.ok !== true) throw new Error(`Aider native commit failed: ${JSON.stringify(committed)}`);
  const committedAgain = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  if (committedAgain.operationId !== committed.operationId || committedAgain.state !== "COMMITTED") throw new Error("Aider commitWrite idempotency failed");
  const committedStatus = await adapter.operationStatus(ctx, operation.operationId);
  if (committedStatus.state !== "COMMITTED") throw new Error(`Aider committed operationStatus failed: ${JSON.stringify(committedStatus)}`);
  const writeVerify = await adapter.verifySession(ctx, committed.target, { planHash: plan.extensions.planHash });
  if (!writeVerify.ok || !writeVerify.checks.some((check) => check.name === "native-write-committed" && check.ok)) throw new Error(`Aider native write verify failed: ${JSON.stringify(writeVerify)}`);
  const writtenRead = await adapter.readSession(ctx, committed.target);
  if (writtenRead.ir.entries.filter((entry) => entry.role === "user").length !== 2) throw new Error("Aider native write user role mismatch");
  if (writtenRead.ir.entries.filter((entry) => entry.role === "assistant").length !== 2) throw new Error("Aider native write assistant role mismatch");
  if (!writtenRead.ir.entries.some((entry) => entry.role === "system" && entry.blocks.some((block) => block.type === "text" && block.text.includes("tool output line 1")))) throw new Error("Aider native write lost tool output");

  const nativeResume = await adapter.resumePlan(ctx, committed.target);
  if (nativeResume.mode !== "native" || nativeResume.command?.executableId !== "aider") throw new Error("Aider native resume plan failed");
  if (!isDeepStrictEqual(nativeResume.command?.argv, ["--chat-history-file", plan.extensions.targetPath, "--restore-chat-history"])) throw new Error(`Aider native resume argv mismatch: ${JSON.stringify(nativeResume.command)}`);
  const handoffResume = await adapter.resumePlan(ctx, committed.target, { mode: "handoff" });
  if (handoffResume.mode !== "handoff" || !handoffResume.handoff?.content.includes("Hello from Aider")) throw new Error("Aider handoff resume failed");

  let escapeError;
  try {
    await adapter.readSession(ctx, { pluginId: manifest.id, nativeId: "escape", path: { namespace: "windows", absolutePath: path.join(fixtureRoot, "outside.md"), original: "outside.md" } });
  } catch (error) {
    escapeError = error;
  }
  if (escapeError?.domainCode !== "PERMISSION_DENIED") throw new Error(`Aider path escape guard failed: ${escapeError}`);

  let corruptError;
  try {
    await adapter.readSession(ctx, { pluginId: manifest.id, nativeId: "corrupt", path: { namespace: "windows", absolutePath: corruptPath, original: "empty.md" }, metadata: { root: projectDir } });
  } catch (error) {
    corruptError = error;
  }
  if (corruptError?.domainCode !== "INVALID_NATIVE_FORMAT") throw new Error(`Aider corrupt-file guard failed: ${corruptError}`);

  const cancelPlan = await adapter.planWrite(ctx, {
    ir: firstRead.ir,
    target: { pluginId: manifest.id, nativeId: "cancelled-session", metadata: { root: aiderRoot } },
  });
  const cancelOperation = await adapter.beginWrite(ctx, cancelPlan, { operationId: "op-cancel", idempotencyKey: "idem-cancel", planHash: cancelPlan.extensions.planHash });
  const cancelled = await adapter.cancelOperation(ctx, cancelOperation.operationId);
  if (!cancelled.ok) throw new Error("Aider cancelOperation failed");
  for (const artifact of [cancelPlan.extensions.targetPath, cancelPlan.extensions.manifestPath]) {
    try {
      await fs.access(artifact);
      throw new Error(`Aider cancel left artifact behind: ${artifact}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const rollback = await adapter.rollbackWrite(ctx, operation);
  if (!rollback.ok) throw new Error("Aider rollbackWrite failed");
  for (const artifact of [plan.extensions.targetPath, plan.extensions.manifestPath]) {
    try {
      await fs.access(artifact);
      throw new Error(`Aider rollback left artifact behind: ${artifact}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  if (await fileHash(sourcePath) !== sourceHash) throw new Error("Aider source session changed during read/plan/begin/commit/verify/resume/rollback");

  console.log(JSON.stringify({
    ok: true,
    pluginId: manifest.id,
    version: manifest.version,
    selfContained: true,
    manifestMatchesPluginJson: true,
    runtimeRoots: runtimeFs,
    methods: requiredMethods,
    detection: { installed: detection.installed, healthy: detection.healthy, version: detection.version, readOnly: false, nativeWrite: true },
    sessions: page.total,
    firstSession: { nativeId: first.nativeId, title: first.title, irEntries: firstRead.ir.entries.length, rawMessages: firstRead.ir.extensions?.rawMessageCount },
    writeMode: plan.mode,
    commitState: committed.state,
    targetPath: plan.extensions.targetPath,
    manifestPath: plan.extensions.manifestPath,
    nativeWriteVerifyOk: writeVerify.ok,
    nativeResumeArgv: nativeResume.command?.argv,
    worker: {
      ok: true,
      exitCode: workerExitCode,
      version: workerDetect.result?.version,
      sessions: workerList.result?.total,
      readEntries: workerRead.result?.ir?.entries?.length,
      writeState: workerCommit.result?.state,
      writeVerifyOk: workerVerify.result?.ok,
      rollbackOk: workerRollback.result?.ok,
      readRoot: runtimeHome,
      writeRoot: runtimeAiderRoot,
      stderrTail: workerStderr.slice(-500),
    },
    rollbackOk: rollback.ok,
    sourceUnchanged: true,
  }, null, 2));
} finally {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}