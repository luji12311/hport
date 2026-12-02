import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256 } from "@harnessbridge/protocol";
import { mockSessions } from "../../adapters/mock/src/index.js";
import { resolveSourceFingerprint, sourceFingerprintForTarget } from "../src/source-fingerprint.js";

describe("source fingerprint strategies", () => {
  it("uses file bytes for file-backed sources", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hb-fingerprint-file-"));
    try {
      const filePath = path.join(root, "session.jsonl");
      const bytes = Buffer.from("file-byte-source\n");
      await writeFile(filePath, bytes);
      const ir = structuredClone(mockSessions[0]);
      ir.session.source.pluginId = "com.harnessbridge.adapter.claude-code";
      ir.session.source.locator = { filePath };
      ir.session.source.fingerprint = { algorithm: "sha256", value: sha256(bytes), strategy: "file-byte" };

      const fingerprint = await resolveSourceFingerprint(ir);
      expect(fingerprint).toMatchObject({
        strategy: "file-byte",
        value: sha256(bytes),
        fileByteHash: sha256(bytes),
      });
      expect(sourceFingerprintForTarget(fingerprint, "com.harnessbridge.adapter.codex")).toBe(sha256(bytes));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps Alma content snapshots canonical while deriving file bytes for file targets", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hb-fingerprint-sqlite-"));
    try {
      const filePath = path.join(root, "chat_threads.db");
      const bytes = Buffer.from("sqlite-container-bytes");
      await writeFile(filePath, bytes);
      const snapshot = sha256("thread-and-messages");
      const ir = structuredClone(mockSessions[0]);
      ir.session.source.pluginId = "com.harnessbridge.adapter.alma";
      ir.session.source.locator = { filePath };
      ir.session.source.fingerprint = { algorithm: "sha256", value: snapshot, strategy: "sqlite-content-snapshot" };

      const fingerprint = await resolveSourceFingerprint(ir);
      expect(fingerprint).toMatchObject({
        strategy: "sqlite-content-snapshot",
        value: snapshot,
        fileByteHash: sha256(bytes),
      });
      expect(sourceFingerprintForTarget(fingerprint, "com.harnessbridge.adapter.alma")).toBe(snapshot);
      expect(sourceFingerprintForTarget(fingerprint, "com.harnessbridge.adapter.claude-code")).toBe(sha256(bytes));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps transcript chunk-set fingerprints independent from container bytes", async () => {
    const chunkSet = sha256("chunk-a|chunk-b|chunk-c");
    const ir = structuredClone(mockSessions[0]);
    ir.session.source.pluginId = "com.harnessbridge.adapter.dsh";
    ir.session.source.locator = {};
    ir.session.source.fingerprint = { algorithm: "sha256", value: chunkSet, strategy: "transcript-chunk-set" };

    const fingerprint = await resolveSourceFingerprint(ir);
    expect(fingerprint).toMatchObject({ strategy: "transcript-chunk-set", value: chunkSet });
    expect(fingerprint.fileByteHash).toBeUndefined();
    expect(sourceFingerprintForTarget(fingerprint, "com.harnessbridge.adapter.claude-code")).toBe(chunkSet);
  });
});
