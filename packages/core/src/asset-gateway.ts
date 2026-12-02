import { createAssetClient, MemoryAssetClient, type AssetClient } from "@harnessbridge/plugin-sdk";

export interface AssetGatewayOptions {
  client?: AssetClient;
  baseUrl?: string;
  tokenRef?: string;
}

/**
 * Owns the asset client for the lifetime of a HarnessBridge registry.
 *
 * Adapters receive this exact client in every plugin context, so bytes staged
 * during planWrite remain available to beginWrite and commitWrite.
 */
export class AssetGateway {
  readonly client: AssetClient;

  constructor(options: AssetGatewayOptions = {}) {
    this.client = options.client
      ?? (options.baseUrl ? createAssetClient(options.baseUrl, { tokenRef: options.tokenRef }) : new MemoryAssetClient());
  }

  get assetClient(): AssetClient {
    return this.client;
  }
}
