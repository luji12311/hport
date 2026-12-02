import { z } from "zod";
import { CapabilitySchema, Sha256Schema, TimestampSchema } from "./manifest.js";
import { PathRefSchema } from "./ir.js";

export const TransferPackageSessionSchema = z.object({
  key: z.string().min(1).regex(/^[a-zA-Z0-9._-]+$/),
  irPath: z.string().min(1),
  irSha256: Sha256Schema,
  irBytes: z.number().int().nonnegative(),
  sourcePluginId: z.string().min(1),
  sourceHarnessId: z.string().min(1),
  sourceNativeId: z.string().min(1),
  title: z.string().optional(),
  assetCount: z.number().int().nonnegative(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export const TransferPackageFileSchema = z.object({
  path: z.string().min(1),
  size: z.number().int().nonnegative(),
  sha256: Sha256Schema,
  mediaType: z.string().optional(),
});

export const TransferPackagePathMappingSchema = z.object({
  from: PathRefSchema,
  to: PathRefSchema.optional(),
  strategy: z.enum(["prefix", "exact", "manual", "suggested"]),
  confirmedBy: z.string().optional(),
});

export const TransferPackageManifestSchema = z.object({
  format: z.literal("harnessbridge.transfer-package"),
  schemaVersion: z.literal(1),
  packageId: z.string().uuid(),
  createdAt: TimestampSchema,
  exporter: z.object({
    name: z.string().min(1),
    version: z.string().min(1),
  }),
  sessions: z.array(TransferPackageSessionSchema).min(1),
  files: z.array(TransferPackageFileSchema),
  pathMappings: z.array(TransferPackagePathMappingSchema).optional(),
  requiredCapabilities: z.array(CapabilitySchema).optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});

export type TransferPackageManifest = z.infer<typeof TransferPackageManifestSchema>;
export type TransferPackageSession = z.infer<typeof TransferPackageSessionSchema>;
export type TransferPackageFile = z.infer<typeof TransferPackageFileSchema>;
export type TransferPackagePathMapping = z.infer<typeof TransferPackagePathMappingSchema>;
