import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { desktopRoot, resolveReleaseDir } from "./lib/paths.mjs";

const dirOnly = process.argv.includes("--dir");
const releaseDir = resolveReleaseDir();
await mkdir(releaseDir, { recursive: true });

process.env.HARNESSBRIDGE_RELEASE_DIR = releaseDir;
process.env.HARNESSBRIDGE_UPDATE_URL ??= "https://github.com/harnessbridge/harnessbridge/releases/latest/download";
process.env.HARNESSBRIDGE_UPDATE_CHANNEL ??= "latest";
if (process.env.npm_execpath?.toLowerCase().includes("pnpm")) {
  process.env.HARNESSBRIDGE_PNPM_CLI = process.env.npm_execpath;
}

const require = createRequire(path.join(desktopRoot, "package.json"));
const builderPackagePath = require.resolve("electron-builder/package.json");
const builderPackage = JSON.parse(await readFile(builderPackagePath, "utf8"));
const builderCli = path.join(path.dirname(builderPackagePath), builderPackage.bin["electron-builder"]);

const builderArgs = [builderCli, "--publish", "never", "--config.directories.output", releaseDir];
if (dirOnly) {
  builderArgs.push("--dir");
} else {
  builderArgs.push("--win", "nsis", "portable");
}

const shimDir = await mkdtemp(path.join(tmpdir(), "harnessbridge-pnpm-shim-"));
const originalPath = process.env.PATH;
if (process.platform === "win32") {
  await writeFile(path.join(shimDir, "pnpm.cmd"), "@echo off\r\ncorepack pnpm %*\r\n", "utf8");
} else {
  const shimPath = path.join(shimDir, "pnpm");
  await writeFile(shimPath, '#!/bin/sh\nexec corepack pnpm "$@"\n', "utf8");
  await chmod(shimPath, 0o755);
}
process.env.PATH = `${shimDir}${path.delimiter}${originalPath ?? ""}`;

try {
  const buildResult = spawnSync(process.execPath, builderArgs, {
    cwd: desktopRoot,
    stdio: "inherit",
    env: process.env,
  });
  if (buildResult.error) {
    throw buildResult.error;
  }
  if (buildResult.status !== 0) {
    throw new Error(`electron-builder failed with exit code ${buildResult.status}`);
  }

  if (!dirOnly) {
    const finalizeResult = spawnSync(
      process.execPath,
      [path.join(desktopRoot, "..", "..", "scripts", "finalize-release.mjs")],
      {
        cwd: desktopRoot,
        stdio: "inherit",
        env: process.env,
      },
    );
    if (finalizeResult.error) {
      throw finalizeResult.error;
    }
    if (finalizeResult.status !== 0) {
      throw new Error(`Release finalization failed with exit code ${finalizeResult.status}`);
    }
  }
} finally {
  process.env.PATH = originalPath;
  await rm(shimDir, { recursive: true, force: true });
}

console.log(`Packaging complete: ${releaseDir}`);
