import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { HarnessBridge } from "@harnessbridge/core";
import {
  ManifestSchema,
  type AdapterManifest,
  type HarnessDetection,
  type InitializeResult,
  type JsonRpcRequest,
  type OperationStatus,
  type PlanWriteInput,
  type ReadSessionResult,
  type ResumePlan,
  type SessionPage,
  type SessionQuery,
  type SessionRef,
  type VerificationReport,
  type WriteOperation,
  type WritePlan,
  type WriteResult,
} from "@harnessbridge/protocol";
import {
  DomainCode,
  PluginError,
  resolveRuntimeRoot,
  sanitizePluginEnvironment,
  type BeginWriteOptions,
  type CommitWriteOptions,
  type HarnessAdapter,
  type PluginContext,
  type PluginRuntimePolicy,
  type PluginWorkerConfig,
} from "@harnessbridge/plugin-sdk";
import type { PluginInfo, PluginStatus } from "../shared/types";
import { debugLog } from "./debug-log";

interface ExternalPluginRecord {
  directory: string;
  manifest?: AdapterManifest;
  entryPath?: string;
  adapter?: HarnessAdapter;
  host?: PluginHost;
  enabled: boolean;
  status: PluginStatus;
  error?: string;
}

interface PersistedPluginState {
  version: 1;
  enabled: Record<string, boolean>;
}

export interface PluginTransportOptions {
  manifest: AdapterManifest;
  entryPath: string;
  pluginDirectory: string;
  policy: PluginRuntimePolicy;
  workerPath: string;
  nodeExecutable?: string;
  startupTimeoutMs?: number;
  spawnImpl?: typeof spawn;
  onFailure?: (failure: PluginTransportFailure) => void;
  onStderr?: (chunk: string) => void;
}

export interface PluginTransportFailure {
  reason: "crash" | "timeout" | "protocol" | "spawn";
  error: PluginError;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string;
}

export interface PluginCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  operationId?: string;
  onProgress?: (progress: Record<string, unknown>) => void;
  onLog?: (entry: Record<string, unknown>) => void;
}

export interface PluginTransport {
  start(): Promise<void>;
  request<T = unknown>(
    method: JsonRpcRequest["method"],
    params?: unknown,
    options?: PluginCallOptions,
  ): Promise<T>;
  cancel(operationId: string): Promise<unknown>;
  close(): Promise<void>;
}

export type PluginTransportFactory = (options: PluginTransportOptions) => PluginTransport;

export interface PluginManagerOptions {
  bridge: HarnessBridge;
  pluginDirectory: string;
  builtinPlugins: PluginInfo[];
  transportFactory?: PluginTransportFactory;
  workerPath?: string;
  nodeExecutable?: string;
  startupTimeoutMs?: number;
  onAdaptersChanged?: () => void;
}

interface EnabledPluginAdapter {
  manifest: AdapterManifest;
  adapter: HarnessAdapter;
}

interface PendingRequest {
  id: string;
  method: JsonRpcRequest["method"];
  operationId?: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
  abortListener?: () => void;
  signal?: AbortSignal;
  onProgress?: PluginCallOptions["onProgress"];
  onLog?: PluginCallOptions["onLog"];
}

const execFileAsync = promisify(execFile);
const MAX_RPC_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;

const requiredAdapterMethods = [
  "detect",
  "listSessions",
  "readSession",
  "planWrite",
  "beginWrite",
  "commitWrite",
  "verifySession",
  "resumePlan",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function localizedText(value: Record<string, string> | undefined, fallback: string): string {
  return value?.["zh-CN"] ?? value?.en ?? Object.values(value ?? {})[0] ?? fallback;
}

function readJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0) : [];
}

function createRuntimePolicy(manifest: AdapterManifest, pluginDirectory: string): PluginRuntimePolicy {
  const extensions = isRecord(manifest.extensions) ? manifest.extensions : {};
  const runtime = isRecord(extensions.runtime) ? extensions.runtime : {};
  const fsPolicy = isRecord(runtime.fs) ? runtime.fs : {};
  const networkPolicy = isRecord(runtime.network) ? runtime.network : {};
  const canReadFs = manifest.permissions.includes("fs.read");
  const canWriteFs = manifest.permissions.includes("fs.write");
  const dataRoot = path.join(pluginDirectory, ".harnessbridge");
  const declaredReadRoots = [
    ...stringArray(fsPolicy.read),
    ...stringArray(fsPolicy.readRoots),
    ...stringArray(extensions.fsReadRoots),
  ];
  const declaredWriteRoots = [
    ...stringArray(fsPolicy.write),
    ...stringArray(fsPolicy.writeRoots),
    ...stringArray(extensions.fsWriteRoots),
  ];
  const executableReadRoots = canReadFs && manifest.permissions.includes("process.exec")
    ? stringArray(runtime.env)
      .filter((key) => key.endsWith("_BINARY"))
      .map((key) => process.env[key]?.trim())
      .filter((value): value is string => Boolean(value))
      .map((value) => path.dirname(path.resolve(value)))
    : [];

  return {
    permissions: manifest.permissions,
    pluginRoot: pluginDirectory,
    dataRoot,
    fs: {
      readRoots: canReadFs
        ? [...declaredReadRoots.map((root) => resolveRuntimeRoot(pluginDirectory, root)), ...executableReadRoots]
        : [],
      writeRoots: canWriteFs
        ? [dataRoot, ...declaredWriteRoots.map((root) => resolveRuntimeRoot(pluginDirectory, root))]
        : [],
    },
    env: {
      inherit: manifest.permissions.includes("env.read"),
      allowedKeys: [],
    },
    network: {
      allowHosts: stringArray(networkPolicy.allowHosts),
    },
  };
}

