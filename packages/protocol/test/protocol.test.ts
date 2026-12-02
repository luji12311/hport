import { describe, expect, it } from "vitest";
import { IRSchema, ManifestSchema, WritePlanSchema, computePlanHash, computeStableTransferKey, canonicalize } from "../src/index.js";
import { mockManifest, mockSessions } from "../../adapters/mock/src/index.js";

describe("HCP-1 schemas", () => {
  it("validates the mock manifest and all eight IR fixtures", () => {
    expect(ManifestSchema.parse(mockManifest).id).toBe(mockManifest.id);
    expect(mockSessions).toHaveLength(8);
    for (const ir of mockSessions) expect(() => IRSchema.parse(ir)).not.toThrow();
  });

  it("rejects orphan tool results", () => {
    const ir = structuredClone(mockSessions[1]);
    ir.entries[2].blocks = [{ type: "tool_result", toolCallId: "missing", content: [], isError: false }];
    expect(IRSchema.safeParse(ir).success).toBe(false);
  });

  it("produces canonical hashes independent of object key order", () => {
    expect(canonicalize({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    const input = {
      sourceInstanceId: "source", sourceHarnessId: "mock", sourceNativeId: "one",
      targetInstanceId: "target", mode: "native", transformVersion: "hcp-1",
    };
    expect(computeStableTransferKey(input)).toBe(computeStableTransferKey({ ...input }));
    expect(computePlanHash({ conflictPolicy: "skip", transformerVersion: "hcp-1" })).toMatch(/^[a-f0-9]{64}$/);
  });

  it("accepts explicit source fingerprint strategies on IR and write plans", () => {
    for (const strategy of ["file-byte", "sqlite-content-snapshot", "transcript-chunk-set"] as const) {
      const ir = structuredClone(mockSessions[0]);
      ir.session.source.sourceRevision = {
        algorithm: "sha256",
        value: "b".repeat(64),
        strategy,
        computedAt: "2026-11-30T00:00:00.000Z",
      };
      ir.session.source.fingerprint = { algorithm: "sha256", value: "b".repeat(64), strategy };
      expect(IRSchema.parse(ir).session.source.sourceRevision?.strategy).toBe(strategy);

      const plan = WritePlanSchema.parse({
        id: "plan-1",
        mode: "native",
        source: { pluginId: mockManifest.id, nativeId: "mock-001" },
        target: { pluginId: mockManifest.id },
        losses: [],
        requiredCapabilities: ["write"],
        assetRequirements: [],
        sourceFingerprint: { strategy, value: "b".repeat(64) },
      });
      expect(plan.sourceFingerprint?.strategy).toBe(strategy);
    }
  });

  it("includes the source fingerprint strategy in plan hashes", () => {
    const base = { sourceRevisionHash: "c".repeat(64), conflictPolicy: "skip", transformerVersion: "hcp-1" };
    expect(computePlanHash({ ...base, sourceFingerprintStrategy: "file-byte" }))
      .not.toBe(computePlanHash({ ...base, sourceFingerprintStrategy: "sqlite-content-snapshot" }));
  });
});
