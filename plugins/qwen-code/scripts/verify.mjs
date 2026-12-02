import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifestPath = path.join(pluginRoot, "plugin.json");
const entryPath = path.join(pluginRoot, "dist", "index.js");
const pluginJson = JSON.parse(await readFile(manifestPath, "utf8"));
const loaded = await import(pathToFileURL(entryPath).href);
const { adapter, manifest, default: defaultExport } = loaded;

if (!adapter || !manifest) throw new Error("dist/index.js must export adapter and manifest");
if (defaultExport !== adapter) throw new Error("dist/index.js default export must equal adapter");
if (!isDeepStrictEqual(pluginJson, manifest)) throw new Error("plugin.json and adapter.manifest are not deeply equal");
if (manifest.id !== "com.harnessbridge.plugin.qwen-code" || manifest.version !== "0.1.0") {
  throw new Error(`Unexpected plugin identity: ${manifest.id}@${manifest.version}`);
}
if (manifest.name?.["zh-CN"] !== "Qwen Code 只读会话" || manifest.name?.en !== "Qwen Code Read-only Sessions") {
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
  "resumePlan",
  "rollbackWrite",
  "operationStatus",
  "cancelOperation",
  "dispose",
];
const missingMethods = requiredMethods.filter((method) => typeof adapter[method] !== "function");
if (missingMethods.length > 0) throw new Error(`adapter is missing methods: ${missingMethods.join(", ")}`);

if (manifest.capabilities.includes("write") || manifest.capabilities.includes("resume.native")) {
  throw new Error("Qwen Code plugin must not advertise native write/resume without an oracle");
}
if (manifest.permissions.some((permission) => permission === "session.write" || permission === "fs.write" || permission === "asset.write")) {
  throw new Error("Qwen Code plugin must remain read-only at the permission layer");
}
if (manifest.extensions?.readOnly !== true || manifest.extensions?.nativeWrite !== "unsupported") {
  throw new Error("Qwen Code manifest must declare read-only/nativeWrite unsupported");
}
for (const root of ["~/.qwen", "$QWEN_HOME", "$QWEN_RUNTIME_DIR", "$QWEN_CONFIG_DIR", "$QWEN_CLI_HOME"]) {
  if (!manifest.extensions?.storageRoots?.includes(root)) throw new Error(`Missing storage root: ${root}`);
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
  readOnly: true,
  nativeWrite: false,
  methods: requiredMethods,
}, null, 2));
