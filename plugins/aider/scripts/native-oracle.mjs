import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sourceRoot = process.env.AIDER_SOURCE_ROOT || "E:/杂/杂/_scratch/common-harness-gap/aider-files";
const officialParserPath = path.join(sourceRoot, "utils.py");
const scratchRoot = path.resolve(pluginRoot, "..", "..", "_scratch");
await fs.mkdir(scratchRoot, { recursive: true });
const fixtureRoot = await fs.mkdtemp(path.join(scratchRoot, `aider-native-oracle-${randomUUID()}-`));
const homeDir = path.join(fixtureRoot, "home");
const projectDir = path.join(homeDir, "project");
const aiderRoot = path.join(homeDir, ".aider", "harnessbridge");
const sourcePath = path.join(projectDir, ".aider.chat.history.md");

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
  await fs.access(officialParserPath);
  const loaded = await import(pathToFileURL(path.join(pluginRoot, "dist", "index.js")).href);
  const { adapter, manifest } = loaded;
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(aiderRoot, { recursive: true });
  await fs.writeFile(sourcePath, "# aider chat started at 2026-01-01 00:00:00\n\n#### oracle question\n\noracle answer\n", "utf8");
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
  const page = await adapter.listSessions(ctx, { filters: { root: projectDir } });
  const summary = page.sessions[0];
  if (!summary) throw new Error("native oracle fixture was not discoverable");
  const read = await adapter.readSession(ctx, { pluginId: manifest.id, nativeId: summary.nativeId, path: summary.path, metadata: summary.metadata });
  const plan = await adapter.planWrite(ctx, {
    ir: read.ir,
    target: { pluginId: manifest.id, nativeId: "oracle-import", metadata: { root: aiderRoot } },
  });
  const operation = await adapter.beginWrite(ctx, plan, { operationId: "oracle-op", idempotencyKey: "oracle-idem", planHash: plan.extensions.planHash });
  const committed = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
  if (committed.state !== "COMMITTED" || !committed.verification?.ok) throw new Error("native oracle fixture commit failed");

  const python = process.env.PYTHON || "python";
  const code = `
import ast, json, pathlib, sys
source_path = pathlib.Path(sys.argv[1])
target_path = pathlib.Path(sys.argv[2])
tree = ast.parse(source_path.read_text(encoding="utf-8"))
func = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "split_chat_history_markdown")
module = ast.Module(body=[func], type_ignores=[])
ns = {}
exec(compile(module, str(source_path), "exec"), ns)
messages = ns["split_chat_history_markdown"](target_path.read_text(encoding="utf-8"))
print(json.dumps(messages, ensure_ascii=False))
`;
  const result = spawnSync(python, ["-c", code, officialParserPath, plan.extensions.targetPath], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`official Aider parser failed: ${result.stderr || result.stdout}`);
  const messages = JSON.parse(result.stdout.trim());
  const roles = messages.map((message) => message.role);
  const userText = messages.find((message) => message.role === "user")?.content ?? "";
  const assistantText = messages.find((message) => message.role === "assistant")?.content ?? "";
  if (JSON.stringify(roles) !== JSON.stringify(["user", "assistant"])) throw new Error(`official Aider parser role mismatch: ${JSON.stringify(messages)}`);
  if (!userText.includes("oracle question") || !assistantText.includes("oracle answer")) throw new Error(`official Aider parser content mismatch: ${JSON.stringify(messages)}`);

  await adapter.rollbackWrite(ctx, operation);
  console.log(JSON.stringify({
    ok: true,
    oracle: "aider-official-split-chat-history-markdown",
    officialParserPath,
    targetPath: plan.extensions.targetPath,
    roles,
    userText: userText.trim(),
    assistantText: assistantText.trim(),
    nativeCliExecuted: false,
    note: "The official parser source was executed independently; the Aider CLI binary was not installed in this environment.",
  }, null, 2));
} finally {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}