import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { build } from "esbuild";

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifestPath = path.join(pluginRoot, "plugin.json");
const entryPath = path.join(pluginRoot, "dist", "index.js");
const fixturesRoot = path.join(pluginRoot, "fixtures", "continue");
const pluginFile = JSON.parse(await fs.readFile(manifestPath, "utf8"));
const { entrypoint, ...manifestFile } = pluginFile;
const loaded = await import(pathToFileURL(entryPath).href);
const { adapter, manifest, default: defaultExport } = loaded;

assert.ok(adapter && manifest, "dist/index.js must export adapter and manifest");
assert.equal(defaultExport, adapter, "dist/index.js default export must equal adapter");
assert.ok(isDeepStrictEqual(manifestFile, manifest), "plugin.json protocol fields and adapter.manifest must be deeply equal");
assert.equal(entrypoint, "./dist/index.js", "plugin.json.entrypoint must be ./dist/index.js");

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
for (const method of requiredMethods) assert.equal(typeof adapter[method], "function", `adapter is missing method ${method}`);

const bundleSource = await fs.readFile(entryPath, "utf8");
const importPattern = /\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g;
const nonBuiltinImports = [...bundleSource.matchAll(importPattern)]
  .map((match) => match[1])
  .filter((specifier) => !specifier.startsWith("node:"));
assert.deepEqual(nonBuiltinImports, [], "dist/index.js must contain only node: imports");

const runtimeFs = manifest.extensions?.runtime?.fs;
assert.ok(isDeepStrictEqual(runtimeFs, { read: ["~/.continue"], write: ["~/.continue"] }), "Continue runtime fs roots must declare ~/.continue read/write");
assert.ok(manifest.capabilities.includes("write") && manifest.capabilities.includes("atomic_write"), "manifest must declare write and atomic_write");
assert.ok(manifest.permissions.includes("fs.write") && manifest.permissions.includes("session.write"), "manifest must declare fs.write and session.write");
assert.equal(manifest.extensions?.nativeWrite, "official-session-json-atomic-index");
assert.equal(manifest.extensions?.readOnly, false);
assert.equal(manifest.extensions?.runtime?.env?.[0], "CONTINUE_GLOBAL_DIR");
assert.equal(manifest.extensions?.runtime?.dynamicFsRoots?.[0]?.env, "CONTINUE_GLOBAL_DIR");
assert.equal(manifest.extensions?.runtime?.dynamicFsRoots?.[0]?.fallback, "~/.continue");
assert.equal(manifest.extensions?.official?.commit, "5522c6f44ca0ac3528b37244818fbfa39b5af470");

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = async (filePath) => sha256(await fs.readFile(filePath));
const exists = async (filePath) => fs.access(filePath).then(() => true, () => false);
const readJson = async (filePath) => JSON.parse(await fs.readFile(filePath, "utf8"));
const writeJson = async (filePath, value) => {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};
const copyFixture = async (name, destination) => {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(path.join(fixturesRoot, name), destination);
};
const pathRef = (absolutePath) => ({ namespace: "windows", absolutePath, original: absolutePath, normalized: absolutePath, resolution: "native" });
const expectDomain = async (promise, domainCode) => {
  let error;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.domainCode, domainCode, `expected domain ${domainCode}, received ${JSON.stringify(error)}`);
};

const noopAssetClient = {
  baseUrl: "",
  async upload() { throw new Error("unused"); },
  async head() { throw new Error("unused"); },
  async get() { throw new Error("unused"); },
  async putChunk() { throw new Error("unused"); },
  async complete() { throw new Error("unused"); },
  async delete() { throw new Error("unused"); },
};

const sourceSessionId = "continue-fixture-source-001";
const fixtureSessionId = "continue-fixture-import-001";
const fixtureRoot = await fs.mkdtemp(path.join(pluginRoot, ".verify-tmp-"));
const globalDir = path.join(fixtureRoot, "global");
const sessionRoot = path.join(globalDir, "sessions");
const homeDir = path.join(fixtureRoot, "home");
const sourcePath = path.join(sessionRoot, `${sourceSessionId}.json`);
const indexPath = path.join(sessionRoot, "sessions.json");
const corruptPath = path.join(sessionRoot, "continue-fixture-corrupt-001.json");
const packagePath = path.join(globalDir, "npm", "node_modules", "@continuedev", "cli", "package.json");
const expectedSession = await readJson(path.join(fixturesRoot, "expected-session.json"));
const expectedSessionsFixture = await readJson(path.join(fixturesRoot, "expected-sessions.json"));
let worker;
let workerExitPromise;
let cleaned = false;
const checks = [];

