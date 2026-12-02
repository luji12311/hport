import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pluginName = path.basename(pluginRoot);
const expected = {
  codex: { id: "com.harnessbridge.plugin.codex", name: "Codex" },
  "claude-code": { id: "com.harnessbridge.plugin.claude-code", name: "Claude Code" },
}[pluginName];
if (!expected) throw new Error(`Unknown plugin directory: ${pluginName}`);

const manifestPath = path.join(pluginRoot, "plugin.json");
const entryPath = path.join(pluginRoot, "dist", "index.js");
const pluginJson = JSON.parse(await readFile(manifestPath, "utf8"));
const loaded = await import(pathToFileURL(entryPath).href);
const { adapter, manifest, default: defaultExport } = loaded;

if (!adapter || !manifest) {
  throw new Error("dist/index.js must export adapter and manifest");
}
if (defaultExport !== adapter) {
  throw new Error("dist/index.js default export must equal adapter");
}
if (!isDeepStrictEqual(pluginJson, manifest)) {
  throw new Error("plugin.json and adapter.manifest are not deeply equal");
}
if (manifest.id !== expected.id || manifest.version !== "0.1.0") {
  throw new Error(`Unexpected plugin identity: ${manifest.id}@${manifest.version}`);
}
if (manifest.name?.["zh-CN"] !== expected.name || manifest.name?.en !== expected.name) {
  throw new Error(`Unexpected plugin name: ${JSON.stringify(manifest.name)}`);
}

const requiredMethods = [
  "detect",
  "listSessions",
  "readSession",
  "planWrite",
  "beginWrite",
  "commitWrite",
  "verifySession",
  "rollbackWrite",
];
const missingMethods = requiredMethods.filter((method) => typeof adapter[method] !== "function");
if (missingMethods.length > 0) {
  throw new Error(`adapter is missing methods: ${missingMethods.join(", ")}`);
}

const source = await readFile(entryPath, "utf8");
const importPattern = /\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g;
const nonBuiltinImports = [...source.matchAll(importPattern)]
  .map((match) => match[1])
  .filter((specifier) => !specifier.startsWith("node:"));
if (nonBuiltinImports.length > 0) {
  throw new Error(`dist/index.js contains non-builtin imports: ${nonBuiltinImports.join(", ")}`);
}

console.log(JSON.stringify({
  ok: true,
  pluginId: manifest.id,
  version: manifest.version,
  name: manifest.name,
  manifestMatchesPluginJson: true,
  defaultExportMatchesAdapter: true,
  selfContained: true,
  methods: requiredMethods,
}, null, 2));
