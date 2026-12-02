import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const registryPath = path.join(root, "plugins", "registry.json");
const registry = JSON.parse(await readFile(registryPath, "utf8"));
const rendererOutput = path.join(root, "apps", "renderer", "public", "plugins");
const desktopOutput = path.join(root, "apps", "desktop", "dist", "plugins");
await mkdir(rendererOutput, { recursive: true });
await mkdir(desktopOutput, { recursive: true });
await writeFile(path.join(rendererOutput, "registry.json"), `${JSON.stringify(registry, null, 2)}\n`);
await writeFile(path.join(desktopOutput, "registry.json"), `${JSON.stringify(registry, null, 2)}\n`);

for (const plugin of registry.plugins) {
  const source = path.join(root, "plugins", plugin.directory);
  const destination = path.join(desktopOutput, plugin.directory);
  await mkdir(destination, { recursive: true });
  for (const relative of ["plugin.json", "package.json", "README.md", "dist/index.js"]) {
    const file = path.join(source, relative);
    await cp(file, path.join(destination, relative)).catch(() => undefined);
  }
}

console.log(`Plugin store prepared: ${registry.plugins.length} plugins`);