function resolveEntrypoint(pluginDirectory: string, manifestFile: unknown): string | undefined {
  if (isRecord(manifestFile) && typeof manifestFile.entrypoint === "string") {
    const entrypoint = manifestFile.entrypoint.trim();
    if (entrypoint) return entrypoint;
  }

  const packagePath = path.join(pluginDirectory, "package.json");
  if (!existsSync(packagePath)) return undefined;
  try {
    const packageJson = readJson(packagePath);
    if (isRecord(packageJson) && typeof packageJson.main === "string") {
      const main = packageJson.main.trim();
      if (main) return main;
    }
  } catch {
    // The manifest entrypoint still works when package.json is absent or invalid.
  }
  return undefined;
}

function ensureEntrypointInside(pluginDirectory: string, entrypoint: string): string {
  const entryPath = path.resolve(pluginDirectory, entrypoint);
  const relative = path.relative(pluginDirectory, entryPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("插件入口必须位于插件目录内");
  }
  if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
    throw new Error(`插件入口不存在：${entrypoint}`);
  }
  return entryPath;
}

function safeFolderName(sourceDirectory: string, manifest: AdapterManifest): string {
  const base = path.basename(path.resolve(sourceDirectory));
  const sanitized = base
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return sanitized || manifest.id.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

type GitPlatform = "github" | "gitcode";

function parseGitRepository(input: string, platform: GitPlatform): { owner: string; repo: string; cloneUrl: string } {
  const host = platform === "gitcode" ? "gitcode.com" : "github.com";
  const label = platform === "gitcode" ? "GitCode" : "GitHub";
  const value = input.trim().replace(/\.git$/i, "").replace(/\/$/, "");
  const urlMatch = new RegExp(`^https?://${host.replace(/\./g, "\\.")}/([^/]+)/([^/#?]+)`, "i").exec(value);
  const shortMatch = /^([^/]+)\/([^/]+)$/.exec(value);
  const match = urlMatch ?? shortMatch;
  if (!match) throw new Error(`${label} 地址格式应为 https://${host}/owner/repo 或 owner/repo`);
  const owner = match[1];
  const repo = match[2];
  return { owner, repo, cloneUrl: `https://${host}/${owner}/${repo}.git` };
}

function materializeWorkerPath(workerPath: string): string {
  const resolved = path.resolve(workerPath);
  const asarMarker = `${path.sep}app.asar${path.sep}`;
  if (!resolved.includes(asarMarker)) return resolved;
  const stat = statSync(resolved);
  const digest = createHash("sha256")
    .update(resolved)
    .update(`:${stat.size}:${stat.mtimeMs}`)
    .digest("hex")
    .slice(0, 20);
  const runtimeDirectory = path.join(tmpdir(), "harnessbridge-plugin-runtime");
  const materialized = path.join(runtimeDirectory, `plugin-worker-${digest}.cjs`);
  mkdirSync(runtimeDirectory, { recursive: true });
  if (!existsSync(materialized)) {
    writeFileSync(materialized, readFileSync(resolved));
  }
  return materialized;
}

function defaultWorkerPath(): string {
  const candidates = [
    path.join(__dirname, "plugin-worker.bundle.cjs"),
    path.join(process.cwd(), "dist-electron/main/plugin-worker.bundle.cjs"),
    path.join(process.cwd(), "apps/desktop/dist-electron/main/plugin-worker.bundle.cjs"),
  ];
  const selected = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
  if (!existsSync(selected)) return selected;
  try {
    return materializeWorkerPath(selected);
  } catch {
    return selected;
  }
}

function rpcErrorToPluginError(errorValue: unknown): PluginError {
  if (!isRecord(errorValue)) {
    return new PluginError(DomainCode.INTERNAL_ERROR, "插件返回了无效 RPC 错误");
  }
  const data = isRecord(errorValue.data) ? errorValue.data : {};
  const requestedCode = typeof data.domainCode === "string" ? data.domainCode : DomainCode.INTERNAL_ERROR;
  const domainCode = (Object.values(DomainCode) as string[]).includes(requestedCode)
    ? (requestedCode as DomainCode)
    : DomainCode.INTERNAL_ERROR;
  return new PluginError(
    domainCode,
    typeof errorValue.message === "string" ? errorValue.message : "插件 RPC 调用失败",
    {
      code: typeof errorValue.code === "number" ? errorValue.code : undefined,
      retryable: data.retryable === true,
      details: isRecord(data.details) ? data.details : undefined,
      cause: errorValue,
    },
  );
}

export class StdioPluginTransport implements PluginTransport {
  private readonly options: PluginTransportOptions;
  private readonly spawnImpl: typeof spawn;
  private readonly callTimeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly decoder = new StringDecoder("utf8");
  private child?: ChildProcessWithoutNullStreams;
  private stdoutBuffer = "";
  private stderr = "";
  private started = false;
  private closed = false;
  private terminated = false;
  private closePromise?: Promise<void>;

  constructor(options: PluginTransportOptions) {
    this.options = options;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.callTimeoutMs = Math.max(1_000, Math.min(options.manifest.limits.operationTimeoutMs, 300_000));
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.closed || this.terminated) throw new PluginError(DomainCode.PLUGIN_CRASHED, "插件传输已关闭");
    this.started = true;

    const requestedWorkerPath = path.resolve(this.options.workerPath);
    const workerPath = existsSync(requestedWorkerPath) ? materializeWorkerPath(requestedWorkerPath) : requestedWorkerPath;
    if (!existsSync(workerPath)) {
      throw new PluginError(DomainCode.PLUGIN_CRASHED, `插件 worker 不存在：${workerPath}`);
    }

    const requestTimeoutMs = Math.max(1_000, Math.min(this.options.manifest.limits.operationTimeoutMs, 300_000));
    mkdirSync(this.options.policy.dataRoot, { recursive: true });
    const config: PluginWorkerConfig = {
      pluginId: this.options.manifest.id,
      entryPath: this.options.entryPath,
      manifest: this.options.manifest,
      requestTimeoutMs,
      policy: this.options.policy,
    };
    const env = sanitizePluginEnvironment(process.env, this.options.policy, {
      ELECTRON_RUN_AS_NODE: "1",
      HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG: JSON.stringify(config),
    });
    const execArgv = [
      "--no-addons",
      "--no-warnings",
      "--unhandled-rejections=strict",
      "--permission",
      `--allow-fs-read=${workerPath}`,
      `--allow-fs-read=${path.resolve(this.options.pluginDirectory)}`,
      ...this.options.policy.fs.readRoots.map((root) => `--allow-fs-read=${path.resolve(root)}`),
      ...this.options.policy.fs.writeRoots.map((root) => `--allow-fs-write=${path.resolve(root)}`),
      ...(this.options.policy.permissions.includes("process.exec") ? ["--allow-child-process"] : []),
    ];

    debugLog("plugins", "worker-spawn", {
      pluginId: this.options.manifest.id,
      workerPath,
      entryPath: this.options.entryPath,
      permissions: this.options.policy.permissions,
      readRoots: this.options.policy.fs.readRoots,
      writeRoots: this.options.policy.fs.writeRoots,
    });

    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnImpl(this.options.nodeExecutable ?? process.execPath, [...execArgv, workerPath], {
        cwd: path.resolve(this.options.pluginDirectory),
        env,
        stdio: "pipe",
        windowsHide: true,
      });
      this.child = child;
    } catch (error) {
      const pluginError = new PluginError(DomainCode.PLUGIN_CRASHED, `插件进程启动失败：${errorMessage(error)}`, { cause: error });
      this.terminate(pluginError, "spawn");
      throw pluginError;
    }

    child.once("error", (error) => {
      const pluginError = new PluginError(DomainCode.PLUGIN_CRASHED, `插件进程错误：${error.message}`, { cause: error });
      this.terminate(pluginError, "spawn");
    });
    child.once("exit", (code, signal) => this.handleExit(code, signal));
    child.stdin.on("error", (error) => {
      this.terminate(new PluginError(DomainCode.PLUGIN_CRASHED, `插件 stdin 错误：${error.message}`, { cause: error }), "crash");
    });
    child.stdout.on("error", (error) => {
      this.terminate(new PluginError(DomainCode.PLUGIN_CRASHED, `插件 stdout 错误：${error.message}`, { cause: error }), "crash");
    });
    child.stderr.on("error", (error) => {
      debugLog("plugins", "worker-stderr-stream-error", { pluginId: this.options.manifest.id, error });
    });
    child.stdout.on("data", (chunk: Buffer) => this.handleStdout(chunk));
    child.stdout.once("end", () => {
      if (this.stdoutBuffer.trim()) this.handleLine(this.stdoutBuffer);
      this.stdoutBuffer = "";
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderr = `${this.stderr}${text}`.slice(-MAX_STDERR_CHARS);
      try {
        this.options.onStderr?.(text);
      } catch (error) {
        debugLog("plugins", "worker-stderr-callback-error", { pluginId: this.options.manifest.id, error });
      }
    });

    const result = await this.request<InitializeResult>("initialize", {
      protocolVersion: "1.0",
      apiVersion: "1.0",
      irVersions: ["1.0"],
      permissions: this.options.policy.permissions,
      limits: {
        maxRpcFrameBytes: Math.min(this.options.manifest.limits.maxRpcFrameBytes, MAX_RPC_FRAME_BYTES),
        maxSessionBytes: this.options.manifest.limits.maxSessionBytes,
        maxAssetBytes: this.options.manifest.limits.maxAssetBytes,
        operationTimeoutMs: requestTimeoutMs,
      },
      hostCapabilities: [],
    }, {
      timeoutMs: this.options.startupTimeoutMs ?? 15_000,
    });

    if (result.pluginInfo.id !== this.options.manifest.id) {
      throw new PluginError(
        DomainCode.VERSION_INCOMPATIBLE,
        `插件初始化 ID 不匹配：${result.pluginInfo.id} != ${this.options.manifest.id}`,
      );
    }
  }

  request<T = unknown>(
    method: JsonRpcRequest["method"],
    params?: unknown,
    options: PluginCallOptions = {},
  ): Promise<T> {
    if (this.closed || this.terminated || !this.child) {
      return Promise.reject(new PluginError(DomainCode.PLUGIN_CRASHED, "插件进程当前不可用"));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new PluginError(DomainCode.OPERATION_CANCELLED, `${method} 已取消`));
    }

    const id = randomUUID();
    const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? this.callTimeoutMs, 300_000));
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        id,
        method,
        operationId: options.operationId,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: setTimeout(() => {
          this.terminate(
            new PluginError(DomainCode.TIMEOUT, `插件调用 ${method} 超时（${timeoutMs}ms）`, { retryable: false }),
            "timeout",
          );
        }, timeoutMs),
        signal: options.signal,
        onProgress: options.onProgress,
        onLog: options.onLog,
      };
      if (options.signal) {
        pending.abortListener = () => {
          if (this.pending.get(id) !== pending) return;
          this.pending.delete(id);
          clearTimeout(pending.timer);
          options.signal?.removeEventListener("abort", pending.abortListener!);
          if (options.operationId) void this.cancel(options.operationId).catch(() => undefined);
          reject(new PluginError(DomainCode.OPERATION_CANCELLED, `${method} 已取消`));
        };
        options.signal.addEventListener("abort", pending.abortListener, { once: true });
      }
      this.pending.set(id, pending);

      try {
        const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
        this.child!.stdin.write(frame);
      } catch (error) {
        this.settle(pending);
        reject(error);
      }
    });
  }

  async cancel(operationId: string): Promise<unknown> {
    return this.request("operation.cancel", { operationId }, { operationId });
  }

  async close(): Promise<void> {
    if (this.closed) {
      await this.closePromise;
      return;
    }
    this.closed = true;
    this.rejectAll(new PluginError(DomainCode.OPERATION_CANCELLED, "插件进程已关闭"));
    await this.closeProcess();
  }

  private handleStdout(chunk: Buffer): void {
    this.stdoutBuffer += this.decoder.write(chunk);
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_RPC_FRAME_BYTES) {
      this.terminate(
        new PluginError(DomainCode.QUOTA_EXCEEDED, "插件 RPC 输出超过帧限制"),
        "protocol",
      );
      return;
    }
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.trim()) this.handleLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    if (this.closed || this.terminated) return;
    if (Buffer.byteLength(line, "utf8") > MAX_RPC_FRAME_BYTES) {
      this.terminate(new PluginError(DomainCode.QUOTA_EXCEEDED, "插件 RPC 帧超过限制"), "protocol");
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      this.terminate(
        new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "插件 stdout 包含无效 JSON", { cause: error }),
        "protocol",
      );
      return;
    }
    if (!isRecord(value) || value.jsonrpc !== "2.0") {
      this.terminate(new PluginError(DomainCode.INVALID_NATIVE_FORMAT, "插件 RPC 帧格式无效"), "protocol");
      return;
    }

    if (typeof value.id !== "string" && typeof value.method === "string") {
      const params = isRecord(value.params) ? value.params : {};
      const operationId = typeof params.operationId === "string" ? params.operationId : undefined;
      for (const pending of this.pending.values()) {
        if (operationId && pending.operationId && operationId !== pending.operationId) continue;
        try {
          if (value.method === "progress") pending.onProgress?.(params);
          if (value.method === "log") pending.onLog?.(params);
        } catch (error) {
          debugLog("plugins", "worker-notification-callback-error", {
            pluginId: this.options.manifest.id,
            method: value.method,
            error,
          });
        }
      }
      return;
    }

    const id = typeof value.id === "string" ? value.id : undefined;
    const pending = id ? this.pending.get(id) : undefined;
    if (!pending) return;
    this.settle(pending);
    if (value.error !== undefined) {
      const error = rpcErrorToPluginError(value.error);
      pending.reject(error);
      if (error.domainCode === DomainCode.TIMEOUT || error.domainCode === DomainCode.PLUGIN_CRASHED) {
        this.terminate(error, error.domainCode === DomainCode.TIMEOUT ? "timeout" : "crash");
      }
      return;
    }
    pending.resolve(value.result);
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed || this.terminated) return;
    const detail = this.stderr.trim().split("\n").slice(-8).join("\n");
    const error = new PluginError(
      DomainCode.PLUGIN_CRASHED,
      `插件进程退出（code=${code ?? "none"}, signal=${signal ?? "none"}）${detail ? `：${detail}` : ""}`,
      { cause: { code, signal, stderr: detail } },
    );
    this.terminate(error, "crash", { exitCode: code, signal });
  }

  private terminate(
    error: PluginError,
    reason: PluginTransportFailure["reason"],
    extra: Pick<PluginTransportFailure, "exitCode" | "signal"> = {},
  ): void {
    if (this.terminated || this.closed) return;
    this.terminated = true;
    this.rejectAll(error);
    try {
      this.options.onFailure?.({ reason, error, stderr: this.stderr.trim() || undefined, ...extra });
    } catch (failure) {
      debugLog("plugins", "worker-failure-callback-error", { pluginId: this.options.manifest.id, failure });
    }
    void this.closeProcess();
  }

  private settle(pending: PendingRequest): void {
    if (this.pending.get(pending.id) !== pending) return;
    this.pending.delete(pending.id);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) {
      pending.signal.removeEventListener("abort", pending.abortListener);
    }
  }

  private rejectAll(error: PluginError): void {
    for (const pending of [...this.pending.values()]) {
      this.settle(pending);
      pending.reject(error);
    }
  }

  private closeProcess(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const child = this.child;
    if (!child) return Promise.resolve();
    this.closePromise = new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        finish();
      }, 750);
      killTimer.unref();
      child.once("exit", finish);
      try {
        child.stdin.end();
      } catch {
        // Process already exited.
      }
      try {
        child.kill();
      } catch {
        // Process already exited.
      }
      if (child.exitCode !== null || child.signalCode !== null) finish();
    });
    return this.closePromise;
  }
}

