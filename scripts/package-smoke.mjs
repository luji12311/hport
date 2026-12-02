import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { getProductVersion, repoRoot, resolveReleaseDir } from "./lib/paths.mjs";

const releaseDir = resolveReleaseDir();
const version = getProductVersion();
const expectedFiles = [
  `HPort-Setup-${version}-x64.exe`,
  `HPort-Portable-${version}-x64.exe`,
  `HPort-App-Safe-${version}-x64.zip`,
  `HPort-Portable-Safe-${version}-x64.zip`,
  "latest.yml",
  "SHA256SUMS.txt",
  "release-manifest.json",
  "sbom.cdx.json",
  "win-unpacked/HPort.exe",
  "win-unpacked/HarnessBridge-Launcher.exe",
  "win-unpacked/resources/app.asar",
  "win-unpacked/resources/app-update.yml",
];

for (const relativePath of expectedFiles) {
  const info = await stat(path.join(releaseDir, relativePath));
  if (!info.isFile() || info.size === 0) {
    throw new Error(`Release artifact is missing or empty: ${relativePath}`);
  }
}

const updateConfig = await readFile(path.join(releaseDir, "win-unpacked", "resources", "app-update.yml"), "utf8");
if (!/provider:\s*generic/.test(updateConfig) || !/url:\s*\S+/.test(updateConfig)) {
  throw new Error("app-update.yml is missing the generic publish provider or URL.");
}

const latest = await readFile(path.join(releaseDir, "latest.yml"), "utf8");
if (!latest.includes(`version: ${version}`) || !latest.includes(`HPort-Setup-${version}-x64.exe`)) {
  throw new Error("latest.yml does not reference the current installer version.");
}

const checksumText = await readFile(path.join(releaseDir, "SHA256SUMS.txt"), "utf8");
const checksumLines = checksumText.split(/\r?\n/).filter(Boolean);
if (checksumLines.length === 0) {
  throw new Error("SHA256SUMS.txt is empty.");
}
const checksumMap = new Map();
for (const line of checksumLines) {
  const match = line.match(/^([a-f0-9]{64})\s{2}(.+)$/);
  if (!match) {
    throw new Error(`Invalid checksum line: ${line}`);
  }
  checksumMap.set(match[2], match[1]);
  const content = await readFile(path.join(releaseDir, match[2]));
  const actual = createHash("sha256").update(content).digest("hex");
  if (actual !== match[1]) {
    throw new Error(`Checksum mismatch: ${match[2]}`);
  }
}

const sbom = JSON.parse(await readFile(path.join(releaseDir, "sbom.cdx.json"), "utf8"));
if (sbom.bomFormat !== "CycloneDX" || !Array.isArray(sbom.components) || sbom.components.length === 0) {
  throw new Error("SBOM validation failed.");
}

const manifest = JSON.parse(await readFile(path.join(releaseDir, "release-manifest.json"), "utf8"));
if (manifest.version !== version || !Array.isArray(manifest.files) || manifest.files.length === 0 || checksumMap.size === 0) {
  throw new Error("Release manifest or public checksum list is invalid.");
}
const manifestByPath = new Map(manifest.files.map((record) => [record.path, record]));
for (const [assetPath, checksum] of checksumMap) {
  const record = manifestByPath.get(assetPath);
  if (!record || record.sha256 !== checksum) {
    throw new Error(`Release manifest checksum mismatch: ${assetPath}`);
  }
}

const requireSignature =
  process.env.HARNESSBRIDGE_REQUIRE_SIGNATURE === "1" || Boolean(process.env.CSC_LINK);
const verifyArgs = [
  "-NoProfile",
  "-File",
  path.join(repoRoot, "scripts", "verify-release.ps1"),
  "-ReleaseDir",
  releaseDir,
  "-Version",
  version,
];
if (requireSignature) {
  verifyArgs.push("-RequireSignature");
}

const verifyResult = spawnSync("pwsh", verifyArgs, {
  cwd: repoRoot,
  stdio: "inherit",
});
if (verifyResult.error) throw verifyResult.error;
if (verifyResult.status !== 0) {
  throw new Error(`Release verification failed with exit code ${verifyResult.status}`);
}

console.log(
  `Package smoke passed: ${expectedFiles.length} required artifacts, ${checksumLines.length} checksums, ${sbom.components.length} SBOM components.`,
);
