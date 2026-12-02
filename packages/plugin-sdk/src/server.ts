import { createInterface } from "node:readline";
import {
  InitializeResultSchema,
  JsonRpcRequestSchema,
  RpcParamsSchemas,
  type BeginWriteParams,
  type InitializeParams,
  type InitializeResult,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type OperationStatus,
  type Permission,
  type SessionRef,
  type WriteOperation,
} from "@harnessbridge/protocol";
import { HttpAssetClient, MemoryAssetClient } from "./asset-client.js";
import { DomainCode, PluginError, normalizePluginError, rpcError } from "./errors.js";
import type { AssetClient, HarnessAdapter, PluginContext, PluginLogger } from "./types.js";

export interface PluginServerOptions {
  adapter: HarnessAdapter;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  autoStart?: boolean;
  requestTimeoutMs?: number;
  assetClient?: AssetClient;
  onError?: (error: unknown) => void;
}

interface NegotiatedState {
  params: InitializeParams;
  result: InitializeResult;
  permissions: Set<Permission>;
  capabilities: Set<string>;
  assetClient: AssetClient;
}

const PermissionForCapability: Record<string, Permission> = {
  discover: "session.discover",
  read: "session.read",
  write: "session.write",
  verify: "session.read",
  "resume.native": "session.read",
  "resume.handoff": "session.read",
};

export class PluginServer {
  private readonly adapter: HarnessAdapter;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly requestTimeoutMs: number;
  private readonly fallbackAssetClient: AssetClient;
  private readonly onError?: (error: unknown) => void;
  private readonly operations = new Map<string, WriteOperation>();
  private readonly cancellation = new Map<string, AbortController>();
  private negotiated?: NegotiatedState;
  private started = false;
  private closed = false;
  private readline?: ReturnType<typeof createInterface>;

  constructor(options: PluginServerOptions) {
    this.adapter = options.adapter;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.requestTimeoutMs = options.requestTimeoutMs ?? options.adapter.manifest.limits.operationTimeoutMs;
    this.fallbackAssetClient = options.assetClient ?? new MemoryAssetClient();
    this.onError = options.onError;
  }

  listen(): this {
    if (this.started || this.closed) return this;
    this.started = true;
    this.readline = createInterface({ input: this.input, crlfDelay: Infinity });
    this.readline.on("line", (line) => {
      if (line.trim().length > 0) void this.handleLine(line);
    });
    return this;
  }

  async handleLine(line: string): Promise<void> {
    const maxFrame = this.negotiated?.params.limits.maxRpcFrameBytes ?? this.adapter.manifest.limits.maxRpcFrameBytes;
    if (Buffer.byteLength(line, "utf8") > maxFrame) {
      this.write({ jsonrpc: "2.0", id: null, error: rpcError(-32000, "RPC frame exceeds maxRpcFrameBytes", DomainCode.QUOTA_EXCEEDED) });
      return;
    }

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      this.write({ jsonrpc: "2.0", id: null, error: rpcError(-32700, "parse error", DomainCode.INVALID_NATIVE_FORMAT) });
      this.onError?.(error);
      return;
    }

    if (Array.isArray(value)) {
      this.write({ jsonrpc: "2.0", id: null, error: rpcError(-32600, "batch requests are not supported") });
      return;
    }

    const parsed = JsonRpcRequestSchema.safeParse(value);
    if (!parsed.success) {
      const id = value && typeof value === "object" && "id" in value && typeof value.id === "string" ? value.id : null;
      this.write({ jsonrpc: "2.0", id, error: rpcError(-32600, "invalid request") });
      return;
    }

