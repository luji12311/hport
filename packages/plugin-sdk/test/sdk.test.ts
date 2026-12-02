import { PassThrough } from "node:stream";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createMockAdapter } from "../../adapters/mock/src/index.js";
import { createPluginServer, FileAssetClient, MemoryAssetClient } from "../src/index.js";
import { DomainCode, PluginError, normalizePluginError } from "../src/index.js";

async function rpc(
  server: ReturnType<typeof createPluginServer>,
  input: PassThrough,
  output: PassThrough,
  id: string,
  method: string,
  params?: unknown,
): Promise<any> {
  const response = new Promise<any>((resolve) => {
    let buffer = "";
    const handler = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const value = JSON.parse(buffer.slice(0, newline)) as any;
      if (value.id !== id) return;
      output.off("data", handler);
      resolve(value);
    };
    output.on("data", handler);
  });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return response;
}

describe("plugin SDK primitives", () => {
  it("preserves adapter domain codes when normalizing plugin errors", () => {
    const error = Object.assign(new Error("Claude session not found"), { code: DomainCode.SOURCE_NOT_FOUND, details: { path: "fixture" } });
    const normalized = normalizePluginError(error);
    expect(normalized).toMatchObject({ domainCode: DomainCode.SOURCE_NOT_FOUND, message: "Claude session not found", details: { path: "fixture" } });
    expect(normalized.toRpcError().data?.domainCode).toBe(DomainCode.SOURCE_NOT_FOUND);
  });

  it("preserves domainCode from cross-bundle PluginError instances", () => {
    const error = Object.assign(new Error("Pi session not found"), {
      domainCode: DomainCode.SOURCE_NOT_FOUND,
      code: -32004,
      details: { nativeId: "missing-target" },
      retryable: false,
    });
    const normalized = normalizePluginError(error);
    expect(normalized).toMatchObject({ domainCode: DomainCode.SOURCE_NOT_FOUND, message: "Pi session not found", details: { nativeId: "missing-target" } });
    expect(normalized.toRpcError().data?.domainCode).toBe(DomainCode.SOURCE_NOT_FOUND);
  });

  it("stores, ranges, completes and deletes assets", async () => {
    const client = new MemoryAssetClient();
    const bytes = new TextEncoder().encode("hello world");
    const uploaded = await client.upload("asset-1", bytes, "text/plain");
    expect(uploaded.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(new TextDecoder().decode(await client.get("asset-1", { start: 6, end: 10 }))).toBe("world");
    await expect(client.complete("asset-1", uploaded.sha256)).resolves.toMatchObject({ assetId: "asset-1" });
    await client.delete("asset-1");
    await expect(client.head("asset-1")).rejects.toMatchObject({ domainCode: DomainCode.ASSET_MISSING });
  });

  it("persists assets across client instances", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-file-assets-"));
    try {
      const first = new FileAssetClient(root);
      const bytes = new TextEncoder().encode("persistent asset");
      const uploaded = await first.upload("asset/persistent", bytes, "text/plain");
      const second = new FileAssetClient(root);
      expect(new TextDecoder().decode(await second.get("asset/persistent"))).toBe("persistent asset");
      expect(await second.head("asset/persistent")).toMatchObject({ assetId: "asset/persistent", size: uploaded.size, sha256: uploaded.sha256 });
      await second.delete("asset/persistent");
      await expect(second.get("asset/persistent")).rejects.toMatchObject({ domainCode: DomainCode.ASSET_MISSING });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns negotiated protocol version and effective limits", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const server = createPluginServer({ adapter: createMockAdapter(), input, output, autoStart: false }).listen();
    try {
      const response = await rpc(server, input, output, "init-limits", "initialize", {
        protocolVersion: "1.0",
        apiVersion: "1.0",
        irVersions: ["1.0"],
        permissions: ["session.discover", "session.read", "session.write"],
        limits: {
          maxRpcFrameBytes: 1024,
          maxSessionBytes: 2048,
          maxAssetBytes: 4096,
          operationTimeoutMs: 5000,
        },
        hostCapabilities: [],
      });
      expect(response.result.protocolVersion).toBe("1.0");
      expect(response.result.effectiveLimits).toMatchObject({
        maxRpcFrameBytes: 1024,
        maxSessionBytes: 2048,
        maxAssetBytes: 4096,
        operationTimeoutMs: 5000,
      });
    } finally {
      await server.close();
    }
  });

  it("serializes standard domain errors", () => {
    const error = new PluginError(DomainCode.SOURCE_CHANGED, "source changed", { details: { expected: "a", actual: "b" } });
    expect(error.toRpcError()).toMatchObject({ code: -32005, data: { domainCode: "SOURCE_CHANGED", retryable: false } });
  });

  it("enforces asset.write when a plugin uses the context asset client", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const adapter = createMockAdapter();
    const originalDetect = adapter.detect.bind(adapter);
    adapter.detect = async (ctx) => {
      await ctx.assetClient.upload("blocked-asset", new TextEncoder().encode("secret"), "text/plain");
      return originalDetect(ctx);
    };
    const server = createPluginServer({ adapter, input, output, autoStart: false }).listen();
    try {
      await rpc(server, input, output, "init", "initialize", {
        protocolVersion: "1.0",
        apiVersion: "1.0",
        irVersions: ["1.0"],
        permissions: ["session.discover"],
        limits: {
          maxRpcFrameBytes: 8 * 1024 * 1024,
          maxSessionBytes: 64 * 1024 * 1024,
          maxAssetBytes: 16 * 1024 * 1024,
          operationTimeoutMs: 30_000,
        },
        hostCapabilities: [],
      });
      const response = await rpc(server, input, output, "detect", "detect", {});
      expect(response.error).toMatchObject({
        data: { domainCode: DomainCode.PERMISSION_DENIED },
      });
      expect(response.error.message).toContain("asset.write");
    } finally {
      await server.close();
    }
  });
});