class RemotePluginAdapter implements HarnessAdapter {
  readonly manifest: AdapterManifest;
  private readonly host: PluginHost;

  constructor(manifest: AdapterManifest, host: PluginHost) {
    this.manifest = manifest;
    this.host = host;
  }

  detect(ctx: PluginContext): Promise<HarnessDetection> {
    return this.host.call("detect", undefined, ctx);
  }

  listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage> {
    return this.host.call("listSessions", { query }, ctx);
  }

  readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult> {
    return this.host.call("harness.read", { ref }, ctx);
  }

  planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan> {
    return this.host.call("harness.planWrite", { input }, ctx);
  }

  beginWrite(ctx: PluginContext, plan: WritePlan, options: BeginWriteOptions): Promise<WriteOperation> {
    return this.host.call("harness.beginWrite", {
      operationId: options.operationId,
      idempotencyKey: options.idempotencyKey,
      planHash: options.planHash,
      plan,
    }, ctx, { operationId: options.operationId, signal: options.signal });
  }

  commitWrite(ctx: PluginContext, operation: WriteOperation, options?: CommitWriteOptions): Promise<WriteResult> {
    return this.host.call("harness.commitWrite", {
      journalToken: operation.journalToken,
      planHash: options?.planHash,
    }, ctx, { operationId: operation.operationId, signal: options?.signal });
  }

