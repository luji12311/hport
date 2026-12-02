import { createHash, randomBytes, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  IRSchema,
  TransferPackageManifestSchema,
  type IR,
  type PathRef,
  type SessionRef,
  type TransferPackageFile,
  type TransferPackageManifest,
  type TransferPackageSession,
} from "@harnessbridge/protocol";
import { DomainCode, PluginError } from "@harnessbridge/plugin-sdk";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { AssetGateway } from "./asset-gateway.js";
import type { OperationRecord } from "./types.js";
import type { SessionService } from "./session-service.js";
import type { TransferPlanner } from "./transfer-planner.js";
import type { TransferExecutor } from "./transfer-executor.js";

const PACKAGE_FORMAT = "harnessbridge.transfer-package" as const;
const MAX_PACKAGE_BYTES = 1024 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_PACKAGE_ENTRY_BYTES = 512 * 1024 * 1024;
const MAX_PACKAGE_ENTRIES = 20_000;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

export interface ExportTransferPackageOptions {
  refs: SessionRef[];
  outputPath: string;
  includeAssets?: boolean;
  signal?: AbortSignal;
}

export interface ImportTransferPackageOptions {
  packagePath: string;
  targetPluginId: string;
  targetPath?: string;
  pathMappings?: Array<{ from: string; to: string }>;
  conflictPolicy?: "skip" | "append" | "fork" | "overwrite";
  backupPolicy?: "always" | "on-write" | "none";
  dryRun?: boolean;
  wait?: boolean;
  signal?: AbortSignal;
}

export interface ImportedTransferSession {
  key: string;
  sourceNativeId: string;
  targetNativeId?: string;
  operationId?: string;
  state?: string;
  title?: string;
}

export interface ImportTransferPackageResult {
  packageId: string;
  manifest: TransferPackageManifest;
  sessions: ImportedTransferSession[];
  operations: OperationRecord[];
}

export interface TransferPackageInspection {
  manifest: TransferPackageManifest;
  sessions: Array<{ key: string; ir: IR }>;
}

export class TransferPackageService {
  constructor(
    private readonly sessions: SessionService,
    private readonly planner: TransferPlanner,
    private readonly executor: TransferExecutor,
    private readonly assets: AssetGateway,
  ) {}

  async exportPackage(options: ExportTransferPackageOptions): Promise<TransferPackageManifest> {
    if (!options.refs.length) throw new PluginError(DomainCode.INVALID_IR, "At least one session is required for export");
    const outputPath = path.resolve(options.outputPath);
    const files = new Map<string, Uint8Array>();
    const fileMetadata: TransferPackageFile[] = [];
    const sessionManifests: TransferPackageSession[] = [];
    const usedKeys = new Set<string>();

    for (const [index, ref] of options.refs.entries()) {
      throwIfAborted(options.signal);
      const ir = await this.sessions.readSession(ref);
      const baseKey = safeKey(ir.session.source.nativeId || ref.nativeId || `session-${index + 1}`);
      const key = uniqueKey(baseKey, usedKeys);
      const sessionDir = `sessions/${key}`;
      ir.assets = await Promise.all(ir.assets.map(async (asset) => {
        if (asset.storage.mode === "missing") return asset;
        if (!options.includeAssets) return asset;
        const bytes = await this.readAssetBytes(asset, options.signal);
        const assetPath = `${sessionDir}/assets/${safeKey(asset.id)}`;
        addFile(files, fileMetadata, assetPath, bytes, asset.mediaType);
        return {
          ...asset,
          storage: {
            mode: "reference" as const,
            reference: { assetId: asset.id },
          },
        };
      }));

      const irBytes = strToU8(`${JSON.stringify(ir, null, 2)}\n`);
      const irPath = `${sessionDir}/ir.json`;
      addFile(files, fileMetadata, irPath, irBytes, "application/json");
      sessionManifests.push({
        key,
        irPath,
        irSha256: sha256(irBytes),
        irBytes: irBytes.length,
        sourcePluginId: ir.session.source.pluginId,
        sourceHarnessId: ir.session.source.harnessId,
        sourceNativeId: ir.session.source.nativeId,
        ...(ir.session.title ? { title: ir.session.title } : {}),
        assetCount: ir.assets.filter((asset) => asset.storage.mode !== "missing").length,
      });
    }

    const projects = sessionManifests.map((session) => ({
      key: session.key,
      sourcePluginId: session.sourcePluginId,
      sourceNativeId: session.sourceNativeId,
      title: session.title,
    }));
    addFile(files, fileMetadata, "projects.json", strToU8(`${JSON.stringify(projects, null, 2)}\n`), "application/json");

    const manifest: TransferPackageManifest = {
      format: PACKAGE_FORMAT,
      schemaVersion: 1,
      packageId: randomUUID(),
      createdAt: new Date().toISOString(),
      exporter: { name: "HPort", version: "0.1.0" },
      sessions: sessionManifests,
      files: fileMetadata,
      requiredCapabilities: ["read", "write", "verify", "atomic_write", "source_fingerprint"],
      extensions: {
        includeAssets: options.includeAssets !== false,
      },
    };
    const validated = TransferPackageManifestSchema.parse(manifest);
    const zipFiles: Record<string, Uint8Array> = Object.fromEntries(files);
    zipFiles["manifest.json"] = strToU8(`${JSON.stringify(validated, null, 2)}\n`);
    const archive = zipSync(zipFiles, { level: 6 });
    await writeFileAtomic(outputPath, archive);
    return validated;
  }

