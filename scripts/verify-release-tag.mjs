import { getProductVersion } from "./lib/paths.mjs";

if (process.env.GITHUB_REF_TYPE !== "tag") {
  console.log("Skip tag/version check: current ref is not a tag.");
  process.exit(0);
}

const tag = process.env.GITHUB_REF_NAME?.trim();
const version = getProductVersion();
const expected = [`v${version}`, version];

if (!tag || !expected.includes(tag)) {
  throw new Error(`Tag/version mismatch: tag=${tag ?? "<missing>"} package.json=${version}`);
}

console.log(`Tag ${tag} matches product version ${version}`);
