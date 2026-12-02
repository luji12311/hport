import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getGitCommit, getProductVersion, resolveReleaseDir } from "./lib/paths.mjs";

const releaseDir = resolveReleaseDir();
const version = getProductVersion();
const publicAssetNames = new Set([
  `HPort-Setup-${version}-x64.exe`,
  `HPort-Setup-${version}-x64.exe.blockmap`,
  `HPort-Portable-${version}-x64.exe`,
  `HPort-Plugins-${version}-x64.zip`,
  "latest.yml",
  "sbom.cdx.json",
]);
const excludedNames = new Set(["SHA256SUMS.txt", "release-manifest.json", "builder-debug.yml"]);

async function collectFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".safe-staging-")) continue;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(absolutePath)));
    } else if (entry.isFile() && !excludedNames.has(entry.name)) {
      files.push(absolutePath);
    }
  }
  return files;
}

const files = await collectFiles(releaseDir);
files.sort((left, right) =>
  path.relative(releaseDir, left).replaceAll("\\", "/").localeCompare(
    path.relative(releaseDir, right).replaceAll("\\", "/"),
  ),
);

const records = [];
for (const filePath of files) {
  const content = await readFile(filePath);
  records.push({
    path: path.relative(releaseDir, filePath).replaceAll("\\", "/"),
    size: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
  });
}

if (records.length === 0) {
  throw new Error(`No release artifacts found in ${releaseDir}`);
}

const checksumRecords = records.filter((record) => publicAssetNames.has(record.path));
const checksumLines = checksumRecords.map((record) => `${record.sha256}  ${record.path}`);
await writeFile(path.join(releaseDir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`, "utf8");

const manifest = {
  schemaVersion: 1,
  productName: "HPort",
  version: getProductVersion(),
  commit: getGitCommit(),
  channel: process.env.HARNESSBRIDGE_UPDATE_CHANNEL?.trim() || "latest",
  generatedAt: new Date().toISOString(),
  files: records,
};

await writeFile(
  path.join(releaseDir, "release-manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
  "utf8",
);

console.log(`Release manifest generated for ${records.length} files.`);
