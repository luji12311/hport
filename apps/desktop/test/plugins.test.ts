import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { build } from "esbuild";
import { createHarnessBridge, type HarnessBridge } from "@harnessbridge/core";
import { DomainCode, MemoryAssetClient, type PluginContext } from "@harnessbridge/plugin-sdk";
import { mockManifest } from "../../../packages/adapters/mock/src/index.js";
import {
  PluginManager,
  StdioPluginTransport,
  type PluginTransportOptions,
} from "../src/main/plugins.js";

const temporaryDirectories: string[] = [];
const openBridges: HarnessBridge[] = [];
const openManagers: PluginManager[] = [];
const testTemporaryRoot = path.join(process.cwd(), ".test-tmp");

function temporaryDirectory(): string {
  mkdirSync(testTemporaryRoot, { recursive: true });
  const directory = mkdtempSync(path.join(testTemporaryRoot, "harnessbridge-plugin-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function writeWorkerFixture(): string {
  const directory = temporaryDirectory();
  const workerPath = path.join(directory, "fixture-worker.cjs");
  writeFileSync(workerPath, String.raw`
const readline = require("node:readline");
const config = JSON.parse(process.env.HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG || "{}");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.method === "initialize") {
    send({ jsonrpc: "2.0", id: request.id, result: {
      selectedApiVersion: "1.0",
      selectedIrVersion: "1.0",
      effectiveCapabilities: ["discover", "read"],
      limitations: [],
      pluginInfo: { id: config.pluginId, version: "0.1.0" },
    }});
    return;
  }
  if (request.method === "detect") {
    if (String(config.pluginId).includes("crash")) process.exit(42);
    send({ jsonrpc: "2.0", id: request.id, result: {
      installed: true,
      healthy: true,
      version: "fixture-1.0.0",
      storageRoots: [],
      limitations: [],
    }});
    return;
  }
  if (request.method === "readSession") {
    const nativeId = request.params?.ref?.nativeId;
    if (nativeId === "crash") process.exit(43);
    if (nativeId === "slow" || nativeId === "wait") return;
    send({ jsonrpc: "2.0", id: request.id, result: { marker: "read-ok", nativeId } });
    return;
  }
  if (request.method === "operation.cancel") {
    send({ jsonrpc: "2.0", id: request.id, result: { ok: true, operationId: request.params.operationId } });
    return;
  }
  if (request.method === "dispose") {
    send({ jsonrpc: "2.0", id: request.id, result: { ok: true } });
    return;
  }
  send({ jsonrpc: "2.0", id: request.id, error: {
    code: -32601,
    message: "fixture method unavailable",
    data: { domainCode: "CAPABILITY_UNAVAILABLE", retryable: false },
  }});
});
`, "utf8");
  return workerPath;
}

function transportOptions(workerPath: string, overrides: Partial<PluginTransportOptions> = {}): PluginTransportOptions {
  const pluginDirectory = temporaryDirectory();
  const manifest = {
    ...structuredClone(mockManifest),
    id: "com.test.plugin.fixture",
    permissions: [],
    extensions: {},
  };
  return {
    manifest,
    entryPath: path.join(pluginDirectory, "index.js"),
    pluginDirectory,
    workerPath,
    nodeExecutable: process.execPath,
    startupTimeoutMs: 3_000,
    policy: {
      permissions: [],
      pluginRoot: pluginDirectory,
      dataRoot: path.join(pluginDirectory, ".harnessbridge"),
      fs: { readRoots: [], writeRoots: [] },
      env: { inherit: false, allowedKeys: [] },
      network: { allowHosts: [] },
    },
    ...overrides,
  };
}

function pluginContext(manifest = mockManifest): PluginContext {
  return {
    manifest,
    assetClient: new MemoryAssetClient(),
    signal: new AbortController().signal,
    permissions: [],
    effectiveCapabilities: [],
    reportProgress: () => {},
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  };
}

function writePlugin(directory: string, id: string): string {
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "index.js"), "module.exports = {};\n", "utf8");
  writeFileSync(path.join(directory, "plugin.json"), JSON.stringify({
    ...structuredClone(mockManifest),
    id,
    entrypoint: "./index.js",
    extensions: {},
  }), "utf8");
  return directory;
}

