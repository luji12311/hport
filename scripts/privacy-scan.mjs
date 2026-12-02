import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root })
  .toString("utf8")
  .split("\0")
  .filter(Boolean);
const textExtensions = new Set([".md", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".yml", ".yaml", ".txt", ".py", ".ps1", ".sh", ".xml", ".csproj", ".html", ".css", ".svg"]);
const blockedExtensions = new Set([".sqlite", ".db", ".hcp", ".zip", ".exe", ".dll", ".pdb", ".log"]);
const rules = [
  { name: "personal-user-path", pattern: /[A-Z]:\\Users\\[^\\\s"<>]+/gi },
  { name: "private-key", pattern: /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/g },
  { name: "api-key", pattern: /\b(?:sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})/g },
  { name: "email", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
];
const findings = [];

for (const file of files) {
  const absolute = path.join(root, file);
  let stat;
  try {
    stat = statSync(absolute);
  } catch {
    continue;
  }
  if (!stat.isFile()) continue;
  if (blockedExtensions.has(path.extname(file).toLowerCase()) || file.includes(".harnessbridge/")) {
    findings.push({ file, rule: "blocked-artifact" });
    continue;
  }
  if (!textExtensions.has(path.extname(file).toLowerCase())) continue;
  const text = readFileSync(absolute, "utf8");
  for (const rule of rules) {
    if (file === "pnpm-lock.yaml" && rule.name === "email") continue;
    for (const match of text.matchAll(rule.pattern)) {
      if (rule.name === "private-key" && text.slice(Math.max(0, match.index - 40), match.index + match[0].length + 40).includes("REDACTED")) continue;
      if (rule.name === "email" && /@(?:example\.com|example\.org|example\.net)$/i.test(match[0])) continue;
      findings.push({ file, rule: rule.name, line: text.slice(0, match.index).split("\n").length, value: match[0].slice(0, 120) });
    }
  }
}

if (findings.length > 0) {
  console.error(JSON.stringify({ ok: false, findings }, null, 2));
  process.exitCode = 1;
} else {
  console.log(`Privacy scan passed: ${files.length} publishable files checked.`);
}