try {
  await fs.mkdir(homeDir, { recursive: true });
  await copyFixture("source-session.json", sourcePath);
  await copyFixture("sessions.json", indexPath);
  await copyFixture("corrupt-session.json", corruptPath);
  await writeJson(packagePath, { name: "@continuedev/cli", version: "0.0.0-dev" });

  const originalSourceBytes = await fs.readFile(sourcePath);
  const originalIndexBytes = await fs.readFile(indexPath);
  const originalCorruptBytes = await fs.readFile(corruptPath);
  const originalPackageBytes = await fs.readFile(packagePath);
  const sourceHashBefore = sha256(originalSourceBytes);
  const indexHashBefore = sha256(originalIndexBytes);

  const ctx = {
    manifest,
    assetClient: noopAssetClient,
    signal: new AbortController().signal,
    permissions: manifest.permissions,
    effectiveCapabilities: manifest.capabilities,
    env: { CONTINUE_GLOBAL_DIR: globalDir, HOME: homeDir, USERPROFILE: homeDir },
    homeDir,
    reportProgress() {},
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };

  const detection = await adapter.detect(ctx);
  assert.equal(detection.installed, true);
  assert.equal(detection.healthy, true);
  assert.equal(detection.version, "0.0.0-dev");
  assert.equal(detection.metadata?.readOnly, false);
  assert.equal(detection.metadata?.nativeWrite, true);
  assert.equal(detection.metadata?.officialCommit, "5522c6f44ca0ac3528b37244818fbfa39b5af470");
  checks.push("detect");

  const page = await adapter.listSessions(ctx, { limit: 100 });
  assert.equal(page.total, 2, "old-format index entry must be filtered from the native list");
  assert.equal(page.sessions.length, 2);
  assert.equal(page.sessions[0].nativeId, sourceSessionId, "Continue list must reverse chronological index order");
  const sourceSummary = page.sessions.find((item) => item.nativeId === sourceSessionId);
  assert.equal(sourceSummary.title, "Continue fixture source");
  assert.equal(sourceSummary.messageCount, 2, "index messageCount must count assistant history items");
  assert.equal(sourceSummary.metadata?.historyItemCount, 5);
  assert.equal(sourceSummary.metadata?.assistantMessageCount, 2);
  assert.equal(page.sessions.find((item) => item.nativeId === "continue-fixture-existing-000")?.sourcePresence, "missing");
  assert.equal((await adapter.listSessions(ctx, { search: "Inspect the Continue" })).total, 1);
  assert.equal((await adapter.listSessions(ctx, { projectId: sourceSummary.projectRef.stableProjectKey })).total, 1);
  const firstPage = await adapter.listSessions(ctx, { limit: 1 });
  assert.equal(firstPage.sessions.length, 1);
  assert.equal(firstPage.nextCursor, "offset:1");
  checks.push("listSessions");

  const sourceRef = { pluginId: manifest.id, nativeId: sourceSessionId, path: pathRef(sourcePath), metadata: { root: globalDir } };
  const sourceRead = await adapter.readSession(ctx, sourceRef);
  assert.equal(sourceRead.ir.entries.length, 5);
  assert.deepEqual(sourceRead.ir.entries.map((entry) => entry.role), ["user", "assistant", "user", "user", "assistant"]);
  assert.ok(sourceRead.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_call" && block.id === "call-1")));
  assert.ok(sourceRead.ir.entries.some((entry) => entry.blocks.some((block) => block.type === "tool_result" && block.toolCallId === "call-1")));
  assert.equal(sourceRead.ir.entries[1].usage?.inputTokens, 12);
  assert.equal(sourceRead.ir.entries[1].usage?.outputTokens, 8);
  assert.equal(sourceRead.ir.entries[1].usage?.cachedInputTokens, 3);
  assert.equal(sourceRead.ir.extensions?.continueHistoryItems?.["continue:continue-fixture-source-001:0"]?.contextItems?.[0]?.name, "spec.md");
  assert.match(sourceRead.ir.session.source.sourceRevision?.value ?? "", /^[a-f0-9]{64}$/);
  checks.push("readSession");

  await expectDomain(adapter.readSession(ctx, {
    pluginId: manifest.id,
    nativeId: "continue-fixture-corrupt-001",
    path: pathRef(corruptPath),
    metadata: { root: globalDir },
  }), "INVALID_NATIVE_FORMAT");
  await expectDomain(adapter.readSession(ctx, {
    pluginId: manifest.id,
    nativeId: "escape",
    path: pathRef(path.join(fixtureRoot, "outside.json")),
    metadata: { root: globalDir },
  }), "PERMISSION_DENIED");
  await expectDomain(adapter.planWrite(ctx, {
    ir: sourceRead.ir,
    target: { pluginId: manifest.id, nativeId: "../escape", metadata: { root: globalDir } },
  }), "INVALID_NATIVE_FORMAT");
  checks.push("path-escape-and-corrupt-json");

  const badGlobalDir = path.join(fixtureRoot, "bad-global");
  await fs.mkdir(path.join(badGlobalDir, "sessions"), { recursive: true });
  await fs.writeFile(path.join(badGlobalDir, "sessions", "sessions.json"), "{", "utf8");
  await expectDomain(adapter.listSessions({
    ...ctx,
    env: { ...ctx.env, CONTINUE_GLOBAL_DIR: badGlobalDir },
  }), "INVALID_NATIVE_FORMAT");
  checks.push("corrupt-index");

  const irWithSystem = structuredClone(sourceRead.ir);
  irWithSystem.entries = [
    { id: "continue:system-filter-fixture", seq: 0, role: "system", blocks: [{ type: "text", text: "system text must be filtered" }], visibility: "internal" },
    ...irWithSystem.entries.map((entry, index) => ({ ...entry, seq: index + 1 })),
  ];
  const plan = await adapter.planWrite(ctx, {
    ir: irWithSystem,
    target: { pluginId: manifest.id, nativeId: fixtureSessionId, metadata: { root: globalDir } },
  });
  assert.equal(plan.mode, "native");
  assert.equal(plan.extensions?.nativeWrite, true);
  assert.equal(plan.source.pluginId, manifest.id);
  assert.equal(plan.source.path?.absolutePath, sourcePath);
  assert.ok(plan.requiredCapabilities.includes("write") && plan.requiredCapabilities.includes("atomic_write"));
  assert.deepEqual(plan.extensions?.counts, {
    sourceEntryCount: 6,
    targetRecordCount: 4,
    targetEntryCount: 5,
    parsedEntryCount: 4,
    assistantMessageCount: 2,
  });
  assert.deepEqual(plan.extensions?.serializedSession, expectedSession, "serializer output must match the independent expected-session.json fixture");
  assert.ok(plan.losses.some((loss) => loss.reason.includes("filters system messages")));
  const expectedSessions = structuredClone(expectedSessionsFixture);
  expectedSessions.at(-1).dateCreated = plan.extensions.dateCreated;
  assert.deepEqual(JSON.parse(plan.extensions.indexText), expectedSessions, "index append must preserve every existing entry and unknown field");
  checks.push("planWrite");

  const operation = await adapter.beginWrite(ctx, plan, {
    operationId: "op-continue-verify",
    idempotencyKey: "idem-continue-verify",
    planHash: plan.extensions.planHash,
  });
  assert.equal(operation.state, "STAGED");
  const journal = await readJson(operation.journalToken);
  assert.equal(journal.state, "STAGED");
  assert.deepEqual(Buffer.from(journal.backups.index.base64, "base64"), originalIndexBytes, "journal must contain an exact index backup");
  assert.equal(path.dirname(journal.stagedSessionPath), sessionRoot);
  assert.equal(path.dirname(journal.stagedIndexPath), sessionRoot);
  assert.equal(path.dirname(journal.stagedManifestPath), path.join(globalDir, ".harnessbridge", "manifests"));
  const repeatedBegin = await adapter.beginWrite(ctx, plan, {
    operationId: "op-continue-verify",
    idempotencyKey: "idem-continue-verify",
    planHash: plan.extensions.planHash,
  });
  assert.equal(repeatedBegin.journalToken, operation.journalToken);
  await expectDomain(adapter.beginWrite(ctx, plan, {
    operationId: "op-continue-verify",
    idempotencyKey: "different-idempotency-key",
    planHash: plan.extensions.planHash,
  }), "TARGET_WRITE_CONFLICT");
  assert.equal((await adapter.operationStatus(ctx, operation.operationId)).state, "STAGED");
  checks.push("beginWrite-and-idempotency");

  await fs.writeFile(sourcePath, Buffer.concat([originalSourceBytes, Buffer.from("\n")]));
  await expectDomain(adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash }), "SOURCE_CHANGED");
  await fs.writeFile(sourcePath, originalSourceBytes);
  assert.equal(await fileHash(sourcePath), sourceHashBefore);
  checks.push("source-fingerprint");

  const committed = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  assert.equal(committed.state, "COMMITTED");
  assert.equal(committed.verification?.ok, true);
  const committedAgain = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  assert.equal(committedAgain.operationId, committed.operationId);
  assert.equal(committedAgain.state, "COMMITTED");
  assert.equal((await adapter.operationStatus(ctx, operation.operationId)).state, "COMMITTED");
  checks.push("commitWrite-and-commit-idempotency");

  const targetPath = plan.extensions.targetPath;
  const manifestArtifactPath = plan.extensions.manifestPath;
  const writtenSession = await readJson(targetPath);
  assert.deepEqual(writtenSession, expectedSession);
  assert.deepEqual(Object.keys(writtenSession), ["sessionId", "title", "workspaceDirectory", "history", "mode", "chatModelTitle", "usage"]);
  assert.equal(writtenSession.history.filter((item) => item.message.role === "user").length, 2);
  assert.equal(writtenSession.history.filter((item) => item.message.role === "assistant").length, 2);
  assert.ok(writtenSession.history.every((item) => item.message.role === "user" ? isDeepStrictEqual(item.editorState, item.message.content) : true));
  assert.equal(writtenSession.history[1].toolCallStates[0].status, "done");
  assert.equal(writtenSession.history[1].toolCallStates[0].output[0].content, "official schema");
  const writtenIndex = await readJson(indexPath);
  assert.deepEqual(writtenIndex, expectedSessions);
  assert.deepEqual(writtenIndex[0], expectedSessionsFixture[0]);
  assert.deepEqual(writtenIndex[1], expectedSessionsFixture[1]);
  assert.equal(writtenIndex.at(-1).messageCount, 2);
  checks.push("native-json-and-index-synchronization");

  const writeVerify = await adapter.verifySession(ctx, committed.target, { planHash: plan.extensions.planHash });
  assert.equal(writeVerify.ok, true, JSON.stringify(writeVerify));
  assert.ok(writeVerify.checks.some((check) => check.name === "index-synchronized" && check.ok));
  assert.ok(writeVerify.checks.some((check) => check.name === "manifest-index-artifact" && check.ok));
  const sourceVerify = await adapter.verifySession(ctx, sourceRef, { sourceRevisionHash: sourceHashBefore });
  assert.equal(sourceVerify.ok, true, JSON.stringify(sourceVerify));
  const writtenRead = await adapter.readSession(ctx, committed.target);
  assert.equal(writtenRead.ir.entries.filter((entry) => entry.role === "user").length, 2);
  assert.equal(writtenRead.ir.entries.filter((entry) => entry.role === "assistant").length, 2);
  checks.push("verifySession-and-role-preservation");

  const resumeTime = new Date(Date.now() + 5000);
  await fs.utimes(targetPath, resumeTime, resumeTime);
  const nativeResume = await adapter.resumePlan(ctx, committed.target);
  assert.equal(nativeResume.mode, "native");
  assert.equal(nativeResume.command?.executableId, "cn");
  assert.deepEqual(nativeResume.command?.argv, ["--resume"]);
  assert.equal(nativeResume.command?.env?.CONTINUE_GLOBAL_DIR, globalDir);
  assert.equal(nativeResume.extensions?.exactNativeResume, true);
  const olderResume = await adapter.resumePlan(ctx, sourceRef);
  assert.deepEqual(olderResume.command?.argv, ["--fork", sourceSessionId]);
  assert.equal(olderResume.extensions?.exactNativeResume, false);
  assert.equal(olderResume.extensions?.createsNewSession, true);
  const handoffResume = await adapter.resumePlan(ctx, sourceRef, { mode: "handoff" });
  assert.equal(handoffResume.mode, "handoff");
  assert.match(handoffResume.handoff?.content ?? "", /Roles remain distinct/);
  checks.push("resumePlan");

  const rollback = await adapter.rollbackWrite(ctx, operation);
  assert.equal(rollback.ok, true);
  assert.equal(await exists(targetPath), false);
  assert.equal(await exists(manifestArtifactPath), false);
  assert.equal(await fileHash(indexPath), indexHashBefore, "rollback must restore sessions.json byte-for-byte");
  assert.equal(await fileHash(sourcePath), sourceHashBefore, "rollback must preserve the source session byte-for-byte");
  assert.equal((await adapter.rollbackWrite(ctx, operation)).ok, true);
  assert.equal((await adapter.operationStatus(ctx, operation.operationId)).state, "ROLLED_BACK");
  checks.push("rollbackWrite");

  const recoverPlan = await adapter.planWrite(ctx, {
    ir: sourceRead.ir,
    target: { pluginId: manifest.id, nativeId: "continue-fixture-recover-001", metadata: { root: globalDir } },
  });
  const recoverOperation = await adapter.beginWrite(ctx, recoverPlan, {
    operationId: "op-continue-recover",
    idempotencyKey: "idem-continue-recover",
    planHash: recoverPlan.extensions.planHash,
  });
  const recoverJournal = await readJson(recoverOperation.journalToken);
  recoverJournal.state = "COMMIT_UNKNOWN";
  await writeJson(recoverOperation.journalToken, recoverJournal);
  assert.equal((await adapter.operationStatus(ctx, recoverOperation.operationId)).state, "COMMIT_UNKNOWN");
  const recovered = await adapter.commitWrite(ctx, recoverOperation, { planHash: recoverPlan.extensions.planHash });
  assert.equal(recovered.state, "COMMITTED");
  assert.equal(recovered.verification?.ok, true);
  await adapter.rollbackWrite(ctx, recoverOperation);
  assert.equal(await fileHash(indexPath), indexHashBefore);
  checks.push("commit-unknown-reconciliation");

  const cancelPlan = await adapter.planWrite(ctx, {
    ir: sourceRead.ir,
    target: { pluginId: manifest.id, nativeId: "continue-fixture-cancel-001", metadata: { root: globalDir } },
  });
  const cancelOperation = await adapter.beginWrite(ctx, cancelPlan, {
    operationId: "op-continue-cancel",
    idempotencyKey: "idem-continue-cancel",
    planHash: cancelPlan.extensions.planHash,
  });
  assert.equal((await adapter.cancelOperation(ctx, cancelOperation.operationId)).ok, true);
  assert.equal(await exists(cancelPlan.extensions.targetPath), false);
  assert.equal(await fileHash(indexPath), indexHashBefore);
  assert.equal((await adapter.operationStatus(ctx, cancelOperation.operationId)).state, "ROLLED_BACK");
  checks.push("cancelOperation");

  const workerPath = path.join(fixtureRoot, "plugin-worker.bundle.cjs");
  await build({
    entryPoints: [path.resolve(pluginRoot, "..", "..", "packages", "plugin-sdk", "src", "worker.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: workerPath,
    logLevel: "silent",
  });
  const workerHome = path.join(fixtureRoot, "worker-home");
  const workerGlobal = path.join(workerHome, ".continue");
  const workerSessionRoot = path.join(workerGlobal, "sessions");
  const workerSourcePath = path.join(workerSessionRoot, `${sourceSessionId}.json`);
  const workerIndexPath = path.join(workerSessionRoot, "sessions.json");
  const workerPackagePath = path.join(workerGlobal, "npm", "node_modules", "@continuedev", "cli", "package.json");
  await fs.mkdir(path.dirname(workerSourcePath), { recursive: true });
  await fs.mkdir(path.dirname(workerPackagePath), { recursive: true });
  await fs.copyFile(sourcePath, workerSourcePath);
  await fs.copyFile(indexPath, workerIndexPath);
  await fs.writeFile(workerPackagePath, originalPackageBytes);
  const workerSourceHash = await fileHash(workerSourcePath);
  const workerIndexHash = await fileHash(workerIndexPath);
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
      fs: { readRoots: [workerGlobal], writeRoots: [workerGlobal, workerDataRoot] },
      env: { inherit: false, allowedKeys: ["HOME", "USERPROFILE", "CONTINUE_GLOBAL_DIR"] },
      network: { allowHosts: [] },
    },
  };
  worker = spawn(process.execPath, [
    "--no-addons",
    "--no-warnings",
    "--unhandled-rejections=strict",
    "--permission",
    `--allow-fs-read=${workerPath}`,
    `--allow-fs-read=${pluginRoot}`,
    `--allow-fs-read=${workerGlobal}`,
    `--allow-fs-write=${workerGlobal}`,
    `--allow-fs-write=${workerDataRoot}`,
    workerPath,
  ], {
    cwd: pluginRoot,
    env: {
      ...process.env,
      HOME: workerHome,
      USERPROFILE: workerHome,
      CONTINUE_GLOBAL_DIR: workerGlobal,
      HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG: JSON.stringify(workerConfig),
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let workerStderr = "";
  let workerBuffer = "";
  const workerPending = new Map();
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
          if (record.id && workerPending.has(record.id)) {
            const pending = workerPending.get(record.id);
            workerPending.delete(record.id);
            if (record.error) pending.reject(new Error(`${pending.method}: ${JSON.stringify(record.error)}`));
            else pending.resolve(record.result);
          }
        } catch {
          // stdout remains strict JSONL; diagnostics are carried on stderr.
        }
      }
      newline = workerBuffer.indexOf("\n");
    }
  });
  workerExitPromise = new Promise((resolve) => worker.once("exit", (code) => resolve(code)));
  const workerRpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      workerPending.delete(id);
      reject(new Error(`worker RPC timed out: ${method}\n${workerStderr}`));
    }, 15000);
    workerPending.set(id, {
      method,
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    worker.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await workerRpc("init", "initialize", {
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
  const workerDetect = await workerRpc("detect", "detect", {});
  assert.equal(workerDetect.version, "0.0.0-dev");
  const workerList = await workerRpc("list", "listSessions", { query: { limit: 10 } });
  assert.equal(workerList.total, 2);
  const workerRead = await workerRpc("read", "readSession", {
    ref: { pluginId: manifest.id, nativeId: sourceSessionId, path: pathRef(workerSourcePath), metadata: { root: workerGlobal } },
  });
  assert.equal(workerRead.ir.entries.length, 5);
  const workerPlan = await workerRpc("plan", "planWrite", {
    input: {
      ir: workerRead.ir,
      target: { pluginId: manifest.id, nativeId: "continue-fixture-worker-001", metadata: { root: workerGlobal } },
    },
  });
  assert.equal(workerPlan.mode, "native");
  const workerOperation = await workerRpc("begin", "beginWrite", {
    plan: workerPlan,
    operationId: "worker-write-op",
    idempotencyKey: "worker-write-idem",
    planHash: workerPlan.extensions.planHash,
  });
  assert.equal(workerOperation.state, "STAGED");
  assert.equal((await workerRpc("status-staged", "operation.status", { operationId: workerOperation.operationId })).state, "STAGED");
  const workerCommit = await workerRpc("commit", "commitWrite", { journalToken: workerOperation.journalToken, planHash: workerPlan.extensions.planHash });
  assert.equal(workerCommit.state, "COMMITTED");
  assert.equal(workerCommit.verification?.ok, true);
  assert.equal((await workerRpc("status-committed", "operation.status", { operationId: workerOperation.operationId })).state, "COMMITTED");
  const workerVerify = await workerRpc("verify", "verifySession", { ref: workerCommit.target, expected: { planHash: workerPlan.extensions.planHash } });
  assert.equal(workerVerify.ok, true);
  const workerResume = await workerRpc("resume", "resumePlan", { ref: workerCommit.target, mode: "native", dryRun: true });
  assert.deepEqual(workerResume.command.argv, ["--resume"]);
  const workerRollback = await workerRpc("rollback", "rollbackWrite", { operationId: workerOperation.operationId, journalToken: workerOperation.journalToken });
  assert.equal(workerRollback.ok, true);
  assert.equal(await fileHash(workerSourcePath), workerSourceHash);
  assert.equal(await fileHash(workerIndexPath), workerIndexHash);
  assert.equal(await exists(workerPlan.extensions.targetPath), false);
  assert.equal(await exists(workerPlan.extensions.manifestPath), false);
  worker.stdin.end();
  const workerExitCode = await workerExitPromise;
  assert.equal(workerExitCode, 0, workerStderr);
  checks.push("packaged-worker-smoke");

  assert.equal(await fileHash(sourcePath), sourceHashBefore);
  assert.equal(await fileHash(indexPath), indexHashBefore);
  assert.deepEqual(await fs.readFile(corruptPath), originalCorruptBytes);
  assert.deepEqual(await fs.readFile(packagePath), originalPackageBytes);
  checks.push("source-and-fixtures-unchanged");

  console.log(JSON.stringify({
    ok: true,
    pluginId: manifest.id,
    version: manifest.version,
    selfContained: true,
    manifestMatchesPluginJson: true,
    runtimeRoots: runtimeFs,
    dynamicRoots: manifest.extensions.runtime.dynamicFsRoots,
    methods: requiredMethods,
    checks,
    fixtureSessionId,
    sourceSessionId,
    officialCommit: manifest.extensions.official.commit,
    detection: {
      installed: detection.installed,
      healthy: detection.healthy,
      version: detection.version,
      nativeCliAvailable: detection.metadata?.nativeCliAvailable === true,
      readOnly: false,
      nativeWrite: true,
    },
    counts: plan.extensions.counts,
    nativeResume: {
      latestArgv: nativeResume.command?.argv,
      specificArgv: olderResume.command?.argv,
      specificSemantics: olderResume.extensions?.resumeStrategy,
      exactNativeResume: olderResume.extensions?.exactNativeResume,
      createsNewSession: olderResume.extensions?.createsNewSession,
    },
    write: {
      state: committed.state,
      verifyOk: writeVerify.ok,
      indexSynchronized: true,
      roles: { user: 2, assistant: 2 },
      rollbackOk: rollback.ok,
      indexRestoredByteForByte: true,
      commitUnknownReconciled: true,
      cancelOk: true,
    },
    worker: {
      ok: true,
      exitCode: workerExitCode,
      sessions: workerList.total,
      readEntries: workerRead.ir.entries.length,
      writeState: workerCommit.state,
      writeVerifyOk: workerVerify.ok,
      rollbackOk: workerRollback.ok,
      stderrTail: workerStderr.slice(-500),
    },
    nativeOracle: {
      executed: false,
      status: "not-executed",
      reason: "verify.mjs validates the official resume plan and packaged worker; real cn CLI/UI list-open-role-resume-restart acceptance remains a separate native oracle.",
    },
    fixturesUnchanged: true,
  }, null, 2));
} finally {
  if (worker && worker.exitCode === null) {
    worker.kill();
    await Promise.race([workerExitPromise, new Promise((resolve) => setTimeout(resolve, 3000))]);
  }
  const resolvedFixtureRoot = path.resolve(fixtureRoot);
  const relative = path.relative(path.resolve(pluginRoot), resolvedFixtureRoot);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "refusing to clean a fixture directory outside the plugin root");
  await fs.rm(resolvedFixtureRoot, { recursive: true, force: true });
  cleaned = !(await exists(resolvedFixtureRoot));
  assert.equal(cleaned, true, "verify fixture temp directory must be removed");
}
