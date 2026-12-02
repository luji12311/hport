import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryAssetClient } from "@harnessbridge/plugin-sdk";
import { createHarnessBridge } from "../src/index.js";
import { createMockAdapter, mockManifest } from "../../adapters/mock/src/index.js";

describe("portable transfer package", () => {
  it("exports and imports a snapshot without reading the source adapter on the target", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-transfer-package-"));
    try {
      const packagePath = path.join(root, "mock-session.hcp");
      const sourceBridge = createHarnessBridge({ adapters: [createMockAdapter()] });
      const sourceIr = await sourceBridge.readSession(mockManifest.id, "mock-002");
      let exported;
      try {
        exported = await sourceBridge.exportPackage({
          refs: [{ pluginId: mockManifest.id, nativeId: "mock-002" }],
          outputPath: packagePath,
          includeAssets: true,
        });
      } finally {
        await sourceBridge.close();
      }
      expect(exported.format).toBe("harnessbridge.transfer-package");
      expect(exported.sessions).toHaveLength(1);
      expect(exported.files.length).toBeGreaterThanOrEqual(2);

      const targetAdapter = createMockAdapter();
      const targetPluginId = "com.harnessbridge.adapter.mock-target";
      targetAdapter.manifest = { ...targetAdapter.manifest, id: targetPluginId };
      const originalRead = targetAdapter.readSession.bind(targetAdapter);
      let sourceReads = 0;
      targetAdapter.readSession = async (ctx, ref) => {
        if (ref.nativeId === "mock-002") sourceReads += 1;
        return originalRead(ctx, ref);
      };
      const targetBridge = createHarnessBridge({ adapters: [targetAdapter] });
      try {
        const inspection = await targetBridge.inspectPackage(packagePath);
        expect(inspection.manifest.packageId).toBe(exported.packageId);
        expect(inspection.sessions[0]?.ir.session.title).toBe(sourceIr.session.title);

        const imported = await targetBridge.importPackage({
          packagePath,
          targetPluginId,
          targetPath: "D:/restored/workspace",
          wait: true,
        });
        expect(imported.sessions).toHaveLength(1);
        expect(imported.operations[0]?.state).toBe("COMPLETED");
        expect(sourceReads).toBe(0);

        const targetId = imported.sessions[0]?.targetNativeId;
        expect(targetId).toBeTruthy();
        const restored = await targetBridge.readSession({ pluginId: targetPluginId, nativeId: targetId! });
        expect(restored.entries.length).toBe(inspection.sessions[0]?.ir.entries.length);
        expect(restored.session.cwd?.absolutePath).toBe(path.resolve("D:/restored/workspace"));
      } finally {
        await targetBridge.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("packages inline asset bytes and re-registers them on import", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-transfer-package-assets-"));
    try {
      const sourceAdapter = createMockAdapter();
      const originalRead = sourceAdapter.readSession.bind(sourceAdapter);
      sourceAdapter.readSession = async (ctx, ref) => {
        const result = await originalRead(ctx, ref);
        if (ref.nativeId === "mock-002") {
          const bytes = Buffer.from("hello");
          const assetId = "mock-image-1";
          result.ir.assets.push({
            id: assetId,
            kind: "image",
            name: "hello.png",
            mediaType: "image/png",
            size: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            storage: { mode: "inline", inlineBase64: bytes.toString("base64") },
          });
          result.ir.entries.find((item) => item.role === "user")?.blocks.push({ type: "image", assetId });
        }
        return result;
      };
      const packagePath = path.join(root, "assets.hcp");
      const sourceBridge = createHarnessBridge({ adapters: [sourceAdapter] });
      let manifest;
      try {
        manifest = await sourceBridge.exportPackage({ refs: [{ pluginId: mockManifest.id, nativeId: "mock-002" }], outputPath: packagePath, includeAssets: true });
      } finally {
        await sourceBridge.close();
      }
      expect(manifest.sessions[0]?.assetCount).toBe(1);
      expect(manifest.files.some((file) => file.path.endsWith("/assets/mock-image-1"))).toBe(true);

      const targetAdapter = createMockAdapter();
      const targetPluginId = "com.harnessbridge.adapter.mock-asset-target";
      targetAdapter.manifest = { ...targetAdapter.manifest, id: targetPluginId };
      const assetClient = new MemoryAssetClient();
      const targetBridge = createHarnessBridge({ adapters: [targetAdapter], assetClient });
      try {
        const imported = await targetBridge.importPackage({ packagePath, targetPluginId, wait: true });
        expect(imported.operations[0]?.state).toBe("COMPLETED");
        expect(new TextDecoder().decode(await assetClient.get("mock-image-1"))).toBe("hello");
        const restored = await targetBridge.readSession({ pluginId: targetPluginId, nativeId: imported.sessions[0]?.targetNativeId! });
        expect(restored.assets[0]?.storage).toMatchObject({ mode: "reference", reference: { assetId: "mock-image-1" } });
      } finally {
        await targetBridge.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a package whose manifest lists a missing file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hb-transfer-package-invalid-"));
    try {
      const bridge = createHarnessBridge({ adapters: [createMockAdapter()] });
      try {
        const packagePath = path.join(root, "invalid.hcp");
        const manifest = await bridge.exportPackage({
          refs: [{ pluginId: mockManifest.id, nativeId: "mock-002" }],
          outputPath: packagePath,
        });
        manifest.files.push({ path: "missing.bin", size: 1, sha256: "0".repeat(64) });
        const { zipSync, strToU8, unzipSync } = await import("fflate");
        const files = unzipSync(await fs.readFile(packagePath));
        files["manifest.json"] = strToU8(`${JSON.stringify(manifest, null, 2)}\n`);
        await fs.writeFile(packagePath, zipSync(files));
        await expect(bridge.inspectPackage(packagePath)).rejects.toMatchObject({ domainCode: "INVALID_NATIVE_FORMAT" });
      } finally {
        await bridge.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
