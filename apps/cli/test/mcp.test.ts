import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMockService } from "../src/core.js";
import { startMcpServer } from "../src/mcp.js";

describe("MCP stdio server", () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(tmpdir(), "hcp-mcp-test-"));
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  it("answers initialize, tools/list and tools/call as one-line JSON-RPC", async () => {
    const service = createMockService({ stateDir });
    const ir = await service.read({ plugin: "mock", session: "mock-session-1" });
    const plan = await service.plan({ source: "mock", target: "mock.target", input: ir });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let output = "";
    stdout.on("data", (chunk) => {
      output += chunk.toString();
    });

    const running = startMcpServer({ service, stdin, stdout, stderr });
    const requests = [
      { jsonrpc: "2.0", id: "1", method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: "2", method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: "3", method: "tools/call", params: { name: "hcp_discover", arguments: { plugin: "mock" } } },
      { jsonrpc: "2.0", id: "4", method: "tools/call", params: { name: "hcp_apply", arguments: { plan } } },
    ];
    stdin.end(`${requests.map((request) => JSON.stringify(request)).join("\n")}\n`);
    await running;

    const lines = output.trim().split(/\r?\n/);
    expect(lines).toHaveLength(4);
    const responses = lines.map((line) => JSON.parse(line));
    expect(responses[0].result.serverInfo.name).toBe("@harnessbridge/cli");
    expect(responses[1].result.tools).toHaveLength(9);
    expect(responses[2].result.isError).toBe(false);
    expect(responses[2].result.structuredContent.sessions).toHaveLength(2);
    expect(responses[3].result.isError).toBe(true);
    expect(responses[3].result.structuredContent.exitCode).toBe(2);
  });
});