  verifySession(
    ctx: PluginContext,
    ref: SessionRef,
    expected?: { planHash?: string; sourceRevisionHash?: string },
  ): Promise<VerificationReport> {
    return this.host.call("harness.verify", { ref, expected }, ctx);
  }

  resumePlan(
    ctx: PluginContext,
    ref: SessionRef,
    options?: { mode?: "native" | "handoff" | "resume" | "archive"; dryRun?: boolean },
  ): Promise<ResumePlan> {
    return this.host.call("harness.resume.plan", { ref, mode: options?.mode, dryRun: options?.dryRun }, ctx);
  }

  rollbackWrite(ctx: PluginContext, operation: WriteOperation): Promise<{ ok: boolean; operationId: string }> {
    return this.host.call("harness.rollbackWrite", {
      operationId: operation.operationId,
      journalToken: operation.journalToken,
    }, ctx, { operationId: operation.operationId });
  }

  operationStatus(ctx: PluginContext, operationId: string): Promise<OperationStatus> {
    return this.host.call("operation.status", { operationId }, ctx, { operationId });
  }

  cancelOperation(ctx: PluginContext, operationId: string): Promise<{ ok: boolean; operationId: string }> {
    return this.host.call("operation.cancel", { operationId }, ctx, { operationId });
  }

