import { randomUUID } from "node:crypto";
import type {
  AdapterManifest,
  HarnessDetection,
  IR,
  PlanWriteInput,
  ReadSessionResult,
  ResumePlan,
  SessionPage,
  SessionQuery,
  SessionRef,
  VerificationReport,
  WriteOperation,
  WritePlan,
  WriteResult,
} from "@harnessbridge/plugin-sdk";
import type { HarnessAdapter, PluginContext } from "@harnessbridge/plugin-sdk";

const manifest: AdapterManifest = {
  schemaVersion: 1,
  id: "com.harnessbridge.desktop.redacted-source",
  version: "0.1.0",
  apiVersion: "1.0",
  irVersions: ["1.0"],
  name: { "zh-CN": "脱敏迁移源", en: "Redacted migration source" },
  description: {
    "zh-CN": "HarnessBridge 桌面端临时只读源，用于在写入前应用敏感信息脱敏",
    en: "Desktop-local read-only source used to apply sensitive-data redaction before writes",
  },
  publisher: { id: "harnessbridge", name: "HarnessBridge" },
  entrypoints: {
    windows: ["node", "desktop-redacted-source.js"],
    linux: ["node", "desktop-redacted-source.js"],
    macos: ["node", "desktop-redacted-source.js"],
  },
  transport: "stdio-jsonrpc",
  capabilities: ["discover", "read", "source_fingerprint"],
  permissions: ["session.discover", "session.read"],
  limits: {
    maxRpcFrameBytes: 8 * 1024 * 1024,
    maxSessionBytes: 64 * 1024 * 1024,
    maxAssetBytes: 16 * 1024 * 1024,
    maxAssetsPerSession: 100,
    maxEntriesPerRead: 10_000,
    operationTimeoutMs: 30_000,
    maxConcurrentOperations: 16,
  },
  compatibility: { core: ">=0.1.0", harnessVersions: [">=1.0.0"] },
  handoff: { markdown: false, prompt: false, referenceFile: false, maxInlineBytes: 0 },
};

export class RedactedSourceAdapter implements HarnessAdapter {
  readonly manifest = manifest;
  private readonly sessions = new Map<string, IR>();

  put(ir: IR): SessionRef {
    const nativeId = `redacted-${randomUUID()}`;
    this.sessions.set(nativeId, structuredClone(ir));
    return { pluginId: manifest.id, nativeId };
  }

  async detect(_ctx: PluginContext): Promise<HarnessDetection> {
    return {
      installed: true,
      healthy: true,
      harnessId: manifest.id,
      storageRoots: [],
      limitations: ["Desktop-local redacted source"],
    };
  }

  async listSessions(_ctx: PluginContext, _query?: SessionQuery): Promise<SessionPage> {
    return { sessions: [], nextCursor: null, total: 0 };
  }

  async readSession(_ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    const ir = ref.nativeId ? this.sessions.get(ref.nativeId) : undefined;
    if (!ir) throw new Error(`脱敏源会话不存在: ${ref.nativeId ?? "missing native id"}`);
    return { ir: structuredClone(ir) };
  }

  async planWrite(_ctx: PluginContext, _input: PlanWriteInput): Promise<WritePlan> {
    throw new Error("脱敏源适配器只支持读取");
  }

  async beginWrite(_ctx: PluginContext, _plan: WritePlan, _options: Parameters<HarnessAdapter["beginWrite"]>[2]): Promise<WriteOperation> {
    throw new Error("脱敏源适配器只支持读取");
  }

  async commitWrite(_ctx: PluginContext, _operation: WriteOperation, _options?: Parameters<HarnessAdapter["commitWrite"]>[2]): Promise<WriteResult> {
    throw new Error("脱敏源适配器只支持读取");
  }

  async verifySession(_ctx: PluginContext, _ref: SessionRef, _expected?: { planHash?: string; sourceRevisionHash?: string }): Promise<VerificationReport> {
    throw new Error("脱敏源适配器只支持读取");
  }

  async resumePlan(_ctx: PluginContext, _ref: SessionRef, _options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean }): Promise<ResumePlan> {
    throw new Error("脱敏源适配器只支持读取");
  }
}
