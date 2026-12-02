import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { sha256 } from "@harnessbridge/protocol";
import type { AssetMetadata, UploadResult } from "./asset-client.js";
import { DomainCode, PluginError } from "./errors.js";
import type { AssetClient } from "./types.js";

export class FileAssetClient implements AssetClient {
  readonly baseUrl: string;

  constructor(private readonly rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.baseUrl = `file://${this.rootDir.replace(/\\/g, "/")}`;
  }

  async upload(assetId: string, data: Uint8Array, contentType = "application/octet-stream"): Promise<UploadResult> {
    await fs.mkdir(this.rootDir, { recursive: true });
    const digest = sha256(data);
    const filePath = this.filePath(assetId);
    const temporary = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(temporary, data, { flag: "wx" });
    await fs.rename(temporary, filePath);
    const metadata: AssetMetadata = { assetId, size: data.byteLength, mediaType: contentType, sha256: digest };
    await this.writeMetadata(assetId, metadata);
    return { ...metadata, sha256: digest };
  }

  async head(assetId: string): Promise<AssetMetadata> {
    const metadata = await this.readMetadata(assetId);
    const stat = await fs.stat(this.filePath(assetId)).catch(() => undefined);
    if (!stat) throw new PluginError(DomainCode.ASSET_MISSING, `Asset file is missing: ${assetId}`);
    return { ...metadata, size: stat.size };
  }

  async get(assetId: string, range?: { start: number; end?: number }): Promise<Uint8Array> {
    const filePath = this.filePath(assetId);
    const stat = await fs.stat(filePath).catch(() => undefined);
    if (!stat) throw new PluginError(DomainCode.ASSET_MISSING, `Asset file is missing: ${assetId}`);
    if (!range) return fs.readFile(filePath);
    const start = Math.max(0, range.start);
    const end = Math.min(stat.size - 1, range.end ?? stat.size - 1);
    if (start > end) return new Uint8Array();
    const handle = await fs.open(filePath, "r");
    try {
      const length = end - start + 1;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      return buffer;
    } finally {
      await handle.close();
    }
  }

  async putChunk(assetId: string, offset: number, data: Uint8Array): Promise<{ offset: number; size: number }> {
    const filePath = this.filePath(assetId);
    await fs.mkdir(this.rootDir, { recursive: true });
    const current = await fs.readFile(filePath).catch(() => Buffer.alloc(0));
    if (offset < 0 || offset > current.length) throw new PluginError(DomainCode.ASSET_CORRUPT, `Invalid asset chunk offset for ${assetId}`);
    const next = Buffer.concat([current, data]);
    await fs.writeFile(filePath, next);
    return { offset, size: next.length };
  }

  async complete(assetId: string, digest: string): Promise<{ assetId: string; sha256: string; size: number }> {
    const data = await this.get(assetId);
    const actual = sha256(data);
    if (actual.toLowerCase() !== digest.toLowerCase()) {
      throw new PluginError(DomainCode.ASSET_CORRUPT, `Asset checksum mismatch for ${assetId}`);
    }
    const metadata = await this.readMetadata(assetId).catch(() => ({ assetId, size: data.byteLength, mediaType: "application/octet-stream" }));
    await this.writeMetadata(assetId, { ...metadata, size: data.byteLength, sha256: actual });
    return { assetId, sha256: actual, size: data.byteLength };
  }

  async delete(assetId: string): Promise<void> {
    await fs.rm(this.filePath(assetId), { force: true });
    await fs.rm(this.metadataPath(assetId), { force: true });
  }

  private filePath(assetId: string): string {
    return path.join(this.rootDir, `${this.key(assetId)}.bin`);
  }

  private metadataPath(assetId: string): string {
    return path.join(this.rootDir, `${this.key(assetId)}.json`);
  }

  private key(assetId: string): string {
    return createHash("sha256").update(assetId).digest("hex");
  }

  private async readMetadata(assetId: string): Promise<AssetMetadata> {
    const raw = await fs.readFile(this.metadataPath(assetId), "utf8").catch(() => undefined);
    if (!raw) throw new PluginError(DomainCode.ASSET_MISSING, `Asset metadata is missing: ${assetId}`);
    try {
      return JSON.parse(raw) as AssetMetadata;
    } catch (error) {
      throw new PluginError(DomainCode.ASSET_CORRUPT, `Asset metadata is invalid: ${assetId}`, { details: { error: String(error) } });
    }
  }

  private async writeMetadata(assetId: string, metadata: AssetMetadata): Promise<void> {
    const target = this.metadataPath(assetId);
    const temporary = `${target}.${process.pid}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { flag: "wx" });
    await fs.rename(temporary, target);
  }
}
