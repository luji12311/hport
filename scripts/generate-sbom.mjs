import { spawnSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { repoRoot, resolveReleaseDir } from "./lib/paths.mjs";

const releaseDir = resolveReleaseDir();
const outputFile = path.join(releaseDir, "sbom.cdx.json");
await mkdir(releaseDir, { recursive: true });

const args = [
  "pnpm",
  "sbom",
  "--sbom-format",
  "cyclonedx",
  "--sbom-spec-version",
  "1.6",
  "--sbom-type",
  "application",
  "--sbom-supplier",
  "HPort",
  "--lockfile-only",
  "--out",
  outputFile,
];

const pnpmCli =
  process.env.HARNESSBRIDGE_PNPM_CLI ??
  (process.env.npm_execpath?.toLowerCase().includes("pnpm") ? process.env.npm_execpath : undefined);
const command = pnpmCli ? process.execPath : "corepack";
const commandArgs = pnpmCli ? [pnpmCli, "sbom", ...args.slice(1)] : args;

const result = spawnSync(command, commandArgs, {
  cwd: repoRoot,
  stdio: "inherit",
  shell: !pnpmCli && process.platform === "win32",
});
if (result.error) {
  throw result.error;
}
if (result.status !== 0) {
  throw new Error(`pnpm sbom failed with exit code ${result.status}`);
}

const sbom = JSON.parse(await readFile(outputFile, "utf8"));
if (sbom.bomFormat !== "CycloneDX") {
  throw new Error("SBOM output is not CycloneDX JSON.");
}
if (!Array.isArray(sbom.components) || sbom.components.length === 0) {
  throw new Error("SBOM contains no components.");
}

console.log(`SBOM generated: ${outputFile} (${sbom.components.length} components)`);