  dispose(): Promise<void> {
    return this.host.dispose();
  }
}

export class PluginHost {
  readonly adapter: HarnessAdapter;
  private readonly transport: PluginTransport;
  private readonly timeoutMs: number;
  private disposed = false;

  constructor(options: PluginTransportOptions & { transportFactory?: PluginTransportFactory }) {
    const factory = options.transportFactory ?? ((transportOptions) => new StdioPluginTransport(transportOptions));
    this.transport = factory(options);
    this.adapter = new RemotePluginAdapter(options.manifest, this);
    this.timeoutMs = Math.max(1_000, Math.min(options.manifest.limits.operationTimeoutMs, 300_000));
  }

  start(): Promise<void> {
    return this.transport.start();
  }

  call<T = unknown>(
    method: JsonRpcRequest["method"],
    params: unknown,
    ctx: PluginContext,
    options: Pick<PluginCallOptions, "operationId" | "signal"> = {},
  ): Promise<T> {
    const signals = [ctx.signal, options.signal].filter((signal): signal is AbortSignal => Boolean(signal));
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    return this.transport.request<T>(method, params, {
      timeoutMs: this.timeoutMs,
      signal,
      operationId: options.operationId,
      onProgress: (progress) => {
        const phase = typeof progress.phase === "string" ? progress.phase : "working";
        ctx.reportProgress({
          operationId: typeof progress.operationId === "string" ? progress.operationId : options.operationId,
          phase,
          completed: typeof progress.completed === "number" ? progress.completed : undefined,
          total: typeof progress.total === "number" ? progress.total : undefined,
          message: typeof progress.message === "string" ? progress.message : undefined,
          data: isRecord(progress.data) ? progress.data : undefined,
        });
      },
      onLog: (entry) => {
        const level = entry.level === "debug" || entry.level === "info" || entry.level === "warn" || entry.level === "error"
          ? entry.level
          : "info";
        const message = typeof entry.message === "string" ? entry.message : "";
        ctx.log[level](message, isRecord(entry.data) ? entry.data : undefined);
      },
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await this.transport.request("dispose", {}, { timeoutMs: Math.min(this.timeoutMs, 5_000) });
    } finally {
      await this.transport.close();
    }
  }
}

export class PluginManager {
  private readonly bridge: HarnessBridge;
  private readonly pluginDirectory: string;
  private readonly builtinPlugins: PluginInfo[];
  private readonly records: ExternalPluginRecord[] = [];
  private readonly statePath: string;
  private readonly transportFactory?: PluginTransportFactory;
  private readonly workerPath: string;
  private readonly nodeExecutable?: string;
  private readonly startupTimeoutMs?: number;
  private readonly onAdaptersChanged?: () => void;
  private enabledState: Record<string, boolean> = {};
  private initialized = false;

