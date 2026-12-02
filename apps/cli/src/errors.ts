import type { JsonObject } from "./types.js";

export const EXIT_CODES = {
  OK: 0,
  INVALID_ARGUMENT: 2,
  PERMISSION_DENIED: 3,
  VERSION_INCOMPATIBLE: 4,
  SOURCE_CHANGED: 5,
  VERIFICATION_FAILED: 6,
  TARGET_WRITE_CONFLICT: 7,
  OPERATION_CANCELLED: 8,
  INTERNAL_ERROR: 10,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export class HcpError extends Error {
  readonly domainCode: string;
  readonly exitCode: ExitCode;
  readonly details?: JsonObject;
  readonly retryable: boolean;

  constructor(
    domainCode: string,
    message: string,
    options: {
      exitCode?: ExitCode;
      details?: JsonObject;
      retryable?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "HcpError";
    this.domainCode = domainCode;
    this.exitCode = options.exitCode ?? exitCodeForDomain(domainCode);
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }
}

export function exitCodeForDomain(domainCode: string): ExitCode {
  switch (domainCode) {
    case "CONFIRMATION_REQUIRED":
    case "INVALID_ARGUMENT":
    case "PLUGIN_NOT_FOUND":
    case "SESSION_NOT_FOUND":
    case "OPERATION_NOT_FOUND":
    case "CAPABILITY_UNAVAILABLE":
    case "SOURCE_NOT_FOUND":
    case "UNSUPPORTED_FEATURE":
      return EXIT_CODES.INVALID_ARGUMENT;
    case "PERMISSION_DENIED":
      return EXIT_CODES.PERMISSION_DENIED;
    case "VERSION_INCOMPATIBLE":
      return EXIT_CODES.VERSION_INCOMPATIBLE;
    case "SOURCE_CHANGED":
      return EXIT_CODES.SOURCE_CHANGED;
    case "VERIFICATION_FAILED":
    case "INVALID_NATIVE_FORMAT":
    case "INVALID_IR":
    case "ASSET_MISSING":
    case "ASSET_CORRUPT":
    case "OFFSET_MISMATCH":
    case "PLAN_HASH_MISMATCH":
    case "ROLLBACK_NOT_SAFE":
      return EXIT_CODES.VERIFICATION_FAILED;
    case "TARGET_WRITE_CONFLICT":
      return EXIT_CODES.TARGET_WRITE_CONFLICT;
    case "OPERATION_CANCELLED":
      return EXIT_CODES.OPERATION_CANCELLED;
    default:
      return EXIT_CODES.INTERNAL_ERROR;
  }
}

function domainCodeFromUnknown(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as JsonObject;
  if (typeof value.domainCode === "string") return value.domainCode;
  if (value.data && typeof value.data === "object") {
    const data = value.data as JsonObject;
    if (typeof data.domainCode === "string") return data.domainCode;
  }
  if (typeof value.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(value.code)) {
    return value.code;
  }
  return undefined;
}

export function asHcpError(error: unknown): HcpError {
  if (error instanceof HcpError) return error;
  const domainCode = domainCodeFromUnknown(error);
  if (domainCode) {
    const value = error as JsonObject;
    const data = value.data && typeof value.data === "object" ? (value.data as JsonObject) : undefined;
    return new HcpError(domainCode, typeof value.message === "string" ? value.message : domainCode, {
      details: (value.details as JsonObject | undefined) ?? (data?.details as JsonObject | undefined),
      retryable: typeof value.retryable === "boolean" ? value.retryable : Boolean(data?.retryable),
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new HcpError("INTERNAL_ERROR", message, { cause: error });
}

export function errorPayload(error: HcpError): JsonObject {
  return {
    error: {
      domainCode: error.domainCode,
      message: error.message,
      retryable: error.retryable,
      ...(error.details === undefined ? {} : { details: error.details }),
    },
    exitCode: error.exitCode,
  };
}