    const request = parsed.data;
    try {
      const result = await this.dispatch(request);
      if (result !== undefined) this.write({ jsonrpc: "2.0", id: request.id, result });
    } catch (error) {
      const normalized = normalizePluginError(error);
      this.write({ jsonrpc: "2.0", id: request.id, error: normalized.toRpcError() });
      this.onError?.(normalized);
    }
  }

  private async dispatch(request: JsonRpcRequest): Promise<unknown | undefined> {
    if (request.method !== "initialize" && !this.negotiated) {
      throw new PluginError(DomainCode.VERSION_INCOMPATIBLE, "initialize must complete before other methods");
    }

    const schema = RpcParamsSchemas[request.method];
    const parsedParams = schema.safeParse(request.params ?? (schema.isOptional() ? undefined : {}));
    if (!parsedParams.success) {
      throw new PluginError(DomainCode.INVALID_NATIVE_FORMAT, `invalid params for ${request.method}`, {
        code: -32602,
        details: { issues: parsedParams.error.issues },
      });
    }
    const params = parsedParams.data;

    if (request.method === "initialize") return this.initialize(params as InitializeParams);
    if (request.method === "shutdown" || request.method === "dispose") {
      await this.adapter.dispose?.();
      return { ok: true };
    }
    if (request.method === "progress" || request.method === "log") return undefined;

    const controller = new AbortController();
    const operationId = this.operationId(request.method, params);
    if (operationId) this.cancellation.set(operationId, controller);
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = AbortSignal.any([controller.signal, timeout]);
    const ctx = this.createContext(operationId, signal);

    try {
      return await this.invoke(request.method, params, ctx);
    } catch (error) {
      if (signal.aborted && !controller.signal.aborted) {
        throw new PluginError(DomainCode.TIMEOUT, `${request.method} timed out`, { retryable: true, cause: error });
      }
      throw error;
    } finally {
      if (operationId) this.cancellation.delete(operationId);
    }
  }

  private async initialize(params: InitializeParams): Promise<InitializeResult> {
    const manifest = this.adapter.manifest;
    if (params.apiVersion.split(".")[0] !== manifest.apiVersion.split(".")[0]) {
      throw new PluginError(DomainCode.VERSION_INCOMPATIBLE, `API major mismatch: host ${params.apiVersion}, plugin ${manifest.apiVersion}`);
    }
    const selectedIrVersion = manifest.irVersions.find((version) => params.irVersions.includes(version));
    if (!selectedIrVersion) {
      throw new PluginError(DomainCode.VERSION_INCOMPATIBLE, "no shared IR version", {
        details: { host: params.irVersions, plugin: manifest.irVersions },
      });
    }

    const permissions = new Set<Permission>(manifest.permissions.filter((permission) => params.permissions.includes(permission)));
    const capabilities = new Set(
      manifest.capabilities.filter((capability) => {
        const required = PermissionForCapability[capability];
        return !required || permissions.has(required);
      }),
    );
    const limitations = manifest.capabilities
      .filter((capability) => !capabilities.has(capability))
      .map((capability) => `${capability} requires ${PermissionForCapability[capability] ?? "an additional permission"}`);

    const result: InitializeResult = {
      protocolVersion: params.protocolVersion,
      selectedApiVersion: manifest.apiVersion,
      selectedIrVersion,
      effectiveCapabilities: [...capabilities],
      effectiveLimits: {
        maxRpcFrameBytes: Math.min(manifest.limits.maxRpcFrameBytes, params.limits.maxRpcFrameBytes),
        maxSessionBytes: Math.min(manifest.limits.maxSessionBytes, params.limits.maxSessionBytes),
        maxAssetBytes: Math.min(manifest.limits.maxAssetBytes, params.limits.maxAssetBytes),
        maxAssetsPerSession: manifest.limits.maxAssetsPerSession,
        maxEntriesPerRead: manifest.limits.maxEntriesPerRead,
        operationTimeoutMs: Math.min(manifest.limits.operationTimeoutMs, params.limits.operationTimeoutMs),
        maxConcurrentOperations: manifest.limits.maxConcurrentOperations,
      },
      limitations,
      pluginInfo: { id: manifest.id, version: manifest.version },
    };
    const validated = InitializeResultSchema.parse(result);
    this.negotiated = {
      params,
      result: validated,
      permissions,
      capabilities,
      assetClient: new PermissionAssetClient(
        params.assetGateway ? new AssetClientProxy(params.assetGateway.baseUrl, params.assetGateway.tokenRef) : this.fallbackAssetClient,
        permissions,
      ),
    };
    return validated;
  }

  private createContext(operationId: string | undefined, signal: AbortSignal): PluginContext {
    const state = this.negotiated!;
    const logger: PluginLogger = {
      debug: (message, data) => this.notify("log", { level: "debug", message, operationId, data }),
      info: (message, data) => this.notify("log", { level: "info", message, operationId, data }),
      warn: (message, data) => this.notify("log", { level: "warn", message, operationId, data }),
      error: (message, data) => this.notify("log", { level: "error", message, operationId, data }),
    };
    return {
      manifest: this.adapter.manifest,
      assetClient: state.assetClient,
      signal,
      permissions: [...state.permissions],
      effectiveCapabilities: [...state.capabilities],
      log: logger,
      reportProgress: (progress) => this.notify("progress", { ...progress, operationId: progress.operationId ?? operationId }),
    };
  }

  private async invoke(method: string, params: unknown, ctx: PluginContext): Promise<unknown> {
    switch (method) {
      case "harness.discover": {
        const input = params as { query?: Parameters<HarnessAdapter["listSessions"]>[1] };
        const detection = await this.adapter.detect(ctx);
        const sessions = await this.adapter.listSessions(ctx, input.query);
        return {
          pluginId: this.adapter.manifest.id,
          detection,
          sessions,
          capabilities: [...ctx.effectiveCapabilities],
          permissions: [...ctx.permissions],
        };
      }
      case "detect":
        return this.adapter.detect(ctx);
      case "listSessions":
        return this.adapter.listSessions(ctx, (params as { query?: Parameters<HarnessAdapter["listSessions"]>[1] }).query);
      case "harness.read":
      case "readSession":
        return this.adapter.readSession(ctx, (params as { ref: SessionRef }).ref);
      case "harness.planWrite":
      case "planWrite":
        return this.adapter.planWrite(ctx, (params as { input: Parameters<HarnessAdapter["planWrite"]>[1] }).input);
      case "harness.beginWrite":
      case "beginWrite": {
        const input = params as BeginWriteParams;
        const operation = await this.adapter.beginWrite(ctx, input.plan, {
          operationId: input.operationId,
          idempotencyKey: input.idempotencyKey,
          planHash: input.planHash,
          signal: ctx.signal,
        });
        this.operations.set(operation.operationId, operation);
        this.operations.set(operation.journalToken, operation);
        return operation;
      }
      case "harness.commitWrite":
      case "commitWrite": {
        const input = params as { journalToken: string; planHash?: string };
        const operation = this.operations.get(input.journalToken);
        if (!operation) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `unknown journal token ${input.journalToken}`, { code: -32602 });
        return this.adapter.commitWrite(ctx, operation, { planHash: input.planHash, signal: ctx.signal });
      }
      case "harness.rollbackWrite":
      case "rollbackWrite": {
        const input = params as { operationId: string; journalToken?: string };
        const operation = this.operations.get(input.operationId) ?? (input.journalToken ? this.operations.get(input.journalToken) : undefined);
        if (!operation) throw new PluginError(DomainCode.SOURCE_NOT_FOUND, `unknown operation ${input.operationId}`, { code: -32602 });
        if (!this.adapter.rollbackWrite) throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "rollbackWrite is unavailable");
        return this.adapter.rollbackWrite(ctx, operation);
      }
      case "harness.verify":
      case "verifySession": {
        const input = params as { ref: SessionRef; expected?: { planHash?: string; sourceRevisionHash?: string } };
        return this.adapter.verifySession(ctx, input.ref, input.expected);
      }
      case "harness.resume.plan":
      case "resumePlan": {
        const input = params as { ref: SessionRef; mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean };
        return this.adapter.resumePlan(ctx, input.ref, { mode: input.mode, dryRun: input.dryRun });
      }
      case "operation.status": {
        const input = params as { operationId: string };
        if (!this.adapter.operationStatus) throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "operationStatus is unavailable");
        return this.adapter.operationStatus(ctx, input.operationId);
      }
      case "operation.cancel": {
        const input = params as { operationId: string };
        this.cancellation.get(input.operationId)?.abort();
        if (!this.adapter.cancelOperation) throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, "cancelOperation is unavailable");
        return this.adapter.cancelOperation(ctx, input.operationId);
      }
      default:
        throw new PluginError(DomainCode.CAPABILITY_UNAVAILABLE, `method ${method} is unavailable`, { code: -32601 });
    }
  }

  private operationId(method: string, params: unknown): string | undefined {
    if (!params || typeof params !== "object") return undefined;
    const value = params as Record<string, unknown>;
    if (typeof value.operationId === "string") return value.operationId;
    if (method.includes("beginWrite") && typeof value.operationId === "string") return value.operationId;
    return undefined;
  }

  private notify(method: "progress" | "log", params: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: JsonRpcResponse | { jsonrpc: "2.0"; method: string; params: unknown }): void {
    if (this.closed) return;
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.readline?.close();
    for (const controller of this.cancellation.values()) controller.abort();
    this.cancellation.clear();
    await this.adapter.dispose?.();
  }
}