  constructor(options: PluginManagerOptions) {
    this.bridge = options.bridge;
    this.pluginDirectory = path.resolve(options.pluginDirectory);
    this.builtinPlugins = options.builtinPlugins;
    this.transportFactory = options.transportFactory;
    this.workerPath = options.workerPath ?? defaultWorkerPath();
    this.nodeExecutable = options.nodeExecutable;
    this.startupTimeoutMs = options.startupTimeoutMs;
    this.onAdaptersChanged = options.onAdaptersChanged;
    this.statePath = path.join(this.pluginDirectory, "plugin-state.json");
  }

  get directory(): string {
    return this.pluginDirectory;
  }

  async dispose(): Promise<void> {
    await Promise.all(this.records.map(async (record) => {
      if (!record.host) return;
      try {
        await record.host.dispose();
      } catch (error) {
        debugLog("plugins", "dispose-error", { pluginId: record.manifest?.id, error: String(error) });
      }
    }));
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    mkdirSync(this.pluginDirectory, { recursive: true });
    this.enabledState = this.readState();

    const entries = readdirSync(this.pluginDirectory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const record = this.inspectPlugin(path.join(this.pluginDirectory, entry.name));
      this.records.push(record);
      if (record.status === "error" || !record.enabled) {
        if (record.status !== "error") record.status = "disabled";
        continue;
      }
      await this.tryLoad(record);
    }
  }

  list(): PluginInfo[] {
    return [
      ...this.builtinPlugins.map((plugin) => structuredClone(plugin)),
      ...this.records.map((record) => this.recordToInfo(record)),
    ];
  }

  listEnabledAdapters(): EnabledPluginAdapter[] {
    return this.records.flatMap((record) =>
      record.adapter && record.manifest
        ? [{ manifest: record.manifest, adapter: record.adapter }]
        : [],
    );
  }

  async install(sourceDirectory: string, folderName?: string): Promise<PluginInfo> {
    return this.installFromDirectory(sourceDirectory, folderName);
  }

