import { spawnSync } from "node:child_process";
import path from "node:path";
import { getProductVersion, repoRoot, resolveReleaseDir } from "./lib/paths.mjs";

const releaseDir = resolveReleaseDir();
const version = getProductVersion();
const launcherPath = path.join(releaseDir, "win-unpacked", "HarnessBridge-Launcher.exe");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

run(process.execPath, [path.join(repoRoot, "scripts", "generate-sbom.mjs")]);
run(
  "pwsh",
  [
    "-NoProfile",
    "-File",
    path.join(repoRoot, "scripts", "package-safe-zips.ps1"),
    "-ReleaseDir",
    releaseDir,
    "-Version",
    version,
    "-LauncherPath",
    launcherPath,
  ],
  {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  },
);
run(
  "pwsh",
  [
    "-NoProfile",
    "-File",
    path.join(repoRoot, "scripts", "package-plugin-bundle.ps1"),
    "-ReleaseDir",
    releaseDir,
    "-Version",
    version,
  ],
  { cwd: repoRoot, stdio: "inherit", env: process.env },
);
run(process.execPath, [path.join(repoRoot, "scripts", "generate-release-manifest.mjs")]);

console.log(`Release finalized: ${releaseDir}`);
