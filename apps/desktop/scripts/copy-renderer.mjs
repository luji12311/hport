import { cp, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const source = fileURLToPath(new URL("../../renderer/dist/", import.meta.url));
const destination = path.resolve(desktopRoot, "dist/renderer");

if (!destination.startsWith(`${path.resolve(desktopRoot)}${path.sep}`)) {
  throw new Error("Refusing to copy renderer outside the desktop package");
}

try {
  await readFile(path.join(source, "index.html"), "utf8");
} catch {
  throw new Error(
    "Renderer build is missing. Run `pnpm --filter @harnessbridge/renderer build` first.",
  );
}

await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await cp(source, destination, { recursive: true });
const assets = path.resolve(desktopRoot, "assets");
const assetsDestination = path.resolve(desktopRoot, "dist/assets");
await rm(assetsDestination, { recursive: true, force: true });
await mkdir(assetsDestination, { recursive: true });
await cp(assets, assetsDestination, { recursive: true });
console.log(`Copied renderer and assets to ${destination}`);
