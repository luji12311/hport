import { createHash } from "node:crypto";

export function canonicalize(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    if (value instanceof Date) return value.toISOString();
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) sorted[key] = sortValue(source[key]);
    }
    return sorted;
  }
  return value;
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hashCanonical(value: unknown): string {
  return sha256(canonicalize(value));
}

export function computeStableTransferKey(input: {
  sourceInstanceId: string;
  sourceAccountId?: string;
  sourceHarnessId: string;
  sourceNativeId: string;
  targetInstanceId: string;
  targetAccountId?: string;
  targetProjectId?: string;
  targetPath?: string;
  mode: string;
  transformVersion: string;
}): string {
  const key: Array<string | null> = [
    input.sourceInstanceId,
    input.sourceAccountId ?? null,
    input.sourceHarnessId,
    input.sourceNativeId,
    input.targetInstanceId,
    input.targetAccountId ?? null,
    input.targetProjectId ?? "ungrouped",
    input.mode,
    input.transformVersion,
  ];
  if (input.targetPath) key.push(input.targetPath);
  return hashCanonical(key);
}

export function computePlanHash(input: {
  sourceRevisionHash?: string;
  sourceFingerprintStrategy?: string;
  targetBaselineHash?: string;
  policyHash?: string;
  conflictPolicy: string;
  transformerVersion: string;
  sourceMode?: "live" | "snapshot";
}): string {
  return hashCanonical({
    sourceRevisionHash: input.sourceRevisionHash ?? null,
    sourceFingerprintStrategy: input.sourceFingerprintStrategy ?? null,
    targetBaselineHash: input.targetBaselineHash ?? null,
    policyHash: input.policyHash ?? null,
    conflictPolicy: input.conflictPolicy,
    transformerVersion: input.transformerVersion,
    sourceMode: input.sourceMode ?? null,
  });
}