export class PermissionAssetClient implements AssetClient {
  readonly baseUrl: string;
  private readonly inner: AssetClient;
  private readonly permissions: ReadonlySet<Permission>;

  constructor(inner: AssetClient, permissions: ReadonlySet<Permission>) {
    this.inner = inner;
    this.baseUrl = inner.baseUrl;
    this.permissions = permissions;
  }

  private assert(permission: Permission, operation: string): void {
    if (this.permissions.has(permission)) return;
    throw new PluginError(DomainCode.PERMISSION_DENIED, `asset operation ${operation} requires ${permission}`);
  }

  upload(assetId: string, data: Uint8Array, contentType?: string) {
    this.assert("asset.write", "upload");
    return this.inner.upload(assetId, data, contentType);
  }

  head(assetId: string) {
    this.assert("asset.read", "head");
    return this.inner.head(assetId);
  }

  get(assetId: string, range?: { start: number; end?: number }) {
    this.assert("asset.read", "get");
    return this.inner.get(assetId, range);
  }

  putChunk(assetId: string, offset: number, data: Uint8Array) {
    this.assert("asset.write", "putChunk");
    return this.inner.putChunk(assetId, offset, data);
  }

  complete(assetId: string, sha256: string) {
    this.assert("asset.write", "complete");
    return this.inner.complete(assetId, sha256);
  }

  delete(assetId: string) {
    this.assert("asset.write", "delete");
    return this.inner.delete(assetId);
  }
}

class AssetClientProxy implements AssetClient {
  readonly baseUrl: string;
  private readonly client: import("./asset-client.js").HttpAssetClient;

  constructor(baseUrl: string, tokenRef: string) {
    this.baseUrl = baseUrl;
    this.client = new HttpAssetClient(baseUrl, { tokenRef });
  }

  upload(assetId: string, data: Uint8Array, contentType?: string) { return this.client.upload(assetId, data, contentType); }
  head(assetId: string) { return this.client.head(assetId); }
  get(assetId: string, range?: { start: number; end?: number }) { return this.client.get(assetId, range); }
  putChunk(assetId: string, offset: number, data: Uint8Array) { return this.client.putChunk(assetId, offset, data); }
  complete(assetId: string, sha256: string) { return this.client.complete(assetId, sha256); }
  delete(assetId: string) { return this.client.delete(assetId); }
}

export function createPluginServer(options: PluginServerOptions): PluginServer {
  const server = new PluginServer(options);
  if (options.autoStart ?? true) server.listen();
  return server;
}
