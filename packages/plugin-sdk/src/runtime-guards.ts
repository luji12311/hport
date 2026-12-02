import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import dgram from "node:dgram";
import dns from "node:dns";
import childProcess from "node:child_process";
import workerThreads from "node:worker_threads";
import inspector from "node:inspector";
import v8 from "node:v8";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Permission } from "@harnessbridge/protocol";
import { DomainCode, PluginError } from "./errors.js";

export interface PluginRuntimePolicy {
  permissions: readonly Permission[];
  pluginRoot: string;
  dataRoot: string;
  fs: {
    readRoots: readonly string[];
    writeRoots: readonly string[];
  };
  env: {
    inherit: boolean;
    allowedKeys: readonly string[];
  };
  network: {
    allowHosts: readonly string[];
  };
}

export interface PluginWorkerConfig {
  pluginId: string;
  entryPath: string;
  manifest: import("@harnessbridge/protocol").AdapterManifest;
  requestTimeoutMs: number;
  policy: PluginRuntimePolicy;
}

const SAFE_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
] as const;

const BLOCKED_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "NODE_PATH",
  "ELECTRON_RUN_AS_NODE",
  "HARNESSBRIDGE_PLUGIN_RUNTIME_CONFIG",
]);

const originalFs = {
  constants: fs.constants,
  existsSync: fs.existsSync,
  lstatSync: fs.lstatSync,
  readlinkSync: fs.readlinkSync,
  realpathSync: fs.realpathSync,
};

const processInternals = process as unknown as {
  binding: (name: string) => unknown;
  _linkedBinding?: (name: string) => unknown;
  dlopen: (...args: unknown[]) => unknown;
};
const originalBinding = processInternals.binding;
const originalLinkedBinding = processInternals._linkedBinding;

function denied(message: string): PluginError {
  return new PluginError(DomainCode.PERMISSION_DENIED, message, { retryable: false });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeForComparison(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  const normalized = normalizeForComparison(relative);
  return normalized !== ".." && !normalized.startsWith(`..${path.sep}`);
}

export function resolveRuntimeRoot(pluginRoot: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("运行时 fs 根路径为空");
  if (trimmed === "~") return path.resolve(process.env.HOME ?? process.env.USERPROFILE ?? pluginRoot);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(process.env.HOME ?? process.env.USERPROFILE ?? pluginRoot, trimmed.slice(2));
  }
  return path.resolve(pluginRoot, trimmed);
}

