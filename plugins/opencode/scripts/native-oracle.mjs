import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { adapter, manifest } = await import(pathToFileURL(path.join(pluginRoot, "dist", "index.js")).href);
const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
};
const sourceRoot = path.resolve(arg("--source", path.join(os.homedir(), ".local", "share", "opencode")));
const sessionId = arg("--session", "");
const scratchParent = path.resolve(arg("--scratch", path.join(os.tmpdir(), "hport-opencode-oracle")));
const cliV1 = process.env.OPENCODE_BINARY ?? "opencode";
const cliV2 = process.env.OPENCODE_BINARY_V2 ?? "opencode";
await fs.mkdir(scratchParent, { recursive: true });
const runRoot = await fs.mkdtemp(path.join(scratchParent, `oracle-${randomUUID()}-`));

const noopAssetClient = { baseUrl: "", async upload() { throw new Error("unused"); }, async head() { throw new Error("unused"); }, async get() { throw new Error("unused"); }, async putChunk() { throw new Error("unused"); }, async complete() { throw new Error("unused"); }, async delete() { throw new Error("unused"); } };
const base = { manifest: adapter.manifest, assetClient: noopAssetClient, signal: new AbortController().signal, permissions: manifest.permissions, effectiveCapabilities: manifest.capabilities, reportProgress() {}, log: { debug() {}, info() {}, warn() {}, error() {} } };
const sourceCtx = { ...base, env: { OPENCODE_BINARY: cliV1, XDG_DATA_HOME: path.dirname(sourceRoot) } };

function runCli(executable, style, root, cwd, args) {
  const harnessRoot = path.join(root, ".harnessbridge");
  const prefix = style === "v2" ? ["--standalone"] : ["--pure"];
  const result = spawnSync(executable, [...prefix, ...args], {
    cwd,
    env: {
      ...process.env,
      XDG_DATA_HOME: path.dirname(root),
      XDG_CONFIG_HOME: path.join(harnessRoot, "config"),
      XDG_CACHE_HOME: path.join(harnessRoot, "cache"),
      XDG_STATE_HOME: path.join(harnessRoot, "state"),
      TMP: path.join(harnessRoot, "tmp"),
      TEMP: path.join(harnessRoot, "tmp"),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`OpenCode CLI failed: ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

try {
  const page = await adapter.listSessions(sourceCtx, { limit: 1000 });
  const source = page.sessions.find((session) => session.nativeId === sessionId) ?? page.sessions[0];
  assert.ok(source, "No OpenCode source session found");
  const read = await adapter.readSession(sourceCtx, { pluginId: manifest.id, nativeId: source.nativeId, path: source.path, metadata: source.metadata });
  const results = [];
  for (const target of [
    { style: "v1", executable: cliV1, name: "v1" },
    { style: "v2", executable: cliV2, name: "v2" },
  ]) {
    const root = path.join(runRoot, target.name, "opencode");
    const cwd = path.join(runRoot, target.name, "workspace");
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });
    const ctx = { ...base, env: { OPENCODE_BINARY: target.executable, XDG_DATA_HOME: path.dirname(root) } };
    const nativeId = `ses_HarnessBridgeOracle${target.name}${Date.now()}`;
    const plan = await adapter.planWrite(ctx, { ir: read.ir, target: { pluginId: manifest.id, nativeId, metadata: { root, cwd } }, options: { targetPath: cwd, conflictPolicy: "skip" } });
    const operation = await adapter.beginWrite(ctx, plan, { operationId: `op-${target.name}`, idempotencyKey: `idem-${target.name}`, planHash: plan.extensions.planHash });
    const committed = await adapter.commitWrite(ctx, operation, { planHash: plan.extensions.planHash });
    assert.equal(committed.state, "COMMITTED");
    assert.equal(committed.verification.ok, true);
    const listRaw = runCli(target.executable, target.style, root, cwd, ["session", "list", "--format", "json"]);
    const list = listRaw.trim() ? JSON.parse(listRaw) : [];
    assert.ok(list.some((session) => session.id === nativeId));
    const exported = JSON.parse(runCli(target.executable, target.style, root, cwd, target.style === "v2" ? ["session", "export", nativeId] : ["export", nativeId]));
    assert.equal(exported.info.id, nativeId);
    const written = await adapter.readSession(ctx, committed.target);
    const rolledBack = await adapter.rollbackWrite(ctx, operation);
    assert.equal(rolledBack.ok, true);
    results.push({
      target: target.name,
      strategy: plan.extensions.writeSupport,
      sourceEntries: read.ir.entries.length,
      targetRecords: plan.extensions.counts.targetRecordCount,
      roundTripEntries: written.ir.entries.length,
      committed: committed.state,
      verified: committed.verification.ok,
      cliListed: true,
      cliExported: true,
      rolledBack: rolledBack.ok,
      nativeId,
    });
  }
  console.log(JSON.stringify({ ok: true, pluginId: manifest.id, source: { root: sourceRoot, nativeId: source.nativeId, title: read.ir.session.title, schema: read.ir.extensions.schemaVersion }, results, runRoot }, null, 2));
} finally {
  await fs.rm(runRoot, { recursive: true, force: true });
}
