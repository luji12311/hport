import { z } from "zod";
import { Sha256Schema, TimestampSchema } from "./manifest.js";

export const PathNamespaceSchema = z.enum(["windows", "wsl", "unc", "posix", "unknown"]);

export const PathRefSchema = z.object({
  namespace: PathNamespaceSchema,
  distro: z.string().min(1).optional(),
  absolutePath: z.string().min(1),
  original: z.string().min(1),
  normalized: z.string().min(1).optional(),
  realPath: z.string().min(1).optional(),
  exists: z.boolean().optional(),
  resolution: z.enum(["native", "normalized", "realpath", "mapped", "external", "missing"]).optional(),
  mappingId: z.string().min(1).optional(),
});

export const SourceFingerprintStrategySchema = z.enum([
  "file-byte",
  "sqlite-content-snapshot",
  "transcript-chunk-set",
  "stat",
  "content",
  "wal",
  "composite",
]);

export const SourceRevisionSchema = z.object({
  algorithm: z.literal("sha256"),
  value: Sha256Schema,
  strategy: SourceFingerprintStrategySchema,
  size: z.number().int().nonnegative().optional(),
  mtime: z.number().nonnegative().optional(),
  cursor: z.string().optional(),
  eventCount: z.number().int().nonnegative().optional(),
  walSignature: z.string().optional(),
  snapshotId: z.string().optional(),
  computedAt: TimestampSchema,
});

export const FingerprintSchema = z.object({
  algorithm: z.literal("sha256"),
  value: Sha256Schema,
  strategy: SourceFingerprintStrategySchema.optional(),
});

export const SourceFingerprintSchema = z.object({
  strategy: SourceFingerprintStrategySchema,
  value: Sha256Schema,
});

export const ProjectRefSchema = z.object({
  stableProjectKey: z.string().min(1),
  sourceInstanceId: z.string().min(1),
  accountId: z.string().optional(),
  projectId: z.string().optional(),
  name: z.string().optional(),
  rootPath: PathRefSchema.optional(),
  observedPaths: z.array(PathRefSchema),
  status: z.enum(["active", "missing", "archived", "deleted"]).optional(),
  confidence: z.number().min(0).max(1).optional(),
  matchEvidence: z.array(z.string()).optional(),
});

export const IRSessionSchema = z.object({
  id: z.string().min(1),
  source: z.object({
    sourceInstanceId: z.string().min(1),
    pluginId: z.string().min(1),
    pluginVersion: z.string().min(1),
    harnessId: z.string().min(1),
    nativeId: z.string().min(1),
    nativeVersion: z.string().optional(),
    accountId: z.string().optional(),
    locator: z.record(z.string(), z.unknown()),
    locatorAliases: z.array(z.record(z.string(), z.unknown())).optional(),
    sourceRoot: PathRefSchema.optional(),
    pathNamespace: PathNamespaceSchema.optional(),
    sourceRevision: SourceRevisionSchema.optional(),
    fingerprint: FingerprintSchema.optional(),
  }),
  title: z.string().optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema.optional(),
  sessionKind: z.enum(["main", "fork", "subagent"]).optional(),
  sessionMode: z.enum(["chat", "project"]).optional(),
  lifecycle: z.enum(["active", "archived", "deleted"]).optional(),
  sourcePresence: z.enum(["present", "missing", "tombstoned"]).optional(),
  cwd: PathRefSchema.optional(),
  cwdHistory: z.array(PathRefSchema).optional(),
  projectRef: ProjectRefSchema.optional(),
  model: z.string().optional(),
  lineage: z
    .object({
      parentSessionId: z.string().optional(),
      parentPluginId: z.string().optional(),
      relation: z.enum(["fork", "continue", "spawn", "import"]),
      branchId: z.string().optional(),
    })
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const UsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export const TextContentBlockSchema = z.object({ type: z.literal("text"), text: z.string() });
export const ImageContentBlockSchema = z.object({
  type: z.literal("image"),
  assetId: z.string().min(1),
  name: z.string().optional(),
  altText: z.string().optional(),
});
export const UnknownContentBlockSchema = z.object({
  type: z.literal("unknown"),
  originalType: z.string().min(1),
  data: z.unknown(),
});

export const ContentBlockSchema = z.discriminatedUnion("type", [
  TextContentBlockSchema,
  ImageContentBlockSchema,
  UnknownContentBlockSchema,
]);

export const BlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("reasoning"),
    text: z.string().optional(),
    encrypted: z.string().optional(),
    signature: z.string().optional(),
    visibility: z.enum(["plaintext", "opaque", "redacted"]),
  }),
  z.object({ type: z.literal("tool_call"), id: z.string().min(1), name: z.string().min(1), arguments: z.unknown() }),
  z.object({
    type: z.literal("tool_result"),
    toolCallId: z.string().min(1),
    content: z.array(ContentBlockSchema),
    isError: z.boolean(),
  }),
  z.object({ type: z.literal("image"), assetId: z.string().min(1), name: z.string().optional(), altText: z.string().optional() }),
  z.object({
    type: z.literal("artifact"),
    assetId: z.string().min(1),
    name: z.string().optional(),
    role: z.enum(["attachment", "output", "input", "intermediate"]).optional(),
  }),
  UnknownContentBlockSchema,
]);

