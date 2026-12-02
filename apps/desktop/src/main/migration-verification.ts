import type { IR, OperationState } from "@harnessbridge/protocol";
import type {
  MigrationItemResult,
  MigrationRecord,
  MigrationStatus,
  MigrationVerificationCheck,
  MigrationVerificationLevel,
  RuntimeMode,
  SensitiveInfoMatch,
} from "../shared/types";

export const verificationLevels: MigrationVerificationLevel[] = [
  "WRITTEN",
  "LISTED",
  "OPENABLE",
  "RESUMABLE",
];

export function verificationRank(level: MigrationVerificationLevel | undefined): number {
  return level ? verificationLevels.indexOf(level) : -1;
}

export function highestVerificationLevel(
  checks: MigrationVerificationCheck[] | undefined,
): MigrationVerificationLevel | undefined {
  let highest: MigrationVerificationLevel | undefined;
  for (const check of checks ?? []) {
    if (check.ok && verificationRank(check.level) > verificationRank(highest)) {
      highest = check.level;
    }
  }
  return highest;
}

export function lowestVerificationLevel(
  levels: Array<MigrationVerificationLevel | undefined>,
): MigrationVerificationLevel | undefined {
  const present = levels.filter((level): level is MigrationVerificationLevel => Boolean(level));
  if (present.length === 0) return undefined;
  return present.reduce((lowest, level) =>
    verificationRank(level) < verificationRank(lowest) ? level : lowest,
  );
}

export function statusFromOperationState(state: OperationState): MigrationStatus {
  if (state === "COMPLETED" || state === "ALREADY_CURRENT") return "success";
  if (state === "ROLLED_BACK") return "rolled_back";
  if (state === "FAILED" || state === "COMMIT_UNKNOWN" || state === "CANCELLED") return "failed";
  return "running";
}

function stringifyErrorValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function formatMigrationError(error: unknown): string {
  if (error === undefined || error === null) return "";
  if (error instanceof Error) {
    const structured = error as Error & {
      code?: unknown;
      details?: unknown;
      cause?: unknown;
    };
    const parts = [error.message];
    if (structured.code !== undefined) parts.push(`code=${stringifyErrorValue(structured.code)}`);
    if (structured.details !== undefined) parts.push(`details=${stringifyErrorValue(structured.details)}`);
    if (structured.cause !== undefined) parts.push(`cause=${formatMigrationError(structured.cause)}`);
    return parts.join(" | ");
  }
  if (typeof error === "object") {
    const structured = error as {
      message?: unknown;
      code?: unknown;
      details?: unknown;
      cause?: unknown;
    };
    if (structured.message !== undefined) {
      const parts = [stringifyErrorValue(structured.message)];
      if (structured.code !== undefined) parts.push(`code=${stringifyErrorValue(structured.code)}`);
      if (structured.details !== undefined) parts.push(`details=${stringifyErrorValue(structured.details)}`);
      if (structured.cause !== undefined) parts.push(`cause=${formatMigrationError(structured.cause)}`);
      return parts.join(" | ");
    }
  }
  return stringifyErrorValue(error);
}

export function formatOperationError(operation: {
  error?: { message?: string; code?: string; details?: Record<string, unknown> };
}): string | undefined {
  return operation.error ? formatMigrationError(operation.error) : undefined;
}

export function hasCommittedWrite(operation: {
  state: OperationState;
  target?: unknown;
  commitResult?: unknown;
  result?: unknown;
}): boolean {
  if (!operation.target) return false;
  if (["COMMITTED", "VERIFYING", "COMPLETED", "ALREADY_CURRENT", "RESUMABLE"].includes(operation.state)) {
    return true;
  }
  const committedResult = [operation.commitResult, operation.result].some((value) => {
    if (!value || typeof value !== "object" || !("state" in value)) return false;
    const state = (value as { state?: unknown }).state;
    return state === "COMMITTED" || state === "ALREADY_CURRENT";
  });
  return committedResult;
}

export function migrationFailureSummary(items: MigrationItemResult[]): string | undefined {
  const failures = items
    .filter((item) => item.status === "failed")
    .map((item) => `${item.conversationId}: ${item.error || "未提供错误详情"}`);
  if (failures.length === 0) return undefined;
  return `迁移失败根因：${[...new Set(failures)].join("；")}`;
}