  async inspectPackage(packagePath: string): Promise<TransferPackageInspection> {
    const loaded = await this.loadPackage(packagePath);
    const sessions: Array<{ key: string; ir: IR }> = [];
    for (const session of loaded.manifest.sessions) {
      const irBytes = loaded.files[session.irPath];
      if (!irBytes) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Package session IR is missing: ${session.irPath}`);
      sessions.push({ key: session.key, ir: IRSchema.parse(JSON.parse(strFromU8(irBytes))) });
    }
    return { manifest: loaded.manifest, sessions };
  }

  async importPackage(options: ImportTransferPackageOptions): Promise<ImportTransferPackageResult> {
    const loaded = await this.loadPackage(options.packagePath);
    const mappings = (options.pathMappings ?? []).map((mapping) => ({
      from: path.resolve(mapping.from),
      to: path.resolve(mapping.to),
    }));
    const operations: OperationRecord[] = [];
    const imported: ImportedTransferSession[] = [];

    for (const session of loaded.manifest.sessions) {
      throwIfAborted(options.signal);
      const irBytes = loaded.files[session.irPath];
      if (!irBytes) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Package session IR is missing: ${session.irPath}`);
      const ir = IRSchema.parse(JSON.parse(strFromU8(irBytes)));
      remapIrPaths(ir, mappings, options.targetPath);
      await this.restoreAssets(ir, session, loaded.files, options.signal);
      const targetNativeId = uuidv7();
      ir.session.id = targetNativeId;
      ir.session.source.nativeId = targetNativeId;
      ir.extensions = {
        ...(ir.extensions ?? {}),
        portableTransfer: {
          ...((ir.extensions?.portableTransfer as Record<string, unknown> | undefined) ?? {}),
          originalNativeId: session.sourceNativeId,
          importedNativeId: targetNativeId,
        },
      };

      const plan = await this.planner.plan({
        source: {
          pluginId: session.sourcePluginId,
          nativeId: session.sourceNativeId,
        },
        target: { pluginId: options.targetPluginId, nativeId: targetNativeId },
        ir,
        targetMode: options.targetPath ? "custom-path" : undefined,
        targetPath: options.targetPath,
        mode: "native",
        sourceMode: "snapshot",
        conflictPolicy: options.conflictPolicy ?? "skip",
        backupPolicy: options.backupPolicy ?? "always",
        dryRun: options.dryRun,
      });
      if (options.dryRun) {
        imported.push({
          key: session.key,
          sourceNativeId: session.sourceNativeId,
          title: ir.session.title,
          state: "DRY_RUN",
        });
        continue;
      }
      const operation = await this.executor.apply(plan, {
        wait: options.wait ?? true,
        idempotencyKey: `${loaded.manifest.packageId}:${session.key}`,
        signal: options.signal,
      });
      operations.push(operation);
      imported.push({
        key: session.key,
        sourceNativeId: session.sourceNativeId,
        targetNativeId: operation.target?.nativeId,
        operationId: operation.operationId,
        state: operation.state,
        title: ir.session.title,
      });
    }