export function sanitizePluginEnvironment(
  source: NodeJS.ProcessEnv,
  policy: Pick<PluginRuntimePolicy, "env">,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const allowed = new Set<string>([...SAFE_ENV_KEYS, ...policy.env.allowedKeys]);
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || BLOCKED_ENV_KEYS.has(key)) continue;
    if (!policy.env.inherit && !allowed.has(key)) continue;
    result[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function canonicalizeExistingRoot(root: string): string {
  const resolved = path.resolve(root);
  try {
    return originalFs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function nearestExistingPath(target: string): string {
  let current = path.resolve(target);
  while (true) {
    try {
      originalFs.realpathSync(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

function canonicalTarget(target: string, depth = 0): string {
  if (depth > 40) throw denied("插件文件符号链接层级过深");
  const resolved = path.resolve(target);
  try {
    return originalFs.realpathSync(resolved);
  } catch {
    try {
      if (originalFs.lstatSync(resolved).isSymbolicLink()) {
        const link = originalFs.readlinkSync(resolved);
        return canonicalTarget(path.resolve(path.dirname(resolved), link), depth + 1);
      }
    } catch (error) {
      if (error instanceof PluginError) throw error;
      // Fall through to the nearest existing ancestor for ordinary missing paths.
    }
    const existing = nearestExistingPath(resolved);
    const realExisting = originalFs.realpathSync(existing);
    return path.join(realExisting, path.relative(existing, resolved));
  }
}

function pathFromInput(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (Buffer.isBuffer(input)) return input.toString("utf8");
  if (input instanceof URL) {
    if (input.protocol !== "file:") throw denied("插件运行时只允许 file: 文件路径");
    return fileURLToPath(input);
  }
  return undefined;
}

function assertNetworkHost(host: string | undefined): void {
  const allowlist = networkAllowHosts;
  if (!allowlist.length) return;
  if (!host) throw denied("插件网络访问缺少目标主机");
  const normalized = host.toLowerCase().replace(/\.$/, "");
  const allowed = allowlist.some((entry) => {
    const candidate = entry.toLowerCase().replace(/\.$/, "");
    return normalized === candidate || normalized.endsWith(`.${candidate}`);
  });
  if (!allowed) throw denied(`插件网络主机未授权：${host}`);
}

function networkTarget(input: unknown): string | undefined {
  if (typeof input === "string" || input instanceof URL) {
    try {
      const url = new URL(String(input));
      if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ws:" && url.protocol !== "wss:") {
        throw denied(`插件网络协议未授权：${url.protocol}`);
      }
      return url.hostname;
    } catch (error) {
      if (error instanceof PluginError) throw error;
      throw denied("插件网络地址无效");
    }
  }
  if (input && typeof input === "object") {
    const value = input as Record<string, unknown>;
    const host = value.hostname ?? value.host;
    if (typeof host === "string") return host;
  }
  return undefined;
}

function assertNetworkAllowed(input?: unknown): void {
  if (!permissions.has("network.http")) throw denied("插件缺少 network.http 权限");
  assertNetworkHost(networkTarget(input));
}

function assertProcessExecAllowed(): void {
  if (!permissions.has("process.exec")) throw denied("插件缺少 process.exec 权限");
}

let permissions = new Set<Permission>();
let networkAllowHosts: string[] = [];
let readRoots: string[] = [];
let writeRoots: string[] = [];
let allowedFileDescriptors = new Set<number>([0, 1, 2]);

function assertFileDescriptor(fd: number, mode: "read" | "write"): void {
  if (allowedFileDescriptors.has(fd)) return;
  throw denied(`插件文件描述符未授权：${fd}`);
}

function assertPathAllowed(input: unknown, mode: "read" | "write"): void {
  if (typeof input === "number") {
    assertFileDescriptor(input, mode);
    return;
  }
  const value = pathFromInput(input);
  if (value === undefined) throw denied("插件文件路径无效");
  const resolved = path.resolve(value);
  const roots = mode === "read" ? readRoots : writeRoots;
  const lexicalAllowed = roots.some((root) => isPathInside(root, resolved));
  if (!lexicalAllowed) {
    throw denied(`插件文件路径越界（${mode}）：${resolved}`);
  }
  const canonical = canonicalTarget(resolved);
  const canonicalAllowed = roots.some((root) => isPathInside(canonicalizeExistingRoot(root), canonical));
  if (!canonicalAllowed) {
    throw denied(`插件文件真实路径越界（${mode}）：${resolved}`);
  }
}

interface PathArgumentSpec {
  index: number;
  mode: "read" | "write";
}

const singlePathReadMethods = new Set([
  "access",
  "accessSync",
  "existsSync",
  "glob",
  "globSync",
  "lstat",
  "lstatSync",
  "opendir",
  "opendirSync",
  "readdir",
  "readdirSync",
  "readFile",
  "readFileSync",
  "readlink",
  "readlinkSync",
  "realpath",
  "realpathSync",
  "stat",
  "statSync",
  "statfs",
  "statfsSync",
  "watch",
  "watchFile",
]);

const singlePathWriteMethods = new Set([
  "appendFile",
  "appendFileSync",
  "chmod",
  "chmodSync",
  "chown",
  "chownSync",
  "lchmod",
  "lchmodSync",
  "lchown",
  "lchownSync",
  "lutimes",
  "lutimesSync",
  "mkdir",
  "mkdirSync",
  "mkdtemp",
  "mkdtempSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "truncate",
  "truncateSync",
  "unlink",
  "unlinkSync",
  "utimes",
  "utimesSync",
  "writeFile",
  "writeFileSync",
]);

const fileDescriptorReadMethods = new Set(["read", "readSync", "readv", "readvSync", "fstat", "fstatSync"]);
const fileDescriptorWriteMethods = new Set(["write", "writeSync", "writev", "writevSync", "fchmod", "fchmodSync", "fchown", "fchownSync", "ftruncate", "ftruncateSync", "futimes", "futimesSync"]);
const guardableFsMethods = new Set([
  ...singlePathReadMethods,
  ...singlePathWriteMethods,
  ...fileDescriptorReadMethods,
  ...fileDescriptorWriteMethods,
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "rename",
  "renameSync",
  "link",
  "linkSync",
  "symlink",
  "symlinkSync",
  "open",
  "openSync",
  "close",
  "closeSync",
  "createReadStream",
  "createWriteStream",
]);

function pathArgumentSpecs(name: string, args: unknown[]): PathArgumentSpec[] {
  if (singlePathReadMethods.has(name)) return [{ index: 0, mode: "read" }];
  if (singlePathWriteMethods.has(name)) return [{ index: 0, mode: "write" }];
  if (name === "copyFile" || name === "copyFileSync" || name === "cp" || name === "cpSync") {
    return [{ index: 0, mode: "read" }, { index: 1, mode: "write" }];
  }
  if (name === "rename" || name === "renameSync") {
    return [{ index: 0, mode: "write" }, { index: 1, mode: "write" }];
  }
  if (name === "link" || name === "linkSync") {
    return [{ index: 0, mode: "read" }, { index: 1, mode: "write" }];
  }
  if (name === "symlink" || name === "symlinkSync") return [{ index: 1, mode: "write" }];
  if (name === "open" || name === "openSync") {
    const flags = args[1];
    if (typeof flags === "string") {
      if (flags.includes("+")) return [{ index: 0, mode: "read" }, { index: 0, mode: "write" }];
      if (/[wa]/.test(flags)) return [{ index: 0, mode: "write" }];
    }
    if (typeof flags === "number") {
      const accessMode = flags & 3;
      if (accessMode === (originalFs.constants.O_RDWR ?? 2)) {
        return [{ index: 0, mode: "read" }, { index: 0, mode: "write" }];
      }
      if (accessMode === (originalFs.constants.O_WRONLY ?? 1)) return [{ index: 0, mode: "write" }];
    }
    return [{ index: 0, mode: "read" }];
  }
  if (name === "createReadStream") {
    const options = args[1];
    if (options && typeof options === "object" && typeof (options as { fd?: unknown }).fd === "number") {
      return [{ index: 1, mode: "read" }];
    }
    return [{ index: 0, mode: "read" }];
  }
  if (name === "createWriteStream") {
    const options = args[1];
    if (options && typeof options === "object" && typeof (options as { fd?: unknown }).fd === "number") {
      return [{ index: 1, mode: "write" }];
    }
    return [{ index: 0, mode: "write" }];
  }
  if (fileDescriptorReadMethods.has(name)) return [{ index: 0, mode: "read" }];
  if (fileDescriptorWriteMethods.has(name)) return [{ index: 0, mode: "write" }];
  return [];
}

function wrapFsModule(target: Record<string, unknown>, promiseModule: boolean): void {
  for (const name of guardableFsMethods) {
    const value = target[name];
    if (typeof value !== "function") continue;
    if ((value as unknown as { __harnessbridgeGuard?: boolean }).__harnessbridgeGuard) continue;
    const original = value as (...args: unknown[]) => unknown;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      if (name === "open" || name === "openSync") {
        for (const spec of pathArgumentSpecs(name, args)) assertPathAllowed(args[spec.index], spec.mode);
      } else if (name === "createReadStream" || name === "createWriteStream") {
        for (const spec of pathArgumentSpecs(name, args)) {
          const input = args[spec.index];
          if (spec.index === 1 && input && typeof input === "object") {
            const fd = (input as { fd?: unknown }).fd;
            if (typeof fd === "number") assertFileDescriptor(fd, spec.mode);
            continue;
          }
          assertPathAllowed(input, spec.mode);
        }
      } else {
        for (const spec of pathArgumentSpecs(name, args)) assertPathAllowed(args[spec.index], spec.mode);
      }

      if (name === "openSync") {
        const fd = original.apply(this, args) as number;
        allowedFileDescriptors.add(fd);
        return fd;
      }
      if (name === "closeSync") {
        const fd = args[0];
        const result = original.apply(this, args);
        if (typeof fd === "number") allowedFileDescriptors.delete(fd);
        return result;
      }
      if (name === "open") {
        if (promiseModule) {
          const result = original.apply(this, args);
          if (result && typeof (result as Promise<unknown>).then === "function") {
            return (result as Promise<{ fd?: number }>).then((handle) => {
              if (typeof handle.fd === "number") allowedFileDescriptors.add(handle.fd);
              return handle;
            });
          }
          return result;
        }
        const callback = args[args.length - 1];
        if (typeof callback === "function") {
          args[args.length - 1] = (error: unknown, fd: unknown) => {
            if (!error && typeof fd === "number") allowedFileDescriptors.add(fd);
            (callback as (error: unknown, fd: unknown) => void)(error, fd);
          };
        }
        return original.apply(this, args);
      }
      if (name === "close" && !promiseModule) {
        const callback = args[args.length - 1];
        const fd = args[0];
        if (typeof callback === "function") {
          args[args.length - 1] = (error: unknown) => {
            if (!error && typeof fd === "number") allowedFileDescriptors.delete(fd);
            (callback as (error: unknown) => void)(error);
          };
        }
      }
      return original.apply(this, args);
    };
    Object.defineProperty(wrapped, "__harnessbridgeGuard", { value: true });
    target[name] = wrapped;
  }
}

function patchFs(): void {
  wrapFsModule(fs as unknown as Record<string, unknown>, false);
  wrapFsModule(fsp as unknown as Record<string, unknown>, true);
}

function patchNetwork(): void {
  const globals = globalThis as unknown as Record<string, unknown>;
  if (typeof globals.fetch === "function") {
    const original = globals.fetch as (input: unknown, init?: unknown) => unknown;
    globals.fetch = function (input: unknown, init?: unknown) {
      assertNetworkAllowed(input);
      return original(input, init);
    };
  }
  for (const key of ["WebSocket", "EventSource"]) {
    if (typeof globals[key] !== "function") continue;
    const Original = globals[key] as new (...args: unknown[]) => object;
    globals[key] = new Proxy(Original, {
      construct(target, args, newTarget) {
        assertNetworkAllowed(args[0]);
        return Reflect.construct(target, args, newTarget);
      },
    });
  }

  for (const moduleValue of [http, https]) {
    const target = moduleValue as unknown as Record<string, unknown>;
    for (const name of ["request", "get"]) {
      const original = target[name];
      if (typeof original !== "function") continue;
      target[name] = function (this: unknown, ...args: unknown[]) {
        assertNetworkAllowed(args[0]);
        return (original as (...values: unknown[]) => unknown).apply(this, args);
      };
    }
    const Server = target.Server as { prototype?: Record<string, unknown> } | undefined;
    const listen = Server?.prototype?.listen;
    if (typeof listen === "function") {
      Server!.prototype!.listen = function (this: unknown, ...args: unknown[]) {
        assertNetworkAllowed(args[0]);
        return (listen as (...values: unknown[]) => unknown).apply(this, args);
      };
    }
  }

  const http2Target = http2 as unknown as Record<string, unknown>;
  const http2Connect = http2Target.connect;
  if (typeof http2Connect === "function") {
    http2Target.connect = function (this: unknown, ...args: unknown[]) {
      assertNetworkAllowed(args[0]);
      return (http2Connect as (...values: unknown[]) => unknown).apply(this, args);
    };
  }
  for (const name of ["createServer", "createSecureServer"]) {
    const original = http2Target[name];
    if (typeof original !== "function") continue;
    http2Target[name] = function (this: unknown, ...args: unknown[]) {
      assertNetworkAllowed();
      return (original as (...values: unknown[]) => unknown).apply(this, args);
    };
  }

  const netTarget = net as unknown as Record<string, unknown>;
  for (const name of ["connect", "createConnection"]) {
    const original = netTarget[name];
    if (typeof original !== "function") continue;
    netTarget[name] = function (this: unknown, ...args: unknown[]) {
      assertNetworkAllowed(args[0]);
      return (original as (...values: unknown[]) => unknown).apply(this, args);
    };
  }
  const NetSocket = net.Socket as unknown as { prototype: Record<string, unknown> };
  const socketConnect = NetSocket.prototype.connect;
  if (typeof socketConnect === "function") {
    NetSocket.prototype.connect = function (this: unknown, ...args: unknown[]) {
      assertNetworkAllowed(args[0]);
      return (socketConnect as (...values: unknown[]) => unknown).apply(this, args);
    };
  }
  const NetServer = net.Server as unknown as { prototype: Record<string, unknown> };
  const netListen = NetServer.prototype.listen;
  if (typeof netListen === "function") {
    NetServer.prototype.listen = function (this: unknown, ...args: unknown[]) {
      assertNetworkAllowed(args[0]);
      return (netListen as (...values: unknown[]) => unknown).apply(this, args);
    };
  }

  const tlsTarget = tls as unknown as Record<string, unknown>;
  const tlsConnect = tlsTarget.connect;
  if (typeof tlsConnect === "function") {
    tlsTarget.connect = function (this: unknown, ...args: unknown[]) {
      assertNetworkAllowed(args[0]);
      return (tlsConnect as (...values: unknown[]) => unknown).apply(this, args);
    };
  }

  const dgramTarget = dgram as unknown as Record<string, unknown>;
  const createSocket = dgramTarget.createSocket;
  if (typeof createSocket === "function") {
    dgramTarget.createSocket = function (this: unknown, ...args: unknown[]) {
      assertNetworkAllowed();
      return (createSocket as (...values: unknown[]) => unknown).apply(this, args);
    };
  }
  const DgramSocket = dgram.Socket as unknown as { prototype: Record<string, unknown> };
  const bind = DgramSocket.prototype.bind;
  if (typeof bind === "function") {
    DgramSocket.prototype.bind = function (this: unknown, ...args: unknown[]) {
      assertNetworkAllowed();
      return (bind as (...values: unknown[]) => unknown).apply(this, args);
    };
  }

  const dnsTarget = dns as unknown as Record<string, unknown>;
  const dnsPromises = isRecord(dnsTarget.promises) ? dnsTarget.promises : undefined;
  for (const target of [dnsTarget, dnsPromises]) {
    if (!target) continue;
    for (const name of ["lookup", "resolve", "resolve4", "resolve6", "reverse"]) {
      const original = target[name];
      if (typeof original !== "function") continue;
      target[name] = function (this: unknown, ...args: unknown[]) {
        assertNetworkAllowed();
        return (original as (...values: unknown[]) => unknown).apply(this, args);
      };
    }
  }
}

function patchChildProcess(): void {
  const target = childProcess as unknown as Record<string, unknown>;
  for (const name of ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"]) {
    const original = target[name];
    if (typeof original !== "function") continue;
    target[name] = function (this: unknown, ...args: unknown[]) {
      assertProcessExecAllowed();
      return (original as (...values: unknown[]) => unknown).apply(this, args);
    };
  }
}

function patchEscapeHatches(): void {
  processInternals.dlopen = function () {
    throw denied("插件运行时禁止加载原生 addon");
  };
  const originalKill = process.kill.bind(process);
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (!permissions.has("process.exec")) throw denied("插件缺少 process.exec 权限");
    if (pid === process.ppid) throw denied("插件禁止向宿主进程发送信号");
    return originalKill(pid, signal);
  }) as typeof process.kill;
  const originalChdir = process.chdir.bind(process);
  process.chdir = ((directory: string) => {
    assertPathAllowed(directory, "read");
    return originalChdir(directory);
  }) as typeof process.chdir;

  const inspectorTarget = inspector as unknown as Record<string, unknown>;
  inspectorTarget.open = function () {
    throw denied("插件运行时禁止打开 inspector");
  };
  inspectorTarget.Session = class DisabledInspectorSession {
    constructor() {
      throw denied("插件运行时禁止创建 inspector session");
    }
  };

  const v8Target = v8 as unknown as Record<string, unknown>;
  const writeHeapSnapshot = v8Target.writeHeapSnapshot;
  if (typeof writeHeapSnapshot === "function") {
    v8Target.writeHeapSnapshot = function (this: unknown, ...args: unknown[]) {
      assertPathAllowed(args[0], "write");
      return (writeHeapSnapshot as (...values: unknown[]) => unknown).apply(this, args);
    };
  }

  if (process.report && typeof process.report.writeReport === "function") {
    const reportTarget = process.report as unknown as { writeReport: (...args: unknown[]) => unknown };
    const originalWriteReport = reportTarget.writeReport.bind(process.report);
    reportTarget.writeReport = (...args: unknown[]) => {
      const filename = args[1];
      if (typeof filename === "string") assertPathAllowed(filename, "write");
      return originalWriteReport(...args);
    };
  }
  const blockedBindings = new Set([
    "fs",
    "fs_dir_wrapper",
    "tcp_wrap",
    "pipe_wrap",
    "udp_wrap",
    "child_process",
    "spawn_sync",
    "simdjson",
    "cares_wrap",
  ]);
  processInternals.binding = function (this: unknown, name: string) {
    if (blockedBindings.has(name)) throw denied(`插件底层绑定未授权：${name}`);
    return (originalBinding as (value: string) => unknown).call(this, name);
  };
  if (originalLinkedBinding) {
    processInternals._linkedBinding = function (this: unknown, name: string) {
      if (blockedBindings.has(name)) throw denied(`插件底层绑定未授权：${name}`);
      return (originalLinkedBinding as (value: string) => unknown).call(this, name);
    };
  }

  const workerTarget = workerThreads as unknown as Record<string, unknown>;
  workerTarget.Worker = class DisabledWorker {
    constructor() {
      throw denied("插件运行时禁止创建 worker thread");
    }
  };

  if (!permissions.has("env.read") && process.report && typeof process.report.getReport === "function") {
    const getReport = process.report.getReport.bind(process.report);
    process.report.getReport = ((...args: Parameters<typeof getReport>) => {
      const report = getReport(...args);
      if (typeof report !== "string") return report;
      try {
        const value = JSON.parse(report) as Record<string, unknown>;
        delete value.env;
        delete value.environment;
        return JSON.stringify(value);
      } catch {
        return report;
      }
    }) as typeof process.report.getReport;
  }
}

export function installRuntimeGuards(policy: PluginRuntimePolicy): void {
  permissions = new Set(policy.permissions);
  networkAllowHosts = policy.network.allowHosts.map((entry) => entry.trim()).filter(Boolean);
  readRoots = [path.resolve(policy.pluginRoot), ...policy.fs.readRoots.map((root) => path.resolve(root))]
    .filter((root, index, all) => all.findIndex((candidate) => normalizeForComparison(candidate) === normalizeForComparison(root)) === index);
  writeRoots = [...policy.fs.writeRoots.map((root) => path.resolve(root))]
    .filter((root, index, all) => all.findIndex((candidate) => normalizeForComparison(candidate) === normalizeForComparison(root)) === index);
  allowedFileDescriptors = new Set([0, 1, 2]);
  patchFs();
  patchNetwork();
  patchChildProcess();
  patchEscapeHatches();
  syncBuiltinESMExports();
}