export function conversationIdFromOperation(operation: {
  plan: { source: { pluginId: string; nativeId?: string } };
}): string {
  const { pluginId, nativeId } = operation.plan.source;
  return nativeId ? `${pluginId}:${nativeId}` : "";
}

export function normalizeMigrationRecord(
  record: MigrationRecord,
  runtimeMode: RuntimeMode,
): MigrationRecord {
  const conversationIds = Array.isArray(record.conversationIds) ? record.conversationIds : [];
  const items = Array.isArray(record.items)
    ? record.items
    : conversationIds.map((conversationId) => ({
        conversationId,
        status: record.status === "success"
          ? "success"
          : record.status === "rolled_back"
            ? "rolled_back"
            : record.status === "failed" || record.status === "partial"
              ? "failed"
              : "pending",
      })) satisfies MigrationItemResult[];
  return {
    ...record,
    runtimeMode: record.runtimeMode ?? runtimeMode,
    conversationIds,
    items,
    operationIds: Array.isArray(record.operationIds) ? record.operationIds : [],
    failedConversationIds: Array.isArray(record.failedConversationIds)
      ? record.failedConversationIds
      : items.filter((item) => item.status === "failed").map((item) => item.conversationId),
  };
}

type SensitiveKind = SensitiveInfoMatch["kind"];

interface SensitivePattern {
  kind: SensitiveKind;
  regex: RegExp;
  redact: (match: string) => string;
}

const maskSecret = (value: string): string => {
  if (value.length <= 8) return "***";
  return `${value.slice(0, 3)}…${value.slice(-3)}`;
};

const sensitivePatterns: SensitivePattern[] = [
  {
    kind: "private_key",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    redact: () => "-----BEGIN PRIVATE KEY----- [REDACTED]",
  },
  {
    kind: "api_key",
    regex: /\b(?:sk|pk|rk)_[A-Za-z0-9_-]{16,}\b|\bAKIA[0-9A-Z]{16}\b/g,
    redact: (match) => maskSecret(match),
  },
  {
    kind: "token",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g,
    redact: (match) => maskSecret(match),
  },
  {
    kind: "password",
    regex: /\b(password|passwd|pwd)\s*([:=])\s*([^\s,;]{4,})/gi,
    redact: (match) => match.replace(/([:=])\s*[^\s,;]{4,}$/i, "$1 [REDACTED]"),
  },
  {
    kind: "internal_url",
    regex: /\bhttps?:\/\/(?:localhost|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?(?:[^\s]*)?/gi,
    redact: (match) => {
      try {
        const url = new URL(match);
        return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}/[REDACTED]`;
      } catch {
        return "[REDACTED_INTERNAL_URL]";
      }
    },
  },
];

export function scanSensitiveText(text: string): Array<{
  kind: SensitiveKind;
  count: number;
  redactedSamples: string[];
}> {
  const results: Array<{ kind: SensitiveKind; count: number; redactedSamples: string[] }> = [];
  for (const pattern of sensitivePatterns) {
    const matches = Array.from(text.matchAll(pattern.regex));
    if (matches.length === 0) continue;
    results.push({
      kind: pattern.kind,
      count: matches.length,
      redactedSamples: matches.slice(0, 3).map((match) => pattern.redact(match[0])),
    });
  }
  return results;
}

export function scanSensitiveIr(ir: IR): Array<{
  kind: SensitiveKind;
  count: number;
  redactedSamples: string[];
}> {
  const texts: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      texts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value && typeof value === "object") {
      Object.values(value as Record<string, unknown>).forEach(visit);
    }
  };
  visit(ir);
  return scanSensitiveText(texts.join("\n"));
}

export function redactSensitiveText(text: string): { text: string; redactedCount: number } {
  let redactedCount = 0;
  let next = text;
  for (const pattern of sensitivePatterns) {
    next = next.replace(pattern.regex, (match) => {
      redactedCount += 1;
      return pattern.redact(match);
    });
  }
  return { text: next, redactedCount };
}

export function redactSensitiveIr(ir: IR): { ir: IR; redactedCount: number } {
  let redactedCount = 0;
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      const redacted = redactSensitiveText(value);
      redactedCount += redacted.redactedCount;
      return redacted.text;
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, visit(child)]),
      );
    }
    return value;
  };
  return { ir: visit(structuredClone(ir)) as IR, redactedCount };
}