afterEach(async () => {
  for (const manager of openManagers.splice(0)) {
    for (const plugin of manager.list().filter((item) => item.source === "external" && item.enabled)) {
      await manager.setEnabled(plugin.id, false).catch(() => undefined);
    }
  }
  for (const bridge of openBridges.splice(0)) await bridge.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("external plugin stdio transport", () => {
  it("initializes and invokes a plugin in a child process", async () => {
    const transport = new StdioPluginTransport(transportOptions(writeWorkerFixture()));
    try {
      await transport.start();
      await expect(transport.request("detect", {})).resolves.toMatchObject({ installed: true, healthy: true });
      await expect(transport.request("readSession", {
        ref: { pluginId: "com.test.plugin.fixture", nativeId: "session-1" },
      })).resolves.toEqual({ marker: "read-ok", nativeId: "session-1" });
    } finally {
      await transport.close();
    }
  });

  it("times out a stuck call, kills the worker and reports failure", async () => {
    const onFailure = vi.fn();
    const transport = new StdioPluginTransport(transportOptions(writeWorkerFixture(), { onFailure }));
    try {
      await transport.start();
      await expect(transport.request("readSession", {
        ref: { pluginId: "com.test.plugin.fixture", nativeId: "slow" },
      }, { timeoutMs: 50 })).rejects.toMatchObject({ domainCode: DomainCode.TIMEOUT });
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ reason: "timeout" }));
    } finally {
      await transport.close();
    }
  });

  it("cancels one call without disabling the worker", async () => {
    const onFailure = vi.fn();
    const transport = new StdioPluginTransport(transportOptions(writeWorkerFixture(), { onFailure }));
    const controller = new AbortController();
    try {
      await transport.start();
      const pending = transport.request("readSession", {
        ref: { pluginId: "com.test.plugin.fixture", nativeId: "wait" },
      }, { signal: controller.signal, operationId: "op-cancel", timeoutMs: 2_000 });
      controller.abort();
      await expect(pending).rejects.toMatchObject({ domainCode: DomainCode.OPERATION_CANCELLED });
      await expect(transport.request("detect", {})).resolves.toMatchObject({ healthy: true });
      expect(onFailure).not.toHaveBeenCalled();
    } finally {
      await transport.close();
    }
  });

  it("rejects pending calls and reports PLUGIN_CRASHED after a worker crash", async () => {
    const onFailure = vi.fn();
    const transport = new StdioPluginTransport(transportOptions(writeWorkerFixture(), { onFailure }));
    try {
      await transport.start();
      await expect(transport.request("readSession", {
        ref: { pluginId: "com.test.plugin.fixture", nativeId: "crash" },
      })).rejects.toMatchObject({ domainCode: DomainCode.PLUGIN_CRASHED });
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ reason: "crash" }));
    } finally {
      await transport.close();
    }
  });

  it("loads a real ESM plugin through the bundled worker and enforces its fs root", async () => {
    const root = temporaryDirectory();
    const pluginDirectory = path.join(root, "real-plugin");
    mkdirSync(pluginDirectory, { recursive: true });
    const outside = path.join(root, "outside.txt");
    writeFileSync(outside, "outside", "utf8");
    const manifest = {
      ...structuredClone(mockManifest),
      id: "com.test.plugin.real",
      permissions: ["session.discover", "fs.read"],
      extensions: {},
    };
    const entryPath = path.join(pluginDirectory, "index.mjs");
    writeFileSync(entryPath, `
import fs from "node:fs";
const manifest = ${JSON.stringify(manifest)};
export default {
  manifest,
  async detect() {
    let outsideDenied = false;
    try { fs.readFileSync(${JSON.stringify(outside)}, "utf8"); } catch (error) { outsideDenied = error?.domainCode === "PERMISSION_DENIED"; }
    return { installed: true, healthy: true, version: "real-1.0.0", storageRoots: [], limitations: [], extensions: { outsideDenied, envValue: process.env.HARNESSBRIDGE_TEST_SECRET ?? null } };
  },
  async listSessions() { return { sessions: [], total: 0 }; },
  async readSession() { throw new Error("unused"); },
  async planWrite() { throw new Error("unused"); },
  async beginWrite() { throw new Error("unused"); },
  async commitWrite() { throw new Error("unused"); },
  async verifySession() { throw new Error("unused"); },
  async resumePlan() { throw new Error("unused"); },
};
`, "utf8");
    const workerPath = path.join(root, "plugin-worker.bundle.cjs");
    await build({
      entryPoints: [path.resolve(__dirname, "../../../packages/plugin-sdk/src/worker.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: workerPath,
      logLevel: "silent",
    });
    const options = transportOptions(workerPath, {
      manifest,
      entryPath,
      pluginDirectory,
      policy: {
        permissions: manifest.permissions,
        pluginRoot: pluginDirectory,
        dataRoot: path.join(pluginDirectory, ".harnessbridge"),
        fs: { readRoots: [], writeRoots: [] },
        env: { inherit: false, allowedKeys: [] },
        network: { allowHosts: [] },
      },
    });
    const previousSecret = process.env.HARNESSBRIDGE_TEST_SECRET;
    process.env.HARNESSBRIDGE_TEST_SECRET = "host-secret";
    const transport = new StdioPluginTransport(options);
    try {
      await transport.start();
      await expect(transport.request("detect", {})).resolves.toMatchObject({
        healthy: true,
        extensions: { outsideDenied: true, envValue: null },
      });
    } finally {
      await transport.close();
      if (previousSecret === undefined) delete process.env.HARNESSBRIDGE_TEST_SECRET;
      else process.env.HARNESSBRIDGE_TEST_SECRET = previousSecret;
    }
  });
});

