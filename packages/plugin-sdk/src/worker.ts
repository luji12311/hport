import path from "node:path";
import { pathToFileURL } from "node:url";
import { createPluginServer } from "./server.js";
import { installRuntimeGuards, type PluginWorkerConfig } from "./runtime-guards.js";
import type { HarnessAdapter } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractAdapter(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const candidate = value.adapter ?? value.default ?? value;
  if (isRecord(candidate) && !("manifest" in candidate) && "default" in candidate) {
    return candidate.default;
  }
  return candidate;
}

function assertAdapter(value: unknown): asserts value is HarnessAdapter {
  if (!isRecord(value)) throw new Error("插件入口必须导出 HarnessAdapter");
  const required = [
    "detect",
    "listSessions",
    "readSession",
    "planWrite",
    "beginWrite",
    "commitWrite",
    "verifySession",
    "resumePlan",
  ] as const;
  const missing = required.filter((method) => typeof value[method] !== "function");
  if (missing.length > 0) throw new Error(`插件缺少适配器方法：${missing.join(", ")}`);
  if (!isRecord(value.manifest)) throw new Error("插件适配器缺少 manifest");
}

function stderr(message: string, error?: unknown): void {
  const suffix = error === undefined ? "" : error instanceof Error ? `\n${error.stack ?? error.message}` : `\n${String(error)}`;
  process.stderr.write(`[harnessbridge-plugin-worker] ${message}${suffix}\n`);
}

async function main(): Promise<void> {
  const rawConfig = process.env.HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG;
  delete process.env.HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG;
  if (!rawConfig) throw new Error("缺少 HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG");
  const config = JSON.parse(rawConfig) as PluginWorkerConfig;

  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  console.debug = (...args: unknown[]) => console.error(...args);

  installRuntimeGuards(config.policy);
  const moduleValue = await import(pathToFileURL(path.resolve(config.entryPath)).href);
  const adapter = extractAdapter(moduleValue);
  assertAdapter(adapter);
  if (adapter.manifest.id !== config.pluginId) {
    throw new Error(`插件入口 manifest.id (${adapter.manifest.id}) 与 plugin.json (${config.pluginId}) 不一致`);
  }

  const server = createPluginServer({
    adapter,
    requestTimeoutMs: config.requestTimeoutMs,
    onError: (error) => stderr("RPC error", error),
  });

  let closing = false;
  const close = async (exitCode: number) => {
    if (closing) return;
    closing = true;
    try {
      await server.close();
    } catch (error) {
      stderr("dispose failed", error);
      process.exitCode = exitCode || 1;
    } finally {
      process.exit(process.exitCode || exitCode);
    }
  };

  process.stdin.on("end", () => void close(0));
  process.once("SIGTERM", () => void close(0));
  process.once("SIGINT", () => void close(0));
  process.once("uncaughtException", (error) => {
    stderr("uncaught exception", error);
    process.exit(1);
  });
  process.once("unhandledRejection", (error) => {
    stderr("unhandled rejection", error);
    process.exit(1);
  });
  stderr(`ready plugin=${config.pluginId} pid=${process.pid}`);
}

void main().catch((error: unknown) => {
  stderr("startup failed", error);
  process.exit(1);
});
