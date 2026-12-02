import { z } from "zod";

export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/i, "expected a SHA-256 hex digest");
export const SemverSchema = z.string().regex(
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
  "expected a semantic version",
);
export const ApiVersionSchema = z.string().regex(/^\d+\.\d+$/, "expected major.minor");
export const IrVersionSchema = z.string().regex(/^\d+\.\d+$/, "expected major.minor");
export const TimestampSchema = z.string().datetime({ offset: true });

export const CapabilitySchema = z.enum([
  "discover",
  "read",
  "write",
  "verify",
  "resume.native",
  "resume.handoff",
  "incremental.read",
  "incremental.write",
  "stream.events",
  "branching",
  "tool.calls",
  "tool.results",
  "reasoning.plaintext",
  "reasoning.opaque",
  "images.inline",
  "images.reference",
  "artifacts",
  "large_files",
  "resumable_transfer",
  "timestamps.message",
  "timestamps.event",
  "usage.tokens",
  "compaction",
  "lineage",
  "handoff.markdown",
  "handoff.prompt",
  "atomic_write",
  "source_fingerprint",
  "native_version_pinning",
]);

export const PermissionSchema = z.enum([
  "session.discover",
  "session.read",
  "session.write",
  "session.delete",
  "asset.read",
  "asset.write",
  "fs.read",
  "fs.write",
  "network.http",
  "process.exec",
  "env.read",
  "secret.use",
  "clipboard.read",
  "notifications",
]);

export const LocalizedTextSchema = z
  .record(z.string().regex(/^[a-z]{2,3}(?:-[A-Z0-9]{2,8})*$/), z.string().min(1))
  .refine((value) => Object.keys(value).length > 0, "at least one localization is required");

export const LimitsSchema = z.object({
  maxRpcFrameBytes: z.number().int().positive(),
  maxSessionBytes: z.number().int().positive(),
  maxAssetBytes: z.number().int().positive(),
  maxAssetsPerSession: z.number().int().positive(),
  maxEntriesPerRead: z.number().int().positive(),
  operationTimeoutMs: z.number().int().positive(),
  maxConcurrentOperations: z.number().int().positive(),
});

export const ManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1).regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/i),
  version: SemverSchema,
  apiVersion: ApiVersionSchema,
  irVersions: z.array(IrVersionSchema).min(1),
  name: LocalizedTextSchema,
  description: LocalizedTextSchema,
  publisher: z.object({ id: z.string().min(1), name: z.string().min(1) }),
  entrypoints: z.object({
    windows: z.array(z.string().min(1)).min(2),
    linux: z.array(z.string().min(1)).min(2),
    macos: z.array(z.string().min(1)).min(2),
  }),
  transport: z.literal("stdio-jsonrpc"),
  capabilities: z.array(CapabilitySchema),
  permissions: z.array(PermissionSchema),
  limits: LimitsSchema,
  compatibility: z.object({
    core: z.string().min(1),
    harnessVersions: z.array(z.string().min(1)),
    testedHarnessVersions: z.array(z.string().min(1)).optional(),
  }),
  handoff: z.object({
    markdown: z.boolean(),
    prompt: z.boolean(),
    referenceFile: z.boolean(),
    maxInlineBytes: z.number().int().nonnegative(),
  }),
  integrity: z.object({ algorithm: z.literal("sha256"), files: z.record(z.string(), Sha256Schema) }).optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export const RpcMethodSchema = z.enum([
  "initialize",
  "shutdown",
  "harness.discover",
  "harness.read",
  "harness.planWrite",
  "harness.beginWrite",
  "harness.commitWrite",
  "harness.rollbackWrite",
  "harness.verify",
  "harness.resume.plan",
  "operation.cancel",
  "operation.status",
  "progress",
  "log",
  "detect",
  "listSessions",
  "readSession",
  "planWrite",
  "beginWrite",
  "commitWrite",
  "rollbackWrite",
  "verifySession",
  "resumePlan",
  "dispose",
]);

export type Capability = z.infer<typeof CapabilitySchema>;
export type Permission = z.infer<typeof PermissionSchema>;
export type Manifest = z.infer<typeof ManifestSchema>;
export type AdapterManifest = Manifest;
