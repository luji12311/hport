import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const desktopRoot = path.join(repoRoot, "apps", "desktop");

export function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

export function getProductVersion() {
  return readJson(path.join(repoRoot, "package.json")).version;
}

export function getGitCommit() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

export function resolveReleaseDir(value = process.env.HARNESSBRIDGE_RELEASE_DIR) {
  const configured = value?.trim() || "release";
  return path.isAbsolute(configured)
    ? path.normalize(configured)
    : path.resolve(repoRoot, configured);
}

export function assertSafeRelativePath(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  if (!resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Refusing path outside ${resolvedRoot}: ${resolvedCandidate}`);
  }
  return resolvedCandidate;
}
