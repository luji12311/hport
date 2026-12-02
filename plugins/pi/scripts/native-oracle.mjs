import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultPi = "E:\\专业软件\\Pi\\1.7.0\\pi.exe";
const defaultScratch = "E:\\杂\\杂\\_scratch\\pi-native-write";

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const piExe = path.resolve(argValue("--pi", defaultPi));
const scratchRoot = path.resolve(argValue("--scratch", defaultScratch));
const runRoot = path.join(scratchRoot, `oracle-${Date.now()}`);
const agentDir = path.join(runRoot, "agent");
const sessionRoot = path.join(runRoot, "sessions");
const homeDir = path.join(runRoot, "home");
const workspaceDir = path.join(runRoot, "workspace");
const evidenceDir = path.join(runRoot, "evidence");
const sourcePath = path.join(sessionRoot, "source.jsonl");
const sourceId = "pi-native-source";
const targetId = `pi-native-target-${Date.now()}`;
const title = "Pi 原生写 Oracle 标题";
const userText = "原生写 oracle 用户消息";
const assistantText = "原生写 oracle 助手消息";
const createdAt = new Date().toISOString();
const messageTimestamp = Date.parse(createdAt);

await fs.mkdir(agentDir, { recursive: true });
await fs.mkdir(sessionRoot, { recursive: true });
await fs.mkdir(homeDir, { recursive: true });
await fs.mkdir(workspaceDir, { recursive: true });
await fs.mkdir(evidenceDir, { recursive: true });

