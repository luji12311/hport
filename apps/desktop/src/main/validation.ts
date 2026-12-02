import type {
  AppSettings,
  ListConversationsOptions,
  MigrationOptions,
  MigrationRequest,
} from "../shared/types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fail(message: string): never {
  throw new Error(message);
}

export function validateString(
  value: unknown,
  field: string,
  allowEmpty = false,
): asserts value is string {
  if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0)) {
    fail(`${field} 必须是${allowEmpty ? "" : "非空"}字符串`);
  }
}

export function validateBoolean(value: unknown, field: string): asserts value is boolean {
  if (typeof value !== "boolean") fail(`${field} 必须是布尔值`);
}

export function validateInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): asserts value is number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    fail(`${field} 必须是 ${minimum} 到 ${maximum} 之间的整数`);
  }
}

export function validateOneOf<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): asserts value is T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(`${field} 的值无效`);
  }
}

export function validateOptionalString(
  value: unknown,
  field: string,
): asserts value is string | undefined {
  if (value !== undefined) validateString(value, field, true);
}

export function validateListOptions(value: unknown): ListConversationsOptions {
  if (value === undefined) return {};
  if (!isRecord(value)) fail("对话查询参数无效");

  const sourceId = value.sourceId;
  const query = value.query;
  const projectId = value.projectId;
  validateOptionalString(sourceId, "sourceId");
  validateOptionalString(query, "query");
  validateOptionalString(projectId, "projectId");
  if (value.lifecycle !== undefined) validateOneOf(value.lifecycle, "lifecycle", ["active", "archived", "deleted", "all"] as const);

  return { sourceId, query, projectId, lifecycle: value.lifecycle as ListConversationsOptions["lifecycle"] };
}

const validateMigrationOptions = (value: unknown): MigrationOptions => {
  if (!isRecord(value)) fail("迁移选项无效");
  validateOneOf(value.duplicatePolicy, "duplicatePolicy", ["copy", "skip", "overwrite"] as const);
  validateBoolean(value.backup, "backup");
  validateOneOf(value.sensitiveInfo, "sensitiveInfo", ["prompt", "redact", "stop"] as const);
  if (value.sensitiveInfoConfirmed !== undefined) {
    validateBoolean(value.sensitiveInfoConfirmed, "sensitiveInfoConfirmed");
  }
  validateInteger(value.concurrency, "concurrency", 1, 16);
  validateOneOf(value.failurePolicy, "failurePolicy", ["pause", "continue"] as const);
  if (value.targetMode !== undefined) {
    validateOneOf(value.targetMode, "targetMode", ["reuse-source-project", "choose-existing", "custom-path"] as const);
  }
  validateOptionalString(value.targetProjectId, "targetProjectId");
  validateOptionalString(value.targetPath, "targetPath");

  return {
    duplicatePolicy: value.duplicatePolicy,
    backup: value.backup,
    sensitiveInfo: value.sensitiveInfo,
    sensitiveInfoConfirmed: value.sensitiveInfoConfirmed,
    concurrency: value.concurrency,
    failurePolicy: value.failurePolicy,
    targetMode: value.targetMode as MigrationOptions["targetMode"],
    targetProjectId: value.targetProjectId,
    targetPath: value.targetPath,
  };
};

export function validateMigrationRequest(value: unknown): MigrationRequest {
  if (!isRecord(value)) fail("迁移请求无效");
  validateString(value.sourceId, "sourceId");
  validateString(value.targetId, "targetId");
  const targetMode = value.targetMode ?? "reuse-source-project";
  validateOneOf(targetMode, "targetMode", ["reuse-source-project", "choose-existing", "custom-path"] as const);
  validateOptionalString(value.targetProjectId, "targetProjectId");
  validateOptionalString(value.targetPath, "targetPath");
  if (!Array.isArray(value.conversationIds)) fail("conversationIds 必须是数组");
  for (const id of value.conversationIds) validateString(id, "conversationIds[]");

  return {
    sourceId: value.sourceId,
    targetId: value.targetId,
    conversationIds: [...value.conversationIds],
    targetMode,
    targetProjectId: value.targetProjectId,
    targetPath: value.targetPath,
    options: validateMigrationOptions(value.options),
  };
}

function validateToolStyles(value: unknown): AppSettings["toolStyles"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) fail("toolStyles 必须是对象");
  const styles: NonNullable<AppSettings["toolStyles"]> = {};
  for (const [toolId, rawStyle] of Object.entries(value)) {
    if (!isRecord(rawStyle)) fail(`toolStyles.${toolId} 必须是对象`);
    const shortName = rawStyle.shortName;
    const color = rawStyle.color;
    const icon = rawStyle.icon;
    if (shortName !== undefined) validateString(shortName, `toolStyles.${toolId}.shortName`, true);
    if (color !== undefined) {
      validateString(color, `toolStyles.${toolId}.color`);
      if (!/^#[0-9a-f]{6}$/i.test(color)) fail(`toolStyles.${toolId}.color 必须是十六进制颜色`);
    }
    if (icon !== undefined) validateString(icon, `toolStyles.${toolId}.icon`, true);
    styles[toolId] = {
      shortName: shortName as string | undefined,
      color: (color as string | undefined)?.toLowerCase(),
      icon: icon as string | undefined,
    };
  }
  return styles;
}

export function validateSettings(value: unknown): AppSettings {
  if (!isRecord(value)) fail("设置无效");
  validateOneOf(value.theme, "theme", ["dark", "light"] as const);
  const accentColor =
    typeof value.accentColor === "string" && /^#[0-9a-f]{6}$/i.test(value.accentColor)
      ? value.accentColor.toLowerCase()
      : "#3ec6f0";
  validateOneOf(value.mode, "mode", ["mass", "pro"] as const);
  validateBoolean(value.autoScan, "autoScan");
  validateBoolean(value.autoBackup, "autoBackup");
  validateBoolean(value.notifications, "notifications");
  validateOneOf(value.sensitiveInfo, "sensitiveInfo", ["prompt", "redact", "stop"] as const);
  validateBoolean(value.diagnosticsEnabled, "diagnosticsEnabled");
  validateString(value.defaultSourceId, "defaultSourceId");
  validateString(value.defaultTargetId, "defaultTargetId");
  validateBoolean(value.reduceMotion, "reduceMotion");
  validateInteger(value.concurrency, "concurrency", 1, 16);
  validateOneOf(value.logLevel, "logLevel", ["error", "warn", "info", "debug"] as const);
  validateString(value.dataPath, "dataPath");

  return {
    theme: value.theme,
    accentColor,
    mode: value.mode,
    autoScan: value.autoScan,
    autoBackup: value.autoBackup,
    notifications: value.notifications,
    sensitiveInfo: value.sensitiveInfo,
    diagnosticsEnabled: value.diagnosticsEnabled,
    defaultSourceId: value.defaultSourceId,
    defaultTargetId: value.defaultTargetId,
    reduceMotion: value.reduceMotion,
    concurrency: value.concurrency,
    logLevel: value.logLevel,
    dataPath: value.dataPath,
    toolStyles: validateToolStyles(value.toolStyles),
  };
}