    return {
      packageId: loaded.manifest.packageId,
      manifest: loaded.manifest,
      sessions: imported,
      operations,
    };
  }

  private async readAssetBytes(asset: IR["assets"][number], signal?: AbortSignal): Promise<Uint8Array> {
    let bytes: Uint8Array;
    if (asset.storage.mode === "inline") {
      bytes = Buffer.from(asset.storage.inlineBase64, "base64");
    } else if (asset.storage.mode === "reference") {
      bytes = await this.assets.assetClient.get(asset.storage.reference.assetId);
    } else {
      throw new PluginError(DomainCode.ASSET_MISSING, `Asset ${asset.id} is missing`);
    }
    throwIfAborted(signal);
    if (bytes.length !== asset.size || sha256(bytes) !== asset.sha256.toLowerCase()) {
      throw new PluginError(DomainCode.ASSET_CORRUPT, `Asset ${asset.id} failed size or SHA-256 verification`);
    }
    return bytes;
  }

  private async restoreAssets(
    ir: IR,
    session: TransferPackageSession,
    files: Record<string, Uint8Array>,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const asset of ir.assets) {
      if (asset.storage.mode === "missing") continue;
      const assetPath = `sessions/${session.key}/assets/${safeKey(asset.id)}`;
      const bytes = files[assetPath];
      if (!bytes) {
        asset.storage = { mode: "missing", missingReason: "Package does not contain this asset" };
        ir.degradations.push({
          id: `package-asset-missing-${randomUUID()}`,
          strategy: "placeholder",
          count: 1,
          severity: "warning",
          path: `assets.${asset.id}`,
          message: "Asset was not included in the transfer package",
        });
        continue;
      }
      if (bytes.length !== asset.size || sha256(bytes) !== asset.sha256.toLowerCase()) {
        throw new PluginError(DomainCode.ASSET_CORRUPT, `Packaged asset ${asset.id} failed integrity verification`);
      }
      await this.assets.assetClient.upload(asset.id, bytes, asset.mediaType);
      asset.storage = { mode: "reference", reference: { assetId: asset.id } };
      throwIfAborted(signal);
    }
  }

  private async loadPackage(packagePath: string): Promise<{ manifest: TransferPackageManifest; files: Record<string, Uint8Array> }> {
    const resolved = path.resolve(packagePath);
    const stat = await fs.stat(resolved);
    if (!stat.isFile() || stat.size > MAX_PACKAGE_BYTES) {
      throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Transfer package is not a regular file or exceeds the size limit");
    }
    const archive = await fs.readFile(resolved);
    let extracted: Record<string, Uint8Array>;
    try {
      let declaredBytes = 0;
      extracted = unzipSync(archive, {
        filter: (file) => {
          declaredBytes += file.originalSize;
          if (file.originalSize > MAX_PACKAGE_ENTRY_BYTES || declaredBytes > MAX_EXTRACTED_BYTES) {
            throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Transfer package exceeds the decompressed size limit");
          }
          return true;
        },
      });
    } catch (error) {
      throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Transfer package is not a valid ZIP archive", { details: { error: String(error) } });
    }
    const names = Object.keys(extracted);
    if (names.length > MAX_PACKAGE_ENTRIES) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Transfer package has too many entries");
    for (const name of names) assertSafeEntryPath(name);
    const manifestBytes = extracted["manifest.json"];
    if (!manifestBytes || manifestBytes.length > MAX_MANIFEST_BYTES) {
      throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "Transfer package manifest is missing or too large");
    }
    const manifest = TransferPackageManifestSchema.parse(JSON.parse(strFromU8(manifestBytes)));
    const listed = new Map(manifest.files.map((file) => [file.path, file]));
    for (const [name, bytes] of Object.entries(extracted)) {
      if (name === "manifest.json") continue;
      const expected = listed.get(name);
      if (!expected) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Package contains an unlisted file: ${name}`);
      if (bytes.length !== expected.size || sha256(bytes) !== expected.sha256.toLowerCase()) {
        throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Package file checksum mismatch: ${name}`);
      }
    }
    for (const file of manifest.files) {
      if (!extracted[file.path]) throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Package file is missing: ${file.path}`);
    }
    for (const session of manifest.sessions) {
      const irFile = listed.get(session.irPath);
      if (!irFile || irFile.sha256.toLowerCase() !== session.irSha256.toLowerCase() || irFile.size !== session.irBytes) {
        throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Package session metadata does not match its IR file: ${session.key}`);
      }
    }
    return { manifest, files: extracted };
  }
}

function addFile(files: Map<string, Uint8Array>, metadata: TransferPackageFile[], filePath: string, bytes: Uint8Array, mediaType?: string): void {
  assertSafeEntryPath(filePath);
  files.set(filePath, bytes);
  metadata.push({ path: filePath, size: bytes.length, sha256: sha256(bytes), ...(mediaType ? { mediaType } : {}) });
}