const sourceRecords = [
  { type: "session", version: 3, id: sourceId, timestamp: createdAt, cwd: workspaceDir },
  { type: "message", id: "s1", parentId: null, timestamp: createdAt, message: { role: "system", content: "You are Pi.", timestamp: messageTimestamp } },
  { type: "message", id: "u1", parentId: "s1", timestamp: createdAt, message: { role: "user", content: userText, timestamp: messageTimestamp + 1 } },
  {
    type: "message",
    id: "a1",
    parentId: "u1",
    timestamp: createdAt,
    message: {
      role: "assistant",
      content: [{ type: "text", text: assistantText }],
      api: "openai-completions",
      provider: "oracle",
      model: "oracle-model",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: messageTimestamp + 2,
    },
  },
  { type: "session_info", id: "n1", parentId: "a1", timestamp: createdAt, name: title },
];
await fs.writeFile(sourcePath, `${sourceRecords.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fileHash(filePath) {
  return sha256(await fs.readFile(filePath));
}

const sourceHashBefore = await fileHash(sourcePath);
const env = {
  ...process.env,
  HOME: homeDir,
  USERPROFILE: homeDir,
  PI_CODING_AGENT_DIR: agentDir,
  PI_CODING_AGENT_SESSION_DIR: sessionRoot,
  PI_OFFLINE: "1",
};

const loaded = await import(pathToFileURL(path.join(pluginRoot, "dist", "index.js")).href);
const adapter = loaded.adapter;
const manifest = loaded.manifest;
const ctx = {
  manifest,
  assetClient: {
    baseUrl: "",
    async upload() { throw new Error("unused"); },
    async head() { throw new Error("unused"); },
    async get() { throw new Error("unused"); },
    async putChunk() { throw new Error("unused"); },
    async complete() { throw new Error("unused"); },
    async delete() { throw new Error("unused"); },
  },
  signal: new AbortController().signal,
  permissions: manifest.permissions,
  effectiveCapabilities: manifest.capabilities,
  env: {
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: sessionRoot,
    HOME: homeDir,
    USERPROFILE: homeDir,
  },
  homeDir,
  reportProgress() {},
  log: { debug() {}, info() {}, warn() {}, error() {} },
};

function flattenTree(nodes, output = []) {
  for (const node of nodes ?? []) {
    output.push(node.entry);
    flattenTree(node.children, output);
  }
  return output;
}

function messageText(message) {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

async function runPiRpc(label, extraArgs, commands) {
  const args = [
    "--mode", "rpc",
    "--agent-dir", agentDir,
    "--session-dir", sessionRoot,
    "--offline",
    "--no-extensions",
    "--no-mcp",
    "--no-tools",
    "--no-context-files",
    ...extraArgs,
  ];
  const child = spawn(piExe, args, { cwd: workspaceDir, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const responses = new Map();
  const events = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    let newline;
    while ((newline = stdout.indexOf("\n")) >= 0) {
      const line = stdout.slice(0, newline).replace(/\r$/, "");
      stdout = stdout.slice(newline + 1);
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (record.type === "response" && record.id !== undefined) responses.set(record.id, record);
      else events.push(record);
    }
  });
  const exit = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  function rpc(id, type, extra = {}) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const response = responses.get(id);
        if (response) {
          clearInterval(timer);
          resolve(response);
        } else if (Date.now() - started > 20_000) {
          clearInterval(timer);
          reject(new Error(`Pi RPC timeout: ${label}/${type}\n${stderr}`));
        }
      }, 10);
      child.stdin.write(`${JSON.stringify({ id, type, ...extra })}\n`);
    });
  }
  try {
    for (const command of commands) {
      const response = await rpc(command.id, command.type, command.extra ?? {});
      if (command.expectFailure) {
        assert.equal(response.success, false, `${label}/${command.type} should fail after rollback`);
      } else {
        assert.equal(response.success, true, `${label}/${command.type} failed: ${JSON.stringify(response)}\n${stderr}`);
      }
      responses.set(command.id, response);
    }
  } finally {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill(), 10_000);
    const exitResult = await exit;
    clearTimeout(timeout);
    assert.equal(exitResult.code, 0, `${label} Pi exited with ${JSON.stringify(exitResult)}\n${stderr}`);
  }
  return { responses, events, stderr, args };
}

function verifyNativeState(label, rpcResult) {
  const state = rpcResult.responses.get("state")?.data;
  const messages = rpcResult.responses.get("messages")?.data?.messages ?? [];
  const tree = rpcResult.responses.get("tree")?.data;
  const entries = rpcResult.responses.get("entries")?.data;
  assert.equal(state?.sessionId, targetId, `${label} official session id mismatch`);
  assert.equal(state?.sessionName, title, `${label} official session title mismatch`);
  assert.equal(path.resolve(state?.sessionFile ?? ""), path.resolve(targetPath), `${label} official session file mismatch`);
  const roles = messages.map((message) => message.role);
  assert.ok(roles.includes("user"), `${label} official user role missing`);
  assert.ok(roles.includes("assistant"), `${label} official assistant role missing`);
  assert.ok(messages.some((message) => message.role === "user" && messageText(message) === userText), `${label} official user text mismatch`);
  assert.ok(messages.some((message) => message.role === "assistant" && messageText(message) === assistantText), `${label} official assistant text mismatch`);
  const flat = flattenTree(tree?.tree);
  assert.ok(flat.some((entry) => entry.type === "message" && entry.message?.role === "user"), `${label} get_tree user node missing`);
  assert.ok(flat.some((entry) => entry.type === "message" && entry.message?.role === "assistant"), `${label} get_tree assistant node missing`);
  assert.ok(flat.some((entry) => entry.type === "session_info" && entry.name === title), `${label} get_tree title node missing`);
  assert.ok(entries?.leafId, `${label} get_entries leaf missing`);
  return {
    state: {
      sessionId: state.sessionId,
      sessionName: state.sessionName,
      sessionFile: state.sessionFile,
      messageCount: state.messageCount,
    },
    roles,
    messages: messages.length,
    treeRoots: tree?.tree?.length ?? 0,
    treeEntries: flat.length,
    leafId: entries?.leafId,
  };
}

let targetPath = "";

const evidence = {
  ok: false,
  piVersion: "1.7.0",
  piExe,
  runRoot,
  sourcePath,
  sourceSha256Before: sourceHashBefore,
  targetId,
  title,
  phases: {},
};

try {
  const sourceRead = await adapter.readSession(ctx, { pluginId: manifest.id, nativeId: sourceId, metadata: { root: sessionRoot } });
  const plan = await adapter.planWrite(ctx, {
    ir: sourceRead.ir,
    target: { pluginId: manifest.id, nativeId: targetId, metadata: { root: sessionRoot, cwd: workspaceDir } },
  });
  const operation = await adapter.beginWrite(ctx, plan, {
    operationId: `op-${targetId}`,
    idempotencyKey: `idem-${targetId}`,
    planHash: plan.extensions.planHash,
  });
  const committed = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  assert.equal(committed.state, "COMMITTED");
  assert.equal(committed.verification?.ok, true);
  targetPath = plan.extensions.targetPath;
  const manifestPath = plan.extensions.manifestPath;
  evidence.targetPath = targetPath;
  evidence.manifestPath = manifestPath;
  evidence.planHash = plan.extensions.planHash;
  evidence.operationId = operation.operationId;
  evidence.journalToken = operation.journalToken;
  evidence.commitState = committed.state;

  const resumed = await runPiRpc("resume", ["--no-session"], [
    { id: "switch", type: "switch_session", extra: { sessionPath: targetPath } },
    { id: "state", type: "get_state" },
    { id: "messages", type: "get_messages" },
    { id: "tree", type: "get_tree" },
    { id: "entries", type: "get_entries" },
  ]);
  evidence.phases.resume = verifyNativeState("resume", resumed);

  const restarted = await runPiRpc("restart", ["--session", targetPath], [
    { id: "state", type: "get_state" },
    { id: "messages", type: "get_messages" },
    { id: "tree", type: "get_tree" },
    { id: "entries", type: "get_entries" },
  ]);
  evidence.phases.restart = verifyNativeState("restart", restarted);

  const rollback = await adapter.rollbackWrite(ctx, operation);
  assert.equal(rollback.ok, true);
  await assert.rejects(fs.access(targetPath));
  await assert.rejects(fs.access(manifestPath));
  evidence.phases.rollback = { ok: true, targetAbsent: true, manifestAbsent: true };

  const afterRollback = await runPiRpc("rollback", ["--session", targetPath], [
    { id: "state", type: "get_state", expectFailure: true },
  ]).catch(async (error) => {
    const fallback = await runPiRpc("rollback-fallback", ["--session", targetPath], [
      { id: "state", type: "get_state" },
    ]);
    assert.notEqual(fallback.responses.get("state")?.data?.sessionId, targetId, "official Pi still loaded the rolled-back target id");
    await assert.rejects(fs.access(targetPath));
    return { responses: fallback.responses, events: fallback.events, stderr: fallback.stderr, args: fallback.args, expectedMissingSession: true };
  });
  if (!afterRollback.expectedMissingSession) {
    assert.equal(afterRollback.responses.get("state")?.success, false);
  }
  evidence.phases.rollback.officialTargetUnloadable = true;

  evidence.sourceSha256After = await fileHash(sourcePath);
  evidence.sourceUnchanged = evidence.sourceSha256After === evidence.sourceSha256Before;
  assert.equal(evidence.sourceUnchanged, true, "source bytes changed during native write/oracle/rollback");
  evidence.ok = true;
  const evidencePath = path.join(evidenceDir, "native-oracle.json");
  await fs.writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  evidence.evidencePath = evidencePath;
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  evidence.error = error instanceof Error ? error.stack ?? error.message : String(error);
  evidence.sourceSha256After = await fileHash(sourcePath).catch(() => null);
  evidence.sourceUnchanged = evidence.sourceSha256After === evidence.sourceSha256Before;
  const evidencePath = path.join(evidenceDir, "native-oracle-failure.json");
  await fs.writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  console.error(JSON.stringify(evidence, null, 2));
  throw error;
}