export const IREntrySchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  role: z.enum(["user", "assistant", "system"]),
  blocks: z.array(BlockSchema),
  createdAt: TimestampSchema.optional(),
  model: z.string().optional(),
  stopReason: z.string().optional(),
  usage: UsageSchema.optional(),
  source: z.object({ eventId: z.string().optional(), sequence: z.number().int().optional(), nativeType: z.string().optional() }).optional(),
  visibility: z.enum(["model", "user", "internal"]).optional(),
  shadowedByCheckpointId: z.string().optional(),
});

export const AssetSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["image", "artifact", "file", "attachment"]),
  name: z.string().min(1),
  mediaType: z.string().min(1),
  size: z.number().int().nonnegative(),
  sha256: Sha256Schema,
  storage: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("reference"), reference: z.object({ assetId: z.string().min(1), gatewayId: z.string().optional() }) }),
    z.object({ mode: z.literal("inline"), inlineBase64: z.string() }),
    z.object({ mode: z.literal("missing"), missingReason: z.string().min(1) }),
  ]),
});

export const CheckpointSchema = z.object({
  id: z.string().min(1),
  summary: z.string(),
  coversEntryIds: z.array(z.string()),
  createdAt: TimestampSchema,
  model: z.string().optional(),
});

export const DegradationSchema = z.object({
  id: z.string().min(1),
  capability: z.string().optional(),
  strategy: z.enum(["lossless", "text-fallback", "placeholder", "skip", "error"]),
  count: z.number().int().nonnegative(),
  severity: z.enum(["info", "warning", "error"]),
  path: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const HandoffSchema = z.object({
  mode: z.enum(["markdown", "prompt", "reference-file"]),
  content: z.string().optional(),
  path: PathRefSchema.optional(),
  assetId: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const IRSchema = z
  .object({
    irVersion: z.string().regex(/^\d+\.\d+$/),
    session: IRSessionSchema,
    entries: z.array(IREntrySchema),
    assets: z.array(AssetSchema),
    checkpoints: z.array(CheckpointSchema).optional(),
    degradations: z.array(DegradationSchema),
    handoff: HandoffSchema.optional(),
    extensions: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((ir, ctx) => {
    const entryIds = new Set<string>();
    const toolCalls = new Set<string>();
    const assetIds = new Set<string>();
    const checkpointIds = new Set((ir.checkpoints ?? []).map((checkpoint) => checkpoint.id));

    ir.entries.forEach((entry, index) => {
      if (entry.seq !== index) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "seq"], message: `expected seq ${index}` });
      }
      if (entryIds.has(entry.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "id"], message: "duplicate entry id" });
      }
      entryIds.add(entry.id);
      if (entry.shadowedByCheckpointId && !checkpointIds.has(entry.shadowedByCheckpointId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "shadowedByCheckpointId"], message: "unknown checkpoint" });
      }
      entry.blocks.forEach((block, blockIndex) => {
        if (block.type === "tool_call") {
          if (toolCalls.has(block.id)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "blocks", blockIndex, "id"], message: "duplicate tool call id" });
          }
          toolCalls.add(block.id);
        }
        if (block.type === "tool_result" && !toolCalls.has(block.toolCallId)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "blocks", blockIndex, "toolCallId"], message: "orphan tool result" });
        }
      });
    });

    ir.assets.forEach((asset, index) => {
      if (assetIds.has(asset.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["assets", index, "id"], message: "duplicate asset id" });
      }
      assetIds.add(asset.id);
      if (asset.storage.mode === "inline" && Buffer.byteLength(asset.storage.inlineBase64, "base64") > 256 * 1024) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["assets", index, "storage"], message: "inline assets exceed 256 KiB" });
      }
    });

    // References are checked after collecting all asset ids so forward references remain valid.
    ir.entries.forEach((entry, entryIndex) => {
      entry.blocks.forEach((block, blockIndex) => {
        if ((block.type === "image" || block.type === "artifact") && !assetIds.has(block.assetId)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", entryIndex, "blocks", blockIndex, "assetId"], message: "unknown asset" });
        }
      });
    });
  });

export type PathRef = z.infer<typeof PathRefSchema>;
export type SourceFingerprintStrategy = z.infer<typeof SourceFingerprintStrategySchema>;
export type SourceRevision = z.infer<typeof SourceRevisionSchema>;
export type Fingerprint = z.infer<typeof FingerprintSchema>;
export type SourceFingerprint = z.infer<typeof SourceFingerprintSchema>;
export type ProjectRef = z.infer<typeof ProjectRefSchema>;
export type IRSession = z.infer<typeof IRSessionSchema>;
export type Usage = z.infer<typeof UsageSchema>;
export type ContentBlock = z.infer<typeof ContentBlockSchema>;
export type Block = z.infer<typeof BlockSchema>;
export type IREntry = z.infer<typeof IREntrySchema>;
export type Asset = z.infer<typeof AssetSchema>;
export type Checkpoint = z.infer<typeof CheckpointSchema>;
export type Degradation = z.infer<typeof DegradationSchema>;
export type Handoff = z.infer<typeof HandoffSchema>;
export type IR = z.infer<typeof IRSchema>;
export type SessionIR = IR;