function safeKey(value: string): string {
  const key = value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80);
  return key || "session";
}

function uniqueKey(base: string, used: Set<string>): string {
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${base}-${suffix++}`;
  used.add(candidate);
  return candidate;
}

function assertSafeEntryPath(value: string): void {
  if (!value || value.includes("\\") || value.startsWith("/") || /^[a-zA-Z]:/.test(value)) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Unsafe package entry path: ${value}`);
  }
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `Unsafe package entry path: ${value}`);
  }
}

function remapIrPaths(ir: IR, mappings: Array<{ from: string; to: string }>, targetPath?: string): void {
  const originalPaths = {
    cwd: ir.session.cwd,
    cwdHistory: ir.session.cwdHistory,
    projectRoot: ir.session.projectRef?.rootPath,
    observedPaths: ir.session.projectRef?.observedPaths,
    sourceRoot: ir.session.source.sourceRoot,
    locatorFilePath: typeof ir.session.source.locator.filePath === "string" ? ir.session.source.locator.filePath : undefined,
  };
  const remap = (value?: PathRef): PathRef | undefined => {
    if (!value) return undefined;
    if (targetPath) return makePathRef(targetPath, "mapped");
    let best: { from: string; to: string } | undefined;
    for (const mapping of mappings) {
      if (value.absolutePath === mapping.from || value.absolutePath.startsWith(`${mapping.from}${path.sep}`) || value.absolutePath.startsWith(`${mapping.from}/`)) {
        if (!best || mapping.from.length > best.from.length) best = mapping;
      }
    }
    if (!best) return value;
    const suffix = value.absolutePath.slice(best.from.length);
    return makePathRef(`${best.to}${suffix}`, "mapped");
  };
  const remapString = (value: string): string => {
    if (targetPath) return targetPath;
    let best: { from: string; to: string } | undefined;
    for (const mapping of mappings) {
      if (value === mapping.from || value.startsWith(`${mapping.from}${path.sep}`) || value.startsWith(`${mapping.from}/`)) {
        if (!best || mapping.from.length > best.from.length) best = mapping;
      }
    }
    return best ? `${best.to}${value.slice(best.from.length)}` : value;
  };
  ir.session.cwd = remap(ir.session.cwd);
  ir.session.source.sourceRoot = remap(ir.session.source.sourceRoot);
  if (typeof ir.session.source.locator.filePath === "string") {
    ir.session.source.locator.filePath = remapString(ir.session.source.locator.filePath);
  }
  if (ir.session.cwdHistory) ir.session.cwdHistory = ir.session.cwdHistory.map((item) => remap(item) ?? item);
  if (ir.session.projectRef) {
    ir.session.projectRef.rootPath = remap(ir.session.projectRef.rootPath);
    ir.session.projectRef.observedPaths = ir.session.projectRef.observedPaths.map((item) => remap(item) ?? item);
  }
  ir.extensions = {
    ...(ir.extensions ?? {}),
    portableTransfer: {
      originalPaths,
      targetPath,
      mappings,
    },
  };
}

function makePathRef(absolutePath: string, resolution: PathRef["resolution"]): PathRef {
  const normalized = path.normalize(absolutePath);
  const namespace: PathRef["namespace"] = /^[a-zA-Z]:[\\/]/.test(normalized)
    ? "windows"
    : normalized.startsWith("\\\\")
      ? "unc"
      : normalized.startsWith("/")
        ? "posix"
        : "unknown";
  return {
    namespace,
    absolutePath: normalized,
    original: absolutePath,
    normalized,
    resolution,
  };
}

async function writeFileAtomic(filePath: string, bytes: Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, bytes, { flag: "wx" });
    await fs.rename(temporary, filePath);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new PluginError(DomainCode.OPERATION_CANCELLED, "Transfer package operation was cancelled");
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function uuidv7(): string {
  const bytes = randomBytes(16);
  const milliseconds = Date.now();
  bytes[0] = (milliseconds >>> 40) & 0xff;
  bytes[1] = (milliseconds >>> 32) & 0xff;
  bytes[2] = (milliseconds >>> 24) & 0xff;
  bytes[3] = (milliseconds >>> 16) & 0xff;
  bytes[4] = (milliseconds >>> 8) & 0xff;
  bytes[5] = milliseconds & 0xff;
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
