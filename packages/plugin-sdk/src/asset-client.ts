import { createHash } from "node:crypto";
import { sha256 } from "@harnessbridge/protocol";
import { DomainCode, PluginError } from "./errors.js";
import type { AssetClient } from "./types.js";

export interface AssetMetadata {
  assetId: string;
  size: number;
  mediaType?: string;
  sha256?: string;
}

export interface UploadResult extends AssetMetadata {
  sha256: string;
}

export class HttpAssetClient implements AssetClient {
  readonly baseUrl: string;
  private readonly tokenRef?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, options: { tokenRef?: string; fetchImpl?: typeof fetch } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
    this.tokenRef = options.tokenRef;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.tokenRef) headers.set("authorization", `Bearer ${this.tokenRef}`);
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers });
    if (!response.ok) {
      const message = await response.text().catch(() => response.statusText);
      throw new PluginError(DomainCode.INTERNAL_ERROR, `AssetGateway ${response.status}: ${message}`, {
        details: { status: response.status, path },
        retryable: response.status >= 500,
      });
    }
    return response;
  }

  async upload(assetId: string, data: Uint8Array, contentType = "application/octet-stream"): Promise<UploadResult> {
    const response = await this.request("/v1/assets", {
      method: "POST",
      headers: { "content-type": contentType, "x-asset-id": assetId },
      body: data as BodyInit,
    });
    const value = (await response.json()) as Partial<UploadResult>;
    return {
      assetId: value.assetId ?? assetId,
      sha256: value.sha256 ?? sha256(data),
      size: value.size ?? data.byteLength,
      mediaType: value.mediaType ?? contentType,
    };
  }

  async head(assetId: string): Promise<AssetMetadata> {
    const response = await this.request(`/v1/assets/${encodeURIComponent(assetId)}`, { method: "HEAD" });
    return {
      assetId,
      size: Number(response.headers.get("content-length") ?? 0),
      mediaType: response.headers.get("content-type") ?? undefined,
      sha256: response.headers.get("x-sha256") ?? undefined,
    };
  }

  async get(assetId: string, range?: { start: number; end?: number }): Promise<Uint8Array> {
    const headers = new Headers();
    if (range) headers.set("range", `bytes=${range.start}-${range.end ?? ""}`);
    const response = await this.request(`/v1/assets/${encodeURIComponent(assetId)}`, { method: "GET", headers });
    return new Uint8Array(await response.arrayBuffer());
  }

  async putChunk(assetId: string, offset: number, data: Uint8Array): Promise<{ offset: number; size: number }> {
    await this.request(`/v1/assets/${encodeURIComponent(assetId)}/chunks?offset=${offset}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: data as BodyInit,
    });
    return { offset, size: data.byteLength };
  }

  async complete(assetId: string, expectedSha256: string): Promise<UploadResult> {
    const response = await this.request(`/v1/assets/${encodeURIComponent(assetId)}:complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sha256: expectedSha256 }),
    });
    const value = (await response.json()) as Partial<UploadResult>;
    return {
      assetId: value.assetId ?? assetId,
      sha256: value.sha256 ?? expectedSha256,
      size: value.size ?? 0,
      mediaType: value.mediaType,
    };
  }

  async delete(assetId: string): Promise<void> {
    await this.request(`/v1/assets/${encodeURIComponent(assetId)}`, { method: "DELETE" });
  }
}

export class MemoryAssetClient implements AssetClient {
  readonly baseUrl = "memory://assets";
  private readonly assets = new Map<string, { bytes: Uint8Array; mediaType: string }>();

  async upload(assetId: string, data: Uint8Array, contentType = "application/octet-stream"): Promise<UploadResult> {
    const bytes = new Uint8Array(data);
    this.assets.set(assetId, { bytes, mediaType: contentType });
    return { assetId, sha256: sha256(bytes), size: bytes.byteLength, mediaType: contentType };
  }

  async head(assetId: string): Promise<AssetMetadata> {
    const asset = this.require(assetId);
    return { assetId, size: asset.bytes.byteLength, mediaType: asset.mediaType, sha256: sha256(asset.bytes) };
  }

  async get(assetId: string, range?: { start: number; end?: number }): Promise<Uint8Array> {
    const asset = this.require(assetId);
    return asset.bytes.slice(range?.start ?? 0, range?.end === undefined ? undefined : range.end + 1);
  }

  async putChunk(assetId: string, offset: number, data: Uint8Array): Promise<{ offset: number; size: number }> {
    const current = this.assets.get(assetId)?.bytes ?? new Uint8Array(0);
    const size = Math.max(current.byteLength, offset + data.byteLength);
    const merged = new Uint8Array(size);
    merged.set(current, 0);
    merged.set(data, offset);
    this.assets.set(assetId, { bytes: merged, mediaType: "application/octet-stream" });
    return { offset, size: data.byteLength };
  }

  async complete(assetId: string, expectedSha256: string): Promise<UploadResult> {
    const asset = this.require(assetId);
    const actual = sha256(asset.bytes);
    if (actual !== expectedSha256.toLowerCase()) {
      throw new PluginError(DomainCode.ASSET_CORRUPT, "asset digest mismatch", {
        details: { expected: expectedSha256, actual },
      });
    }
    return { assetId, sha256: actual, size: asset.bytes.byteLength, mediaType: asset.mediaType };
  }

  async delete(assetId: string): Promise<void> {
    this.assets.delete(assetId);
  }

  private require(assetId: string): { bytes: Uint8Array; mediaType: string } {
    const asset = this.assets.get(assetId);
    if (!asset) throw new PluginError(DomainCode.ASSET_MISSING, `asset ${assetId} was not found`);
    return asset;
  }
}

export function createAssetClient(baseUrl: string, options: { tokenRef?: string; fetchImpl?: typeof fetch } = {}): AssetClient {
  return new HttpAssetClient(baseUrl, options);
}

export { createHash };
