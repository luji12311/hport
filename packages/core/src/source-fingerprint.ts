import { promises as fs } from "node:fs";
import { sha256, type IR, type SourceFingerprintStrategy } from "@harnessbridge/protocol";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";

export interface ResolvedSourceFingerprint {
  strategy: SourceFingerprintStrategy;
  value: string;
  sourcePath?: string;
  fileByteHash?: string;
}

export interface SourceFingerprintExpectation {
  strategy?: SourceFingerprintStrategy;
  value?: string;
}

const fileTargetPlugins = new Set([
  "com.harnessbridge.adapter.antigravity",
  "com.harnessbridge.adapter.claude-code",
  "com.harnessbridge.adapter.codex",
  "com.harnessbridge.adapter.dsh",
]);

const fileSourcePlugins = new Set([
  "com.harnessbridge.adapter.antigravity",
  "com.harnessbridge.adapter.claude-code",
  "com.harnessbridge.adapter.codex",
]);

export function isFileByteTargetPlugin(pluginId: string): boolean {
  return fileTargetPlugins.has(pluginId);
}

/**
 * Resolve one canonical source fingerprint while retaining a file-byte hash for
 * adapters that validate locator.filePath directly.
 */
export async function resolveSourceFingerprint(ir: IR, expectedValue?: string): Promise<ResolvedSourceFingerprint> {
  const source = ir.session.source;
  const declaredValue = source.fingerprint?.value ?? source.sourceRevision?.value;
  const value = expectedValue ?? declaredValue;
  if (!value) {
    throw new PluginError(DomainCode.INVALID_IR, "source fingerprint is required", {
      details: { pluginId: source.pluginId, nativeId: source.nativeId },
    });
  }

  const sourcePath = await findSourceFile(ir);
  const fileByteHash = sourcePath ? await hashFileIfExists(sourcePath) : undefined;
  const strategy = inferStrategy(ir, sourcePath);

  if (strategy === "file-byte" && fileByteHash) {
    if (expectedValue && expectedValue.toLowerCase() !== fileByteHash.toLowerCase()) {
      throw new PluginError(DomainCode.SOURCE_CHANGED, "source file changed after it was read", {
        details: { expected: expectedValue, actual: fileByteHash, sourcePath },
      });
    }
    return { strategy, value: fileByteHash, sourcePath, fileByteHash };
  }

  return { strategy, value, sourcePath, fileByteHash };
}

export async function assertSourceFingerprintUnchanged(
  ir: IR,
  expected?: SourceFingerprintExpectation,
): Promise<ResolvedSourceFingerprint> {
  const current = await resolveSourceFingerprint(ir);
  if (expected?.strategy && current.strategy !== expected.strategy) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "source fingerprint strategy changed", {
      details: { expected: expected.strategy, actual: current.strategy },
    });
  }
  if (expected?.value && current.value.toLowerCase() !== expected.value.toLowerCase()) {
    throw new PluginError(DomainCode.SOURCE_CHANGED, "source fingerprint changed after planning", {
      details: { expected: expected.value, actual: current.value, strategy: current.strategy },
    });
  }
  return current;
}

export function sourceFingerprintForTarget(fingerprint: ResolvedSourceFingerprint, targetPluginId: string): string {
  if (isFileByteTargetPlugin(targetPluginId) && fingerprint.fileByteHash) return fingerprint.fileByteHash;
  return fingerprint.value;
}

function inferStrategy(ir: IR, sourcePath?: string): SourceFingerprintStrategy {
  const source = ir.session.source;
  const explicit = source.fingerprint?.strategy;
  if (explicit === "file-byte" || explicit === "sqlite-content-snapshot" || explicit === "transcript-chunk-set") return explicit;

  if (source.pluginId === "com.harnessbridge.adapter.alma") return "sqlite-content-snapshot";
  if (source.pluginId === "com.harnessbridge.adapter.dsh") return "transcript-chunk-set";
  if (fileSourcePlugins.has(source.pluginId)) return "file-byte";

  if (source.sourceRevision?.strategy === "wal" || source.sourceRevision?.strategy === "composite") return "transcript-chunk-set";
  if (sourcePath) return "file-byte";
  if (source.locator.databasePath || source.locator.dbPath || ir.extensions?.nativeFormat === "alma-sqlite") return "sqlite-content-snapshot";
  return "transcript-chunk-set";
}

async function findSourceFile(ir: IR): Promise<string | undefined> {
  const locator = ir.session.source.locator;
  const direct = [locator.filePath, locator.path].find((value): value is string => typeof value === "string" && value.length > 0);
  if (direct) {
    try {
      return (await fs.stat(direct)).isFile() ? direct : undefined;
    } catch {
      return undefined;
    }
  }

  const root = ir.session.source.sourceRoot?.absolutePath;
  if (!root) return undefined;
  try {
    return (await fs.stat(root)).isFile() ? root : undefined;
  } catch {
    return undefined;
  }
}

async function hashFileIfExists(filePath: string): Promise<string | undefined> {
  try {
    return sha256(await fs.readFile(filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
