import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createPluginServer } from "@harnessbridge/plugin-sdk";
import { createMockAdapter, mockSessions } from "../src/index.js";

async function rpc(server: ReturnType<typeof createPluginServer>, input: PassThrough, output: PassThrough, id: string, method: string, params?: unknown) {
  const response = new Promise<any>((resolve) => {
    const handler = (line: Buffer) => {
      const value = JSON.parse(line.toString());
      if (value.id === id) {
        output.off("data", handler);
        resolve(value);
      }
    };
    output.on("data", handler);
  });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return response;
}

describe("mock HCP-1 adapter", () => {
  it("exposes eight discoverable sessions", async () => {
    const adapter = createMockAdapter();
    const all = await adapter.listSessions({} as never, { limit: 100 });
    expect(all.sessions).toHaveLength(8);
    expect(mockSessions).toHaveLength(8);
  });

  it("runs initialize/discover/read/plan/begin/commit/verify/resume over NDJSON", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const server = createPluginServer({ adapter: createMockAdapter(), input, output, autoStart: false }).listen();
    try {
      const initialized = await rpc(server, input, output, "1", "initialize", {
        protocolVersion: "1.0", apiVersion: "1.0", irVersions: ["1.0"],
        permissions: ["session.discover", "session.read", "session.write", "asset.read", "asset.write"],
        limits: { maxRpcFrameBytes: 8388608, maxSessionBytes: 1073741824, maxAssetBytes: 536870912, operationTimeoutMs: 300000 },
        hostCapabilities: ["assetGateway"],
      });
      expect(initialized.result.selectedIrVersion).toBe("1.0");

      const discovered = await rpc(server, input, output, "2", "harness.discover", { query: { limit: 100 } });
      expect(discovered.result.sessions.sessions).toHaveLength(8);

      const read = await rpc(server, input, output, "3", "harness.read", { ref: { pluginId: "com.harnessbridge.adapter.mock", nativeId: "mock-002" } });
      expect(read.result.ir.entries).toHaveLength(4);

      const planned = await rpc(server, input, output, "4", "harness.planWrite", {
        input: { ir: read.result.ir, target: { pluginId: "com.harnessbridge.adapter.mock", projectId: "project-calculations" } },
      });
      const planHash = "b".repeat(64);
      const begun = await rpc(server, input, output, "5", "harness.beginWrite", {
        operationId: "op-1", idempotencyKey: "idem-1", planHash, plan: planned.result,
      });
      const committed = await rpc(server, input, output, "6", "harness.commitWrite", { journalToken: begun.result.journalToken, planHash });
      expect(committed.result.state).toBe("WRITTEN");

      const verified = await rpc(server, input, output, "7", "harness.verify", { ref: committed.result.target });
      expect(verified.result.ok).toBe(true);
      const resumed = await rpc(server, input, output, "8", "harness.resume.plan", { ref: committed.result.target, mode: "native" });
      expect(resumed.result.command.executableId).toBe("mock-harness");
    } finally {
      await server.close();
    }
  });
});
