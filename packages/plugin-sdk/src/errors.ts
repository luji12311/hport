import type { Degradation, JsonRpcError } from "@harnessbridge/protocol";

export const DomainCode = {
  CAPABILITY_UNAVAILABLE: "CAPABILITY_UNAVAILABLE",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  VERSION_INCOMPATIBLE: "VERSION_INCOMPATIBLE",
  SOURCE_NOT_FOUND: "SOURCE_NOT_FOUND",
  SOURCE_CHANGED: "SOURCE_CHANGED",
  INVALID_NATIVE_FORMAT: "INVALID_NATIVE_FORMAT",
  TARGET_WRITE_CONFLICT: "TARGET_WRITE_CONFLICT",
  VERIFICATION_FAILED: "VERIFICATION_FAILED",
  ASSET_MISSING: "ASSET_MISSING",
  ASSET_CORRUPT: "ASSET_CORRUPT",
  OFFSET_MISMATCH: "OFFSET_MISMATCH",
  OPERATION_CANCELLED: "OPERATION_CANCELLED",
  TIMEOUT: "TIMEOUT",
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  PLUGIN_CRASHED: "PLUGIN_CRASHED",
  UNSUPPORTED_FEATURE: "UNSUPPORTED_FEATURE",
  ROLLBACK_NOT_SAFE: "ROLLBACK_NOT_SAFE",
  INVALID_IR: "INVALID_IR",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type DomainCode = (typeof DomainCode)[keyof typeof DomainCode];

export const DomainRpcCodes: Record<DomainCode, number> = {
  CAPABILITY_UNAVAILABLE: -32001,
  PERMISSION_DENIED: -32002,
  VERSION_INCOMPATIBLE: -32003,
  SOURCE_NOT_FOUND: -32004,
  SOURCE_CHANGED: -32005,
  INVALID_NATIVE_FORMAT: -32006,
  TARGET_WRITE_CONFLICT: -32007,
  VERIFICATION_FAILED: -32008,
  ASSET_MISSING: -32009,
  ASSET_CORRUPT: -32010,
  OFFSET_MISMATCH: -32011,
  OPERATION_CANCELLED: -32012,
  TIMEOUT: -32013,
  QUOTA_EXCEEDED: -32014,
  PLUGIN_CRASHED: -32015,
  UNSUPPORTED_FEATURE: -32016,
  ROLLBACK_NOT_SAFE: -32017,
  INVALID_IR: -32018,
  INTERNAL_ERROR: -32603,
};

export interface PluginErrorOptions {
  code?: number;
  retryable?: boolean;
  details?: Record<string, unknown>;
  degradations?: Degradation[];
  traceId?: string;
  cause?: unknown;
}

export class PluginError extends Error {
  readonly domainCode: DomainCode;
  readonly code: number;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  readonly degradations?: Degradation[];
  readonly traceId: string;

  constructor(domainCode: DomainCode, message: string, options: PluginErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "PluginError";
    this.domainCode = domainCode;
    this.code = options.code ?? DomainRpcCodes[domainCode];
    this.retryable = options.retryable ?? false;
    this.details = options.details;
    this.degradations = options.degradations;
    this.traceId = options.traceId ?? crypto.randomUUID();
  }

  toRpcError(): JsonRpcError {
    return {
      code: this.code,
      message: this.message,
      data: {
        domainCode: this.domainCode,
        retryable: this.retryable,
        details: this.details,
        degradations: this.degradations,
        traceId: this.traceId,
      },
    };
  }
}

export function normalizePluginError(error: unknown): PluginError {
  if (error instanceof PluginError) return error;
  if (error instanceof Error) {
    const source = error as Error & { code?: unknown; domainCode?: unknown; details?: Record<string, unknown>; retryable?: unknown };
    const domainCode = typeof source.domainCode === "string" && Object.values(DomainCode).includes(source.domainCode as DomainCode)
      ? source.domainCode as DomainCode
      : typeof source.code === "string" && Object.values(DomainCode).includes(source.code as DomainCode)
        ? source.code as DomainCode
        : undefined;
    if (domainCode) {
      return new PluginError(domainCode, error.message, {
        cause: error,
        details: source.details,
        retryable: source.retryable === true,
      });
    }
    return new PluginError(DomainCode.INTERNAL_ERROR, error.message, { cause: error });
  }
  return new PluginError(DomainCode.INTERNAL_ERROR, String(error));
}

export function rpcError(code: number, message: string, domainCode: DomainCode = DomainCode.INTERNAL_ERROR): JsonRpcError {
  return new PluginError(domainCode, message, { code }).toRpcError();
}
