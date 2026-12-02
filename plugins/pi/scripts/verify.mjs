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
if (!isDeepStrictEqual(runtimeFs, { read: ["~/.pi/agent"], write: ["~/.pi/agent"] })) throw new Error(`Pi runtime fs roots are incorrect: ${JSON.stringify(runtimeFs)}`);
if (!manifest.capabilities.includes("write") || !manifest.capabilities.includes("atomic_write")) throw new Error("Pi manifest must declare write and atomic_write capabilities");
if (!manifest.permissions.includes("fs.write") || !manifest.permissions.includes("session.write")) throw new Error("Pi manifest must declare fs.write and session.write permissions");
if (manifest.extensions?.nativeWrite !== "official-jsonl-v3-atomic" || manifest.extensions?.readOnly !== false) throw new Error("Pi manifest must declare native JSONL write support");

const scratchRoot = path.resolve(pluginRoot, "..", "..", "_scratch");
await fs.mkdir(scratchRoot, { recursive: true });
const fixtureRoot = await fs.mkdtemp(path.join(scratchRoot, `pi-plugin-verify-${randomUUID()}-`));
const sessionRoot = path.join(fixtureRoot, "sessions");
const agentDir = path.join(fixtureRoot, "agent");
const homeDir = path.join(fixtureRoot, "home");
const alphaPath = path.join(sessionRoot, "project-alpha", "alpha.jsonl");
const legacyPath = path.join(sessionRoot, "project-legacy", "legacy.jsonl");
const imagePath = path.join(sessionRoot, "project-image", "image.jsonl");
const corruptPath = path.join(sessionRoot, "project-corrupt", "corrupt.jsonl");
const packagePath = path.join(agentDir, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "package.json");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function fileHash(filePath) {
  return sha256(await fs.readFile(filePath));
}

async function writeJsonLines(filePath, records) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
}

const ts = (ms) => new Date(ms).toISOString();
const messageTs = (ms) => ms;

