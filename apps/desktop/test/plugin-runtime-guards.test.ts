import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

function runNode(filePath: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [filePath], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ stdout, stderr, code }));
  });
}

describe("plugin runtime guard execution", () => {
  it("blocks out-of-root fs, network, child process and native addon access", async () => {
    const testTemporaryRoot = path.join(process.cwd(), ".test-tmp");
    mkdirSync(testTemporaryRoot, { recursive: true });
    const root = mkdtempSync(path.join(testTemporaryRoot, "harnessbridge-guard-test-"));
    try {
      const pluginRoot = path.join(root, "plugin");
      const dataRoot = path.join(pluginRoot, ".harnessbridge");
      const inside = path.join(pluginRoot, "inside.txt");
      const outside = path.join(root, "outside.txt");
      const probePath = path.join(root, "probe.mjs");
      const guardsPath = path.resolve(__dirname, "../../../packages/plugin-sdk/src/runtime-guards.ts").replace(/\\/g, "/");
      mkdirSync(dataRoot, { recursive: true });
      writeFileSync(inside, "inside", "utf8");
      writeFileSync(outside, "outside", "utf8");
      const source = `
import { installRuntimeGuards } from ${JSON.stringify(guardsPath)};
installRuntimeGuards({
  permissions: [],
  pluginRoot: ${JSON.stringify(pluginRoot)},
  dataRoot: ${JSON.stringify(dataRoot)},
  fs: { readRoots: [], writeRoots: [${JSON.stringify(dataRoot)}] },
  env: { inherit: false, allowedKeys: [] },
  network: { allowHosts: [] },
});
const result = {};
try { const fs = await import("node:fs/promises"); await fs.readFile(${JSON.stringify(inside)}, "utf8"); result.insideRead = true; } catch (e) { result.insideRead = false; result.insideError = e.domainCode; }
try { const fs = await import("node:fs/promises"); await fs.readFile(${JSON.stringify(outside)}, "utf8"); result.outsideRead = true; } catch (e) { result.outsideRead = false; result.outsideError = e.domainCode; }
try { const fs = await import("node:fs/promises"); await fs.writeFile(${JSON.stringify(outside)}, "bad", "utf8"); result.outsideWrite = true; } catch (e) { result.outsideWrite = false; result.outsideWriteError = e.domainCode; }
try { const fs = await import("node:fs/promises"); await fs.writeFile(${JSON.stringify(path.join(dataRoot, "ok.txt"))}, "ok", "utf8"); result.insideWrite = true; } catch (e) { result.insideWrite = false; result.insideWriteError = e.domainCode; }
try { await fetch("https://example.com"); result.fetch = true; } catch (e) { result.fetch = false; result.fetchError = e.domainCode; }
try { const cp = await import("node:child_process"); cp.spawn(process.execPath, ["-e", ""]); result.spawn = true; } catch (e) { result.spawn = false; result.spawnError = e.domainCode; }
try { process.kill(process.pid, 0); result.kill = true; } catch (e) { result.kill = false; result.killError = e.domainCode; }
try { const inspector = await import("node:inspector"); inspector.default.open(); result.inspector = true; } catch (e) { result.inspector = false; result.inspectorError = e.domainCode; }
try { process.dlopen({ exports: {} }, "", "node"); result.dlopen = true; } catch (e) { result.dlopen = false; result.dlopenError = e.domainCode; }
process.stdout.write(JSON.stringify(result));
`;
      await build({
        stdin: { contents: source, resolveDir: root, sourcefile: "probe.ts", loader: "ts" },
        bundle: true,
        platform: "node",
        format: "esm",
        outfile: probePath,
        logLevel: "silent",
      });
      const { stdout, stderr, code } = await runNode(probePath);
      expect(code, stderr).toBe(0);
      const result = JSON.parse(stdout) as Record<string, unknown>;
      expect(result).toMatchObject({
        insideRead: true,
        outsideRead: false,
        outsideError: "PERMISSION_DENIED",
        outsideWrite: false,
        outsideWriteError: "PERMISSION_DENIED",
        insideWrite: true,
        fetch: false,
        fetchError: "PERMISSION_DENIED",
        spawn: false,
        spawnError: "PERMISSION_DENIED",
        kill: false,
        killError: "PERMISSION_DENIED",
        inspector: false,
        inspectorError: "PERMISSION_DENIED",
        dlopen: false,
        dlopenError: "PERMISSION_DENIED",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
