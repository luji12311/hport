import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const pluginName = path.basename(pluginRoot);
const outfile = path.join(pluginRoot, "dist", "index.js");

const result = await build({
  entryPoints: [path.join(pluginRoot, "src", "index.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: false,
  minify: false,
  metafile: true,
  logLevel: "info",
});

const imports = Object.values(result.metafile.outputs).flatMap((output) =>
  output.imports.map((entry) => entry.path),
);
const nonBuiltinImports = imports.filter((entry) => !entry.startsWith("node:"));
if (nonBuiltinImports.length > 0) {
  throw new Error(`dist/index.js contains non-builtin imports: ${nonBuiltinImports.join(", ")}`);
}

const info = await stat(outfile);
console.log(`[${pluginName}] self-contained dist/index.js (${info.size} bytes)`);