function alphaFixture() {
  return [
    { type: "session", version: 3, id: "alpha-session", timestamp: ts(1767225600000), cwd: "E:\\fixture\\pi-project" },
    { type: "model_change", id: "m0", parentId: null, timestamp: ts(1767225600100), provider: "fixture", modelId: "fixture-model" },
    { type: "message", id: "s1", parentId: "m0", timestamp: ts(1767225600200), message: { role: "system", content: "You are Pi.", timestamp: messageTs(1767225600200) } },
    { type: "message", id: "u1", parentId: "s1", timestamp: ts(1767225600300), message: { role: "user", content: "hello pi", timestamp: messageTs(1767225600300) } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: ts(1767225600400),
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan the read", thinkingSignature: "thinking-signature" },
          { type: "text", text: "working" },
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
        ],
        api: "fixture-api",
        provider: "fixture",
        model: "fixture-model",
        usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0001, total: 0.0032 } },
        stopReason: "toolUse",
        timestamp: messageTs(1767225600400),
      },
    },
    {
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: ts(1767225600500),
      message: { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "file body" }], isError: false, timestamp: messageTs(1767225600500) },
    },
    {
      type: "message",
      id: "a2",
      parentId: "tr1",
      timestamp: ts(1767225600600),
      message: { role: "assistant", content: [{ type: "text", text: "main answer" }], api: "fixture-api", provider: "fixture", model: "fixture-model", usage: { input: 12, output: 6, cacheRead: 3, cacheWrite: 0, totalTokens: 21 }, stopReason: "stop", timestamp: messageTs(1767225600600) },
    },
    { type: "message", id: "oldU", parentId: "u1", timestamp: ts(1767225600700), message: { role: "user", content: "abandoned branch", timestamp: messageTs(1767225600700) } },
    { type: "message", id: "oldA", parentId: "oldU", timestamp: ts(1767225600800), message: { role: "assistant", content: [{ type: "text", text: "old answer" }], model: "fixture-model", timestamp: messageTs(1767225600800) } },
    { type: "compaction", id: "c1", parentId: "a2", timestamp: ts(1767225600900), summary: "compacted context", firstKeptEntryId: "a2", tokensBefore: 100 },
    { type: "message", id: "altU", parentId: "c1", timestamp: ts(1767225601000), message: { role: "user", content: "alternate latest", timestamp: messageTs(1767225601000) } },
    {
      type: "message",
      id: "altA",
      parentId: "altU",
      timestamp: ts(1767225601100),
      message: { role: "assistant", content: [{ type: "text", text: "latest answer" }], api: "fixture-api", provider: "fixture", model: "fixture-model", usage: { input: 14, output: 7, cacheRead: 4, cacheWrite: 0, totalTokens: 25 }, stopReason: "stop", timestamp: messageTs(1767225601100) },
    },
    { type: "session_info", id: "name1", parentId: "altA", timestamp: ts(1767225601200), name: "Pi fixture branch" },
  ];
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
  await fs.mkdir(path.dirname(packagePath), { recursive: true });
  await fs.writeFile(packagePath, JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.7.0" }), "utf8");
  await writeJsonLines(alphaPath, alphaFixture());
  await writeJsonLines(legacyPath, [
    { type: "session", id: "legacy-session", timestamp: ts(1767225500000), cwd: "E:\\fixture\\legacy" },
    { type: "message", message: { role: "user", content: "legacy user", timestamp: messageTs(1767225500100) } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "legacy answer" }], model: "legacy-model", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 }, stopReason: "stop", timestamp: messageTs(1767225500200) } },
  ]);
  const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";
  await writeJsonLines(imagePath, [
    { type: "session", version: 3, id: "image-session", timestamp: ts(1767225400000), cwd: "E:\\fixture\\image" },
    { type: "message", id: "iu", parentId: null, timestamp: ts(1767225400100), message: { role: "user", content: [{ type: "text", text: "image" }, { type: "image", data: pngBase64, mimeType: "image/png" }], timestamp: messageTs(1767225400100) } },
    { type: "message", id: "ia", parentId: "iu", timestamp: ts(1767225400200), message: { role: "assistant", content: [{ type: "text", text: "seen" }], model: "fixture-model", timestamp: messageTs(1767225400200) } },
  ]);
  await fs.mkdir(path.dirname(corruptPath), { recursive: true });
  await fs.writeFile(corruptPath, "not-json\n", "utf8");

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
  const runtimeRoot = path.join(runtimeHome, ".pi", "agent");
  const runtimeSessionPath = path.join(runtimeRoot, "sessions", "runtime-alpha.jsonl");
  const runtimePackagePath = path.join(runtimeRoot, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
  await fs.mkdir(path.dirname(runtimeSessionPath), { recursive: true });
  await fs.mkdir(path.dirname(runtimePackagePath), { recursive: true });
  await fs.writeFile(runtimeSessionPath, (await fs.readFile(alphaPath, "utf8")), "utf8");
  await fs.writeFile(runtimePackagePath, JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.7.0" }), "utf8");
  const workerDataRoot = path.join(fixtureRoot, "worker-data");
  const workerSessionRoot = path.join(runtimeRoot, "sessions");
  const workerConfig = {
    pluginId: manifest.id,
    entryPath,
    manifest,
    requestTimeoutMs: 15000,
    policy: {
      permissions: manifest.permissions,
      pluginRoot,
      dataRoot: workerDataRoot,
      fs: { readRoots: [runtimeRoot], writeRoots: [runtimeRoot, workerDataRoot] },
      env: { inherit: false, allowedKeys: ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"] },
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
    `--allow-fs-read=${runtimeRoot}`,
    `--allow-fs-write=${runtimeRoot}`,
    `--allow-fs-write=${workerDataRoot}`,
    workerPath,
  ], {
    cwd: pluginRoot,
    env: {
      ...process.env,
      HOME: runtimeHome,
      USERPROFILE: runtimeHome,
      PI_CODING_AGENT_DIR: runtimeRoot,
      PI_CODING_AGENT_SESSION_DIR: workerSessionRoot,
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
  if (workerDetect.error || workerDetect.result?.version !== "1.7.0") throw new Error(`worker detect failed: ${JSON.stringify(workerDetect)}\n${workerStderr}`);
  const workerList = await workerRpc("list", "listSessions", { query: { limit: 10 } });
  if (workerList.error || workerList.result?.total !== 1) throw new Error(`worker listSessions failed: ${JSON.stringify(workerList)}\n${workerStderr}`);
  const workerRead = await workerRpc("read", "readSession", {
    ref: {
      pluginId: manifest.id,
      nativeId: "alpha-session",
      path: { namespace: "windows", absolutePath: runtimeSessionPath, original: runtimeSessionPath },
      metadata: { root: runtimeRoot },
    },
  });
  if (workerRead.error || workerRead.result?.ir?.entries?.length !== 8) throw new Error(`worker readSession failed: ${JSON.stringify(workerRead)}\n${workerStderr}`);
  const runtimeSourceHash = await fileHash(runtimeSessionPath);
  const workerPlan = await workerRpc("plan", "planWrite", {
    input: {
      ir: workerRead.result.ir,
      target: { pluginId: manifest.id, nativeId: "worker-imported", metadata: { root: workerSessionRoot, cwd: workerRead.result.ir.session.cwd } },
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
  if (await fileHash(runtimeSessionPath) !== runtimeSourceHash) throw new Error("worker smoke mutated the source session");
  for (const artifact of [workerPlan.result.extensions.targetPath, workerPlan.result.extensions.manifestPath]) {
    try {
      await fs.access(artifact);
      throw new Error(`worker rollback left artifact behind: ${artifact}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  worker.stdin.end();
  const workerExitCode = await workerExit;
  if (workerExitCode !== 0) throw new Error(`worker exited with ${workerExitCode}\n${workerStderr}`);

  const trackedPaths = [packagePath, alphaPath, legacyPath, imagePath, corruptPath];
  const before = Object.fromEntries(await Promise.all(trackedPaths.map(async (filePath) => [filePath, await fileHash(filePath)])));
  const ctx = {
    manifest,
    assetClient: noopAssetClient,
    signal: new AbortController().signal,
    permissions: manifest.permissions,
    effectiveCapabilities: manifest.capabilities,
    env: { PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionRoot, HOME: homeDir, USERPROFILE: homeDir },
    homeDir,
    reportProgress() {},
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };

  const detection = await adapter.detect(ctx);
  if (!detection.installed || detection.version !== "1.7.0") throw new Error(`detect failed: ${JSON.stringify(detection)}`);
  if (detection.metadata?.readOnly !== false || detection.metadata?.nativeWrite !== true) throw new Error("detect must report native write support");
  const installedWithoutSessions = await adapter.detect({
    ...ctx,
    env: { ...ctx.env, PI_CODING_AGENT_SESSION_DIR: path.join(fixtureRoot, "missing-sessions") },
  });
  if (!installedWithoutSessions.installed || installedWithoutSessions.healthy) throw new Error(`detect must distinguish installed Pi from present session storage: ${JSON.stringify(installedWithoutSessions)}`);

  const page = await adapter.listSessions(ctx, { limit: 100 });
  if (page.total !== 3 || page.sessions.length !== 3) throw new Error(`listSessions failed: ${JSON.stringify(page)}`);
  const alphaSummary = page.sessions.find((item) => item.nativeId === "alpha-session");
  if (!alphaSummary || alphaSummary.title !== "Pi fixture branch" || alphaSummary.messageCount !== 9) throw new Error(`alpha summary mismatch: ${JSON.stringify(alphaSummary)}`);
  if ((await adapter.listSessions(ctx, { search: "latest answer" })).total !== 1) throw new Error("Pi search did not use official all-message text semantics");
  if ((await adapter.listSessions(ctx, { projectId: alphaSummary.projectRef.stableProjectKey })).total !== 1) throw new Error("Pi project filter failed");
  const firstPage = await adapter.listSessions(ctx, { limit: 1 });
  if (firstPage.sessions.length !== 1 || firstPage.nextCursor !== "offset:1") throw new Error("Pi pagination failed");

  const alphaRef = { pluginId: manifest.id, nativeId: alphaSummary.nativeId, path: alphaSummary.path, metadata: alphaSummary.metadata };
  const alphaRead = await adapter.readSession(ctx, alphaRef);
  if (alphaRead.ir.entries.length !== 8) throw new Error(`active branch IR count mismatch: ${alphaRead.ir.entries.length}`);
  if (!alphaRead.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_call" && block.name === "read"))) throw new Error("Pi tool call was not preserved");
  if (!alphaRead.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_result" && block.toolCallId === "call-1"))) throw new Error("Pi tool result was not preserved");
  if (!alphaRead.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "reasoning" && block.text === "plan the read"))) throw new Error("Pi thinking block was not preserved");
  if ((alphaRead.ir.checkpoints ?? []).length !== 1) throw new Error("Pi compaction checkpoint was not preserved");
  if (JSON.stringify(alphaRead.ir).includes("abandoned branch")) throw new Error("Pi read included an abandoned branch");
  if (alphaRead.ir.session.title !== "Pi fixture branch") throw new Error("Pi session_info title was not applied");
  if (!/^[a-f0-9]{64}$/.test(alphaRead.ir.session.source.sourceRevision?.value ?? "")) throw new Error("Pi source fingerprint is missing");
  if (alphaRead.ir.entries.find((entry) => entry.source?.eventId === "a1")?.usage?.totalTokens !== 18) throw new Error("Pi usage mapping failed");

  const legacySummary = page.sessions.find((item) => item.nativeId === "legacy-session");
  const legacyRead = await adapter.readSession(ctx, { pluginId: manifest.id, nativeId: "legacy-session", path: legacySummary.path, metadata: legacySummary.metadata });
  if (legacyRead.ir.entries.length !== 2 || legacyRead.ir.extensions?.sourceSessionVersion !== 1 || legacyRead.ir.extensions?.sessionVersion !== 3) throw new Error("Pi v1 migration failed");
  if (!legacyRead.degradations?.some((item) => item.message.includes("normalized in memory"))) throw new Error("Pi v1 migration degradation is missing");

  const imageSummary = page.sessions.find((item) => item.nativeId === "image-session");
  const imageRead = await adapter.readSession(ctx, { pluginId: manifest.id, nativeId: "image-session", path: imageSummary.path, metadata: imageSummary.metadata });
  if (imageRead.ir.assets.length !== 1 || imageRead.ir.assets[0].storage.mode !== "inline") throw new Error("Pi inline image mapping failed");
  if (!imageRead.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "image" && block.assetId === imageRead.ir.assets[0].id))) throw new Error("Pi image block reference failed");

  const plan = await adapter.planWrite(ctx, { ir: alphaRead.ir, target: { pluginId: manifest.id, nativeId: "imported", metadata: { root: sessionRoot } } });
  if (plan.mode !== "native" || plan.extensions?.nativeWrite !== true) throw new Error("Pi planWrite must produce a native write plan");
  if (!plan.requiredCapabilities.includes("write") || !plan.requiredCapabilities.includes("atomic_write")) throw new Error("Pi planWrite missing write capabilities");
  if (plan.source.pluginId !== alphaRead.ir.session.source.pluginId) throw new Error("Pi planWrite must preserve the real source pluginId");
  if (plan.source.path?.absolutePath !== alphaRead.ir.session.source.locator.filePath) throw new Error("Pi planWrite must preserve the real source file path");
  const operation = await adapter.beginWrite(ctx, plan, { operationId: "op-verify", idempotencyKey: "idem-verify", planHash: plan.extensions.planHash });
  if (operation.state !== "STAGED") throw new Error("Pi beginWrite must stage native artifacts");
  const repeated = await adapter.beginWrite(ctx, plan, { operationId: "op-verify", idempotencyKey: "idem-verify", planHash: plan.extensions.planHash });
  if (repeated.journalToken !== operation.journalToken) throw new Error("Pi beginWrite idempotency failed");
  let idempotencyError;
  try {
    await adapter.beginWrite(ctx, plan, { operationId: "op-verify", idempotencyKey: "different-key", planHash: plan.extensions.planHash });
  } catch (error) {
    idempotencyError = error;
  }
  if (idempotencyError?.domainCode !== "TARGET_WRITE_CONFLICT") throw new Error(`Pi idempotency key conflict guard failed: ${idempotencyError}`);

  const committed = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  if (committed.state !== "COMMITTED" || committed.verification?.ok !== true) throw new Error(`Pi native commit failed: ${JSON.stringify(committed)}`);
  const committedAgain = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  if (committedAgain.operationId !== committed.operationId || committedAgain.state !== "COMMITTED") throw new Error("Pi commitWrite idempotency failed");

  const sourceVerify = await adapter.verifySession(ctx, alphaRef, { sourceRevisionHash: alphaRead.ir.session.source.sourceRevision?.value });
  if (!sourceVerify.ok) throw new Error(`Pi source verify failed: ${JSON.stringify(sourceVerify)}`);
  const writeVerify = await adapter.verifySession(ctx, committed.target, { planHash: plan.extensions.planHash });
  if (!writeVerify.ok || !writeVerify.checks.some((check) => check.name === "native-write-committed" && check.ok)) throw new Error(`Pi native write verify failed: ${JSON.stringify(writeVerify)}`);
  const writtenRead = await adapter.readSession(ctx, committed.target);
  if (writtenRead.ir.session.title !== alphaRead.ir.session.title) throw new Error("Pi native write title mismatch");
  if (writtenRead.ir.entries.filter((entry) => entry.role === "user").length !== alphaRead.ir.entries.filter((entry) => entry.role === "user").length) throw new Error("Pi native write user role mismatch");
  if (writtenRead.ir.entries.filter((entry) => entry.role === "assistant").length !== alphaRead.ir.entries.filter((entry) => entry.role === "assistant").length) throw new Error("Pi native write assistant role mismatch");

  const nativeResume = await adapter.resumePlan(ctx, alphaRef);
  if (nativeResume.mode !== "native" || nativeResume.command?.executableId !== "pi") throw new Error("Pi native resume plan failed");
  if (!isDeepStrictEqual(nativeResume.command?.argv, ["--session", alphaPath])) throw new Error(`Pi native resume argv mismatch: ${JSON.stringify(nativeResume.command)}`);
  const handoffResume = await adapter.resumePlan(ctx, alphaRef, { mode: "handoff" });
  if (handoffResume.mode !== "handoff" || !handoffResume.handoff?.content.includes("latest answer")) throw new Error("Pi handoff resume failed");

  let escapeError;
  try {
    await adapter.readSession(ctx, { pluginId: manifest.id, nativeId: "escape", path: { namespace: "windows", absolutePath: path.join(fixtureRoot, "outside.jsonl"), original: "outside.jsonl" } });
  } catch (error) {
    escapeError = error;
  }
  if (escapeError?.domainCode !== "PERMISSION_DENIED") throw new Error(`Pi path escape guard failed: ${escapeError}`);

  let corruptError;
  try {
    await adapter.readSession(ctx, { pluginId: manifest.id, nativeId: "corrupt", path: { namespace: "windows", absolutePath: corruptPath, original: corruptPath }, metadata: { root: sessionRoot } });
  } catch (error) {
    corruptError = error;
  }
  if (corruptError?.domainCode !== "INVALID_NATIVE_FORMAT") throw new Error(`Pi corrupt-file guard failed: ${corruptError}`);

  const rollback = await adapter.rollbackWrite(ctx, operation);
  if (!rollback.ok) throw new Error("Pi rollbackWrite failed");
  for (const artifact of [plan.extensions.targetPath, plan.extensions.manifestPath]) {
    try {
      await fs.access(artifact);
      throw new Error(`Pi rollback left artifact behind: ${artifact}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const after = Object.fromEntries(await Promise.all(trackedPaths.map(async (filePath) => [filePath, await fileHash(filePath)])));
  if (!isDeepStrictEqual(before, after)) throw new Error("Pi fixture files changed during read/plan/begin/commit/verify/resume/rollback");

  console.log(JSON.stringify({
    ok: true,
    pluginId: manifest.id,
    version: manifest.version,
    selfContained: true,
    manifestMatchesPluginJson: true,
    runtimeRoots: runtimeFs,
    methods: requiredMethods,
    detection: {
      installed: detection.installed,
      installedWithoutSessions: installedWithoutSessions.installed,
      healthyWithoutSessions: installedWithoutSessions.healthy,
      version: detection.version,
      readOnly: false,
      nativeWrite: true,
    },
    sessions: page.total,
    alpha: {
      title: alphaRead.ir.session.title,
      rawMessageCount: alphaRead.ir.extensions?.rawMessageCount,
      activeMessageCount: alphaRead.ir.extensions?.activeMessageCount,
      irEntries: alphaRead.ir.entries.length,
      checkpoints: alphaRead.ir.checkpoints?.length ?? 0,
      leafId: alphaRead.ir.extensions?.leafId,
    },
    legacy: { entries: legacyRead.ir.entries.length, sourceVersion: legacyRead.ir.extensions?.sourceSessionVersion, normalizedVersion: legacyRead.ir.extensions?.sessionVersion },
    images: { assets: imageRead.ir.assets.length, storage: imageRead.ir.assets[0]?.storage.mode },
    writeMode: plan.mode,
    commitState: committed.state,
    targetPath: plan.extensions.targetPath,
    manifestPath: plan.extensions.manifestPath,
    sourceVerifyOk: sourceVerify.ok,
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
      readRoot: runtimeRoot,
      writeRoot: workerSessionRoot,
      stderrTail: workerStderr.slice(-500),
    },
    rollbackOk: rollback.ok,
    fixturesUnchanged: true,
  }, null, 2));
} finally {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}