describe("PluginManager process isolation compatibility", () => {
  it("auto-disables the current session without persisting a worker crash", async () => {
    const root = temporaryDirectory();
    const pluginDirectory = path.join(root, "plugins");
    const id = "com.test.plugin.crash";
    writePlugin(path.join(pluginDirectory, "crash-plugin"), id);
    const bridge = createHarnessBridge();
    openBridges.push(bridge);
    const onAdaptersChanged = vi.fn();
    const manager = new PluginManager({
      bridge,
      pluginDirectory,
      builtinPlugins: [],
      workerPath: writeWorkerFixture(),
      nodeExecutable: process.execPath,
      onAdaptersChanged,
    });
    openManagers.push(manager);

    await manager.initialize();
    const enabled = manager.listEnabledAdapters();
    expect(enabled).toHaveLength(1);
    await expect(enabled[0].adapter.detect(pluginContext(enabled[0].manifest))).rejects.toMatchObject({
      domainCode: DomainCode.PLUGIN_CRASHED,
    });

    expect(manager.listEnabledAdapters()).toHaveLength(0);
    expect(manager.list()[0]).toMatchObject({
      id,
      enabled: false,
      status: "error",
      error: expect.stringContaining("已自动禁用"),
    });
    const statePath = path.join(pluginDirectory, "plugin-state.json");
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { version: 1, enabled: { [id]: true } };
    expect(state).toMatchObject({ version: 1, enabled: { [id]: true } });
    expect(onAdaptersChanged).toHaveBeenCalledTimes(1);
  });

  it("installs every plugin found in a multi-plugin repository", async () => {
    const root = temporaryDirectory();
    const repository = path.join(root, "repository");
    writePlugin(path.join(repository, "plugin-one"), "com.test.plugin.one");
    writePlugin(path.join(repository, "plugin-two"), "com.test.plugin.two");
    const pluginDirectory = path.join(root, "installed");
    const bridge = createHarnessBridge();
    openBridges.push(bridge);
    const manager = new PluginManager({
      bridge,
      pluginDirectory,
      builtinPlugins: [],
      workerPath: writeWorkerFixture(),
      nodeExecutable: process.execPath,
    });
    openManagers.push(manager);
    await manager.initialize();
    await manager.install(repository);
    expect(manager.listEnabledAdapters().map((item) => item.manifest.id).sort()).toEqual([
      "com.test.plugin.one",
      "com.test.plugin.two",
    ]);
  });

  it("keeps local install, disable and re-enable flows compatible", async () => {
    const root = temporaryDirectory();
    const source = writePlugin(path.join(root, "source"), "com.test.plugin.local");
    const pluginDirectory = path.join(root, "installed");
    const bridge = createHarnessBridge();
    openBridges.push(bridge);
    const manager = new PluginManager({
      bridge,
      pluginDirectory,
      builtinPlugins: [],
      workerPath: writeWorkerFixture(),
      nodeExecutable: process.execPath,
    });
    openManagers.push(manager);

    const installed = await manager.install(source);
    expect(installed).toMatchObject({ id: "com.test.plugin.local", enabled: true, status: "enabled" });
    expect(manager.listEnabledAdapters()).toHaveLength(1);

    const disabled = await manager.setEnabled(installed.id, false);
    expect(disabled).toMatchObject({ enabled: false, status: "disabled" });
    expect(manager.listEnabledAdapters()).toHaveLength(0);

    const reenabled = await manager.setEnabled(installed.id, true);
    expect(reenabled).toMatchObject({ enabled: true, status: "enabled" });
    expect(manager.listEnabledAdapters()).toHaveLength(1);
    await manager.setEnabled(installed.id, false);
  });
});