  async installFromGitHub(input: string): Promise<PluginInfo> {
    return this.installFromGit(input, "github");
  }

  async installFromGitCode(input: string): Promise<PluginInfo> {
    return this.installFromGit(input, "gitcode");
  }

  private async installFromGit(input: string, platform: GitPlatform): Promise<PluginInfo> {
    const repository = parseGitRepository(input, platform);
    const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "harnessbridge-plugin-"));
    debugLog("plugins", "github-clone-start", { input, repository, temporaryDirectory });
    try {
      await execFileAsync(
        "git",
        ["clone", "--depth", "1", repository.cloneUrl, temporaryDirectory],
        { windowsHide: true },
      );
      debugLog("plugins", "github-clone-complete", { repository, temporaryDirectory });
      return await this.installFromDirectory(temporaryDirectory, repository.repo);
    } catch (error) {
      if (error instanceof Error && /git/i.test(error.message)) {
        throw new Error(`GitHub 插件下载失败：${error.message}`);
      }
      throw error;
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }

  private discoverPluginDirectories(sourcePath: string): string[] {
    const found: string[] = [];
    const walk = (directory: string, depth: number) => {
      if (depth > 5) return;
      if (existsSync(path.join(directory, "plugin.json"))) {
        found.push(directory);
        return;
      }
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || [".git", "node_modules", "dist", "bin", "obj"].includes(entry.name)) continue;
        walk(path.join(directory, entry.name), depth + 1);
      }
    };
    walk(sourcePath, 0);
    return found;
  }

  private async installFromDirectory(sourceDirectory: string, folderName?: string): Promise<PluginInfo> {
    debugLog("plugins", "install-directory-start", { sourceDirectory, folderName });
    const sourcePath = path.resolve(sourceDirectory);
    if (!existsSync(sourcePath) || !statSync(sourcePath).isDirectory()) {
      throw new Error("请选择一个插件文件夹或包含多个插件的仓库目录");
    }

    const pluginDirectories = this.discoverPluginDirectories(sourcePath);
    if (pluginDirectories.length === 0) {
      throw new Error("目录中没有找到 plugin.json；支持单插件目录或多插件仓库");
    }
    const inspected = pluginDirectories.map((directory) => ({ directory, plugin: this.inspectPlugin(directory) }));
    const invalid = inspected.find((item) => item.plugin.status === "error" || !item.plugin.manifest);
    if (invalid) {
      throw new Error(`插件目录无效：${invalid.plugin.error ?? "缺少有效 manifest"}`);
    }

    const installed: PluginInfo[] = [];
    for (const item of inspected) {
      const manifest = item.plugin.manifest;
      if (!manifest) continue;
      const baseName = folderName ?? safeFolderName(sourcePath, manifest);
      const destinationName = inspected.length > 1
        ? `${baseName}-${safeFolderName(item.directory, manifest)}`
        : baseName;
      const destination = path.join(this.pluginDirectory, destinationName);
      if (existsSync(destination)) {
        throw new Error(`插件目录中已存在同名文件夹：${destinationName}`);
      }
      mkdirSync(this.pluginDirectory, { recursive: true });
      cpSync(item.directory, destination, {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: (source) => path.basename(source) !== ".git",
      });
      debugLog("plugins", "install-directory-copied", { sourcePath: item.directory, destination });
      const record = this.inspectPlugin(destination);
      record.enabled = true;
      if (record.manifest) this.enabledState[record.manifest.id] = true;
      this.records.push(record);
      if (record.status !== "error") await this.tryLoad(record);
      installed.push(this.recordToInfo(record));
    }
    this.persistState();
    return installed[0];
  }

  async setEnabled(pluginId: string, enabled: boolean): Promise<PluginInfo> {
    const record = this.records.find((item) => item.manifest?.id === pluginId);
    if (!record) throw new Error(`未找到外部插件：${pluginId}`);
    if (!record.manifest || !record.entryPath) {
      throw new Error(record.error ?? "插件清单或入口无效");
    }

    record.enabled = enabled;
    this.enabledState[pluginId] = enabled;

    if (!enabled) {
      await this.unload(record);
      record.status = "disabled";
      record.error = undefined;
      this.persistState();
      return this.recordToInfo(record);
    }

    if (!record.adapter) await this.tryLoad(record);
    else record.status = "enabled";
    this.persistState();
    return this.recordToInfo(record);
  }

  private inspectPlugin(pluginDirectory: string): ExternalPluginRecord {
    const record: ExternalPluginRecord = {
      directory: path.resolve(pluginDirectory),
      enabled: true,
      status: "error",
    };

    try {
      const manifestPath = path.join(pluginDirectory, "plugin.json");
      if (!existsSync(manifestPath)) throw new Error("缺少 plugin.json");
      const manifestFile = readJson(manifestPath);
      const manifest = ManifestSchema.parse(manifestFile);
      const entrypoint = resolveEntrypoint(pluginDirectory, manifestFile);
      if (!entrypoint) throw new Error("缺少 plugin.json.entrypoint 或 package.json.main");

      record.manifest = manifest;
      record.entryPath = ensureEntrypointInside(pluginDirectory, entrypoint);
      record.enabled = this.enabledState[manifest.id] ?? true;
      record.status = record.enabled ? "enabled" : "disabled";
      record.error = undefined;
    } catch (error) {
      record.status = "error";
      record.error = errorMessage(error);
    }

    return record;
  }

  private async tryLoad(record: ExternalPluginRecord): Promise<void> {
    if (!record.manifest || !record.entryPath) {
      record.status = "error";
      record.error = record.error ?? "插件清单或入口无效";
      return;
    }

    try {
      debugLog("plugins", "load-start", { pluginId: record.manifest.id, entryPath: record.entryPath });
      const policy = createRuntimePolicy(record.manifest, record.directory);
      const host = new PluginHost({
        manifest: record.manifest,
        entryPath: record.entryPath,
        pluginDirectory: record.directory,
        policy,
        workerPath: this.workerPath,
        nodeExecutable: this.nodeExecutable,
        startupTimeoutMs: this.startupTimeoutMs,
        transportFactory: this.transportFactory,
        onFailure: (failure) => this.handleRuntimeFailure(record, host, failure),
      });
      record.host = host;
      await host.start();
      if (record.host !== host) {
        await host.dispose();
        return;
      }
      this.bridge.registerAdapter(host.adapter);
      record.adapter = host.adapter;
      record.status = "enabled";
      record.error = undefined;
      debugLog("plugins", "load-complete", { pluginId: record.manifest.id, runtime: "child-process" });
    } catch (error) {
      record.adapter = undefined;
      record.status = "error";
      record.error = errorMessage(error);
      debugLog("plugins", "load-error", { pluginId: record.manifest.id, error });
    }
  }

  private handleRuntimeFailure(
    record: ExternalPluginRecord,
    host: PluginHost,
    failure: PluginTransportFailure,
  ): void {
    if (record.host !== host) return;
    record.host = undefined;
    record.adapter = undefined;
    record.enabled = false;
    record.status = "error";
    record.error = `${failure.error.message}（已自动禁用）`;
    if (record.manifest) {
      this.bridge.registry.unregister(record.manifest.id);
    }
    debugLog("plugins", "worker-auto-disabled", {
      pluginId: record.manifest?.id,
      reason: failure.reason,
      error: failure.error,
    });
    try {
      this.onAdaptersChanged?.();
    } catch (error) {
      debugLog("plugins", "adapters-changed-callback-error", { pluginId: record.manifest?.id, error });
    }
  }

  private async unload(record: ExternalPluginRecord): Promise<void> {
    const host = record.host;
    const adapter = record.adapter;
    record.host = undefined;
    record.adapter = undefined;
    if (record.manifest) this.bridge.registry.unregister(record.manifest.id);
    if (host) {
      try {
        await host.dispose();
      } catch {
        // Disabling remains successful even when plugin cleanup fails.
      }
      return;
    }
    try {
      await adapter?.dispose?.();
    } catch {
      // Disabling remains successful even when plugin cleanup fails.
    }
  }

  private recordToInfo(record: ExternalPluginRecord): PluginInfo {
    const manifest = record.manifest;
    const fallbackName = path.basename(record.directory);
    return {
      id: manifest?.id ?? fallbackName,
      name: manifest ? localizedText(manifest.name, manifest.id) : fallbackName,
      version: manifest?.version ?? "unknown",
      description: manifest ? localizedText(manifest.description, "") || undefined : undefined,
      source: "external",
      enabled: record.enabled,
      status: record.status,
      canToggle: Boolean(manifest && record.entryPath),
      capabilities: manifest ? [...manifest.capabilities] : [],
      directory: record.directory,
      path: record.directory,
      error: record.error,
    };
  }

  private readState(): Record<string, boolean> {
    try {
      const parsed = readJson(this.statePath);
      if (
        isRecord(parsed) &&
        parsed.version === 1 &&
        isRecord(parsed.enabled)
      ) {
        return Object.fromEntries(
          Object.entries(parsed.enabled).filter((entry): entry is [string, boolean] =>
            typeof entry[1] === "boolean",
          ),
        );
      }
    } catch {
      // First run or unreadable state: enable external plugins by default.
    }
    return {};
  }

  private persistState(): void {
    try {
      mkdirSync(this.pluginDirectory, { recursive: true });
      const state: PersistedPluginState = { version: 1, enabled: this.enabledState };
      const temporaryPath = `${this.statePath}.tmp`;
      writeFileSync(temporaryPath, JSON.stringify(state, null, 2), "utf8");
      renameSync(temporaryPath, this.statePath);
    } catch {
      // Plugin state persistence is best-effort and must not break the app.
    }
  }
}
