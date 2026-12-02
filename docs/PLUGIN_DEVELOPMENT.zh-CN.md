# HPort 插件开发

本指南说明如何为 HPort 构建、验证、打包和发布 HCP-1 插件。规范依据是[插件 SDK](../packages/plugin-sdk/src/types.ts)、[协议 Schema](../packages/protocol/src/manifest.ts)和[HPort 插件开发契约](../skills/hport-plugin-development/SKILL.md)。

HCP-1 插件负责发现目标 Harness、把原生会话读取为 HPort IR、规划和执行写入、验证结果，并生成续聊或 handoff 计划。原生写入只有在目标应用自身完成列出、打开和重启后保留时才算完成。声明 `resume.native` 时必须完成原生续聊；否则结果明确标记为仅 handoff。

## 1. 选择接入模式

| 模式 | 适用场景 | 必需行为 |
|---|---|---|
| 只读 | 原生格式已明确，写入或续聊证据尚不完整 | 实现完整适配器接口；返回 handoff 计划；保持原生提交和原生续聊关闭 |
| 原生写入 | 官方存储模型和原生验收 oracle 均已具备 | 原子发布原生产物；维护索引与 sidecar；回读验证；支持精确回滚 |
| 仅 handoff | 目标缺少稳定的原生导入路径 | 用 Markdown 或 prompt 保留对话；明确报告全部损失 |

只声明实现实际使用的能力和权限。只要降级说明准确，只读插件同样是有效的 HCP-1 插件。

## 2. 插件仓库结构

单插件采用以下结构：

```text
my-harness-plugin/
├── plugin.json
├── package.json
├── tsconfig.json
├── build.mjs
├── src/
│   └── index.ts
├── scripts/
│   ├── verify.mjs
│   └── worker-smoke.mjs
├── fixtures/
└── README.md
```

构建产物是 `dist/index.js`。源码、fixture 和验证脚本保留在仓库中；随插件分发自包含 bundle。

多插件仓库为每个适配器使用独立目录：

```text
harness-plugins/
├── plugins/
│   ├── alpha/
│   │   ├── plugin.json
│   │   ├── package.json
│   │   ├── build.mjs
│   │   └── dist/index.js
│   └── beta/
│       ├── plugin.json
│       ├── package.json
│       ├── build.mjs
│       └── dist/index.js
└── README.md
```

每个插件目录独立拥有唯一的 `manifest.id`、版本、能力、权限、运行时根、fixture 和验证命令。

## 3. 实现 `HarnessAdapter`

SDK 导出 `defineAdapter`、`HarnessAdapter`、`PluginContext` 和协议类型。必需接口如下：

```ts
import { defineAdapter } from "@harnessbridge/plugin-sdk";
import type {
  AdapterManifest,
  BeginWriteOptions,
  CommitWriteOptions,
  HarnessDetection,
  OperationStatus,
  PlanWriteInput,
  PluginContext,
  ReadSessionResult,
  ResumePlan,
  SessionPage,
  SessionQuery,
  SessionRef,
  VerificationReport,
  WriteOperation,
  WritePlan,
  WriteResult,
} from "@harnessbridge/plugin-sdk";

export interface HarnessAdapter {
  readonly manifest: AdapterManifest;

  detect(ctx: PluginContext): Promise<HarnessDetection>;
  listSessions(ctx: PluginContext, query?: SessionQuery): Promise<SessionPage>;
  readSession(ctx: PluginContext, ref: SessionRef): Promise<ReadSessionResult>;

  planWrite(ctx: PluginContext, input: PlanWriteInput): Promise<WritePlan>;
  beginWrite(
    ctx: PluginContext,
    plan: WritePlan,
    options: BeginWriteOptions,
  ): Promise<WriteOperation>;
  commitWrite(
    ctx: PluginContext,
    operation: WriteOperation,
    options?: CommitWriteOptions,
  ): Promise<WriteResult>;

  verifySession(
    ctx: PluginContext,
    ref: SessionRef,
    expected?: { planHash?: string; sourceRevisionHash?: string },
  ): Promise<VerificationReport>;

  resumePlan(
    ctx: PluginContext,
    ref: SessionRef,
    options?: {
      mode?: "native" | "handoff" | "resume" | "archive";
      dryRun?: boolean;
    },
  ): Promise<ResumePlan>;

  rollbackWrite?(
    ctx: PluginContext,
    operation: WriteOperation,
  ): Promise<{ ok: boolean; operationId: string }>;
  operationStatus?(
    ctx: PluginContext,
    operationId: string,
  ): Promise<OperationStatus>;
  cancelOperation?(
    ctx: PluginContext,
    operationId: string,
  ): Promise<{ ok: boolean; operationId: string }>;
  dispose?(): Promise<void> | void;
}
```

| 方法 | 契约 |
|---|---|
| `detect` | 报告安装状态、健康状态、Harness 版本、可执行文件、存储根、账号和限制 |
| `listSessions` | 返回稳定摘要，支持分页、搜索、项目过滤、生命周期和源存在状态 |
| `readSession` | 把原生数据解析为符合 Schema 的 IR，并附带源指纹与降级信息 |
| `planWrite` | 解析与执行阶段一致的目标；报告损失、能力、资产、大小和 dry-run 行为 |
| `beginWrite` | 校验计划与源，暂存字节，写入 journal，返回可恢复操作 |
| `commitWrite` | 重新校验暂存字节，原子发布，协调部分发布，返回验证结果 |
| `verifySession` | 检查源版本或目标计划哈希、产物哈希、数量、角色、项目映射和 sidecar |
| `resumePlan` | 返回原生命令或明确的 handoff 内容；说明 fork-creates-new-session 等语义 |
| `rollbackWrite` | 把主文件和 sidecar 精确恢复到写入前状态 |
| `operationStatus` | 暴露持久化操作状态，包括 `COMMIT_UNKNOWN` |
| `cancelOperation` | 安全取消并清理暂存产物 |
| `dispose` | 释放句柄、定时器、子进程和内存中的操作状态 |

worker 接受 `module.adapter`、`module.default`、模块本身，以及 CommonJS 的嵌套 `default`。推荐的 ESM 导出方式：

```ts
export const adapter = defineAdapter({
  manifest,
  detect,
  listSessions,
  readSession,
  planWrite,
  beginWrite,
  commitWrite,
  verifySession,
  resumePlan,
  rollbackWrite,
  operationStatus,
  cancelOperation,
  dispose,
});

export const { manifest } = adapter;
export default adapter;
```

## 4. 定义 `plugin.json` 与运行时根

`plugin.json` 是 HCP-1 Manifest，并额外允许一个桌面安装字段：顶层 `entrypoint`。worker 导入该模块；`entrypoints` 数组描述独立的 stdio JSON-RPC 命令。

```json
{
  "schemaVersion": 1,
  "id": "com.example.plugin.demo",
  "version": "0.1.0",
  "apiVersion": "1.0",
  "irVersions": ["1.0"],
  "name": {
    "zh-CN": "示例 Harness",
    "en": "Example Harness"
  },
  "description": {
    "zh-CN": "示例 Harness 的 HCP-1 适配器",
    "en": "HCP-1 adapter for Example Harness"
  },
  "publisher": {
    "id": "example",
    "name": "Example"
  },
  "entrypoints": {
    "windows": ["node", "dist/index.js"],
    "linux": ["node", "dist/index.js"],
    "macos": ["node", "dist/index.js"]
  },
  "transport": "stdio-jsonrpc",
  "capabilities": [
    "discover",
    "read",
    "write",
    "verify",
    "resume.native",
    "resume.handoff",
    "tool.calls",
    "tool.results",
    "reasoning.plaintext",
    "images.reference",
    "artifacts",
    "timestamps.message",
    "usage.tokens",
    "lineage",
    "handoff.markdown",
    "handoff.prompt",
    "atomic_write",
    "source_fingerprint",
    "native_version_pinning"
  ],
  "permissions": [
    "session.discover",
    "session.read",
    "session.write",
    "asset.read",
    "asset.write",
    "fs.read",
    "fs.write",
    "env.read"
  ],
  "limits": {
    "maxRpcFrameBytes": 16777216,
    "maxSessionBytes": 536870912,
    "maxAssetBytes": 104857600,
    "maxAssetsPerSession": 10000,
    "maxEntriesPerRead": 100000,
    "operationTimeoutMs": 300000,
    "maxConcurrentOperations": 2
  },
  "compatibility": {
    "core": ">=0.1.0",
    "harnessVersions": [">=1.0.0"],
    "testedHarnessVersions": ["1.0.0"]
  },
  "handoff": {
    "markdown": true,
    "prompt": true,
    "referenceFile": false,
    "maxInlineBytes": 32768
  },
  "extensions": {
    "storageRoots": ["~/.example-harness"],
    "format": ["example-session-jsonl-v1"],
    "nativeWrite": "official-jsonl-atomic",
    "readOnly": false,
    "official": {
      "repository": "https://github.com/example/example-harness",
      "package": "@example/harness",
      "documentation": "https://example.invalid/docs"
    },
    "parserProfiles": [
      {
        "id": "example-session-jsonl-v1",
        "version": 1,
        "verification": "official-source-verified"
      }
    ],
    "runtime": {
      "env": ["EXAMPLE_HARNESS_HOME"],
      "fs": {
        "read": ["~/.example-harness"],
        "write": ["~/.example-harness"]
      },
      "network": {
        "allowHosts": []
      }
    }
  },
  "entrypoint": "./dist/index.js"
}
```

`plugin.json` 中除顶层 `entrypoint` 外的协议字段，必须与 `adapter.manifest` 深度相等。`entrypoint` 属于安装元数据，不参与该比较。

### 运行时根规则

| 根 | 行为 |
|---|---|
| `pluginRoot` | 始终可读；包含已安装插件及其 bundle |
| `dataRoot` | `<plugin-directory>/.harnessbridge`；授予 `fs.write` 时始终可写 |
| `extensions.runtime.fs.read` | 额外可读根 |
| `extensions.runtime.fs.write` | 额外可写根 |
| `runtime.fs.readRoots` / `runtime.fs.writeRoots` | 可接受的别名 |
| `extensions.fsReadRoots` / `extensions.fsWriteRoots` | 可接受的别名 |
| `extensions.storageRoots` | 发现元数据；实际隔离使用上方运行时根 |

以 `~` 开头的根从进程 home 解析；其他相对值从插件目录解析。运行时同时检查词法路径和真实路径，包括符号链接。

补充规则：

- 声明可读根前先授予 `fs.read`，声明可写根前先授予 `fs.write`。
- 用户选择的 workspace 默认按元数据处理；只有该路径本身是已批准运行时根时，才直接访问。
- 临时文件放在允许的数据根内，或放在最终目标同目录以便同文件系统 rename。
- `runtime.env` 记录预期环境变量。同时具备 `process.exec` 和 `fs.read` 时，以 `_BINARY` 结尾的键可以把可执行文件目录加入可读根。
- `env.read` 控制环境变量继承。运行时始终提供小型安全基线，并阻止加载器敏感变量。
- `network.http` 控制网络访问；`runtime.network.allowHosts` 进一步限定主机名。
- `process.exec` 控制子进程。原生 addon、worker thread、inspector session 和宿主进程信号保持受限。
- 当前桌面运行时把 `dynamicFsRoots` 当作描述信息。默认根之外的自定义根需要显式授予打包运行时权限。

## 5. 构建自包含 `dist/index.js`

已安装的 worker 加载一个 ESM 文件。把 SDK、协议和插件依赖全部 bundle 进该文件。最终 import 图只允许 `node:` 说明符。

`package.json`：

```json
{
  "name": "@example/harnessbridge-plugin-demo",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "exports": {
    ".": {
      "import": "./dist/index.js"
    }
  },
  "files": ["dist", "plugin.json", "README.md"],
  "engines": {
    "node": ">=22.13.0"
  },
  "scripts": {
    "build": "node ./build.mjs",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "verify": "node ./scripts/verify.mjs",
    "worker-smoke": "node ./scripts/worker-smoke.mjs"
  },
  "dependencies": {
    "@harnessbridge/plugin-sdk": "workspace:*",
    "@harnessbridge/protocol": "workspace:*"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "esbuild": "^0.28.2",
    "typescript": "^5.9.3"
  }
}
```

`build.mjs`：

```js
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.join(pluginRoot, "dist", "index.js");

const result = await build({
  entryPoints: [path.join(pluginRoot, "src", "index.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: false,
  minify: false,
  metafile: true,
  logLevel: "info",
});

const imports = Object.values(result.metafile.outputs).flatMap((output) =>
  output.imports.map((entry) => entry.path),
);
const externalImports = imports.filter((entry) => !entry.startsWith("node:"));
if (externalImports.length > 0) {
  throw new Error(`Self-contained bundle contains external imports: ${externalImports.join(", ")}`);
}

const info = await stat(outfile);
console.log(`Built self-contained dist/index.js (${info.size} bytes)`);
```

验证器还应导入构建产物并检查：

1. 导出 `adapter` 和 `manifest`。
2. 默认导出等于 `adapter`。
3. `plugin.json` 协议字段与 `adapter.manifest` 深度相等。
4. `entrypoint` 等于 `./dist/index.js`。
5. 每个必需适配器方法都是函数。
6. bundle 只包含 `node:` import。
7. 能力、权限、运行时根和兼容性元数据与实现一致。

## 6. 解析器与写入器要求

### 解析器

- 从官方导出格式、公开 API 或固定版本的源码 Schema 开始。
- 在 `extensions.official` 和插件 README 中记录仓库、包、文档、commit 或 release、许可证和已测 Harness 版本。
- 防御式解析。当会话主体仍可读时，把损坏或未知记录保留为明确降级。
- 用户与助手角色保持为不同 IR entry。原生格式包含语义时，保留空用户消息和空 reasoning entry。
- 支持时保留工具调用/结果关联、时间戳、模型、用量、reasoning 可见性、图片、artifact、compaction、lineage 和归档状态。
- 未知块保留为 `unknown`，携带 `originalType` 和源数据。
- 计算稳定源指纹。文件格式哈希精确字节；SQLite 定义内容或 WAL 感知策略。
- 读取、计划、写入、验证和回滚全程保持源字节不变。
- 强制 HCP-1 IR 不变量：连续 `seq`、唯一 entry ID、唯一工具调用 ID、有效工具结果引用、有效资产引用，以及 256 KiB 内联资产上限。

使用手写 fixture 或官方导出作为独立解析 oracle。同一次变更中的 serializer 和 parser 只能证明内部对称性。

### 写入器

原生写入器遵循以下状态流：

```text
STAGED → COMMIT_UNKNOWN → COMMITTED
   └────────→ FAILED / ROLLED_BACK
```

`planWrite` 必须：

- 保留真实源插件 ID 和源 locator。
- 优先使用 `ir.session.source.locator.filePath`，其次 `locator.path`，最后 `sourceRoot`。
- 解析目标路径、项目映射、冲突策略和全部 sidecar。
- 暂存前序列化原生产物并回读。
- 对每个转换或省略字段报告损失和降级。
- 单位不同时记录 `sourceEntryCount`、`targetRecordCount`、`targetEntryCount` 和 `parsedEntryCount`。
- 同时接受 Core 的两种计划哈希模式：`extensions.planHash` 与 `extensions.adapterPlanHash`。

`beginWrite` 必须：

- 以 `idempotencyKey + planHash` 保证幂等。
- 拒绝使用不同 key 或计划复用操作 ID。
- 重新校验源指纹和目标基线。
- 在目标目录暂存字节、flush，并记录 SHA-256 与大小。
- 在 journal 中记录每个主文件、索引、元数据 sidecar、暂存文件、备份和最终路径。
- 返回带持久化 `journalToken` 的 `STAGED` 操作。

`commitWrite` 必须：

- 以 `operationId` 保证幂等。
- 重新检查暂存哈希和源版本。
- 发布前把 journal 标记为 `COMMIT_UNKNOWN`。
- 使用同目录原子 rename 或已验证的原生事务发布。
- 重试时协调部分发布。
- 返回 `COMMITTED` 前验证目标。

`verifySession` 检查适用项：

- 源只读验证时检查源可读性和源版本。
- 计划哈希验证时检查目标 manifest 与产物哈希。
- entry 与 record 数量，并明确单位。
- 标题、预览、项目/workspace 映射和原生 ID。
- 用户与助手角色保留。
- 工具调用/结果及明确降级。
- 索引、FTS、元数据、缓存和桌面 sidecar。
- 源文件不可变性。

只读适配器如实实现同一生命周期：

- `planWrite` 返回 `mode: "handoff"`，携带 Markdown 或 prompt 内容。
- `beginWrite` 只在内存中暂存。
- `commitWrite` 返回 `CAPABILITY_UNAVAILABLE`。
- `verifySession` 验证源；目标 `planHash` 失败，因为原生目标不存在。
- `resumePlan` 返回 handoff 模式并记录原因。

## 7. 原生验收门禁

原生写入只有全部适用门禁通过后才算就绪。

1. **源门禁** —— 源可发现、可读取、具备指纹，且计划后保持未变。
2. **计划门禁** —— 目标能力、路径、项目映射、冲突策略、损失和降级明确。
3. **原子写入门禁** —— 暂存字节具备哈希、journal、备份，并原子发布。
4. **解析门禁** —— 目标产物可回读，内容和数量语义正确。
5. **原生列表门禁** —— 目标应用列出新会话。
6. **原生打开门禁** —— 目标应用打开会话，标题、预览和消息正确。
7. **角色门禁** —— 用户与助手消息视觉上可区分；工具调用/结果正确渲染或明确降级。
8. **续聊门禁** —— 目标可继续会话，或结果明确标记为仅 handoff。
9. **重启门禁** —— 完整重启目标应用后会话仍可见。
10. **回滚门禁** —— 回滚精确恢复写入前状态，包括索引和 sidecar。

独立验收使用精确安装的 bundle 和精确打包的 HPort App：

```text
HPort planTransfer
  → HPort applyTransfer
  → 目标原生列表
  → 目标原生打开
  → 目标续聊或明确 handoff
  → 目标重启
  → HPort rollback
  → 目标写入前状态检查
```

采集目标会话 ID、原生列表截图、打开后的对话截图、目标日志、产物哈希、重启证据和回滚证据。共享证据中清除个人数据和真实用户路径。

仅凭 Core `COMPLETED`、SHA-256 匹配、数据库记录或适配器自报，均不足以证明原生可见性。

## 8. 回滚与恢复

回滚属于写入契约，并覆盖用户可见副作用。

- 对被替换文件在 journal 中保存精确的写入前字节。
- 记录每个目标在操作前是否存在。
- 删除新建会话文件、manifest、索引、元数据、缓存项和暂存文件。
- 对被替换文件执行字节级恢复。
- 重复回滚返回成功。
- 通过检查已发布产物，完成或逆转剩余步骤，以解析 `COMMIT_UNKNOWN`。
- 发布前取消保持安全；发布后取消明确状态。
- 既有目标缺少可恢复备份时返回 `ROLLBACK_NOT_SAFE`。
- 原生续聊后重新检查回滚边界；续聊可能已产生新用户数据。
- SQLCipher 明文快照、内存 dump 和恢复出的密钥保持退出持久存储。

多文件格式由 journal 协调逐文件原子发布。准确描述事务边界；逐文件 rename 属于可恢复协调，与单文件系统级多文件原子操作是不同保证。

## 9. 测试策略

| 层级 | 必需覆盖 |
|---|---|
| 单元 | 解析器、序列化器、Schema、路径映射、数量语义、角色映射、资产上限 |
| 集成 | 真实 fixture 走完计划、暂存、提交、验证、续聊和回滚 |
| 运行时 | 精确的 `dist/index.js` 通过打包子进程 worker，在声明根下运行 |
| 桌面 UI | 原生列表、打开、标题、预览、角色、重启持久化和回滚 |
| 负例 | 源缺失、源变化、路径越界、目标重复、暂存文件损坏、操作取消 |
| 幂等 | 重复 begin、重复 commit、重复 rollback、key 或计划冲突 |
| 恢复 | `COMMIT_UNKNOWN`、部分发布、worker 崩溃、超时、取消 |
| 升级 | 旧 manifest、旧原生 Schema、可选字段缺失、版本错位 |
| 打包 | 已安装 bundle 身份、仅 `node:` import、manifest 相等、商店复制产物 |

推荐命令：

```powershell
corepack pnpm --filter @harnessbridge/plugin-demo typecheck
corepack pnpm --filter @harnessbridge/plugin-demo build
corepack pnpm --filter @harnessbridge/plugin-demo verify
corepack pnpm --filter @harnessbridge/plugin-demo worker-smoke
```

可选脚本只在插件包声明后运行。完整仓库检查：

```powershell
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
```

验证器使用独立 fixture，断言领域错误码，在回滚要求处比较精确字节，并在 `finally` 中清理临时数据。

## 10. 打包插件

可分发插件包含：

```text
demo-plugin/
├── plugin.json
├── package.json
├── README.md
└── dist/
    └── index.js
```

bundle 已包含全部 JavaScript 依赖，运行时无需 `node_modules`。只有加载器会复制且运行时根允许读取时，才加入额外运行时资产。

当前内置商店复制器为每个注册表条目复制以下文件：

```text
plugin.json
package.json
README.md
dist/index.js
```

因此内置商店插件把全部必需运行时代码放在 `dist/index.js` 中。本地和 Git 安装会复制除 `.git` 外的整个插件目录，所以可携带额外资产。

打包前：

- 从干净 checkout 构建。
- 运行 typecheck、验证、worker smoke 和适用的原生验收。
- 确认源码、`dist`、已安装插件和 App 版本。
- 扫描凭据、个人标识、真实用户路径、会话内容、日志、数据库、dump 和内部报告。
- 记录 exact bundle 的 SHA-256。

## 11. 多插件仓库安装

桌面安装器递归搜索 `plugin.json`，规则如下：

- 搜索深度上限为五层。
- 跳过 `.git`、`node_modules`、`dist`、`bin`、`obj` 目录。
- 含 `plugin.json` 的目录视为一个插件；递归到此停止。
- 安装前验证每个发现的插件。
- 多插件安装使用 `<repository-name>-<plugin-folder>` 作为安装目录名。
- 单插件安装使用仓库或源文件夹名。
- 目标目录同名已存在时产生安装冲突。

每个插件独立构建、独立验证。仓库级 CI 应遍历插件目录并运行各包声明的检查。

## 12. 内置插件商店注册表

精选商店注册表是 [registry.json](../plugins/registry.json)。它使用 Schema 版本 `1` 和 `plugins` 数组：

```json
{
  "version": 1,
  "plugins": [
    {
      "id": "com.example.plugin.demo",
      "name": "Demo Harness",
      "description": "Read and migrate Demo Harness local sessions.",
      "icon": "./tools/demo.svg",
      "directory": "demo",
      "version": "0.1.0"
    }
  ]
}
```

| 字段 | 含义 |
|---|---|
| `id` | 必须与插件 manifest ID 一致 |
| `name` | 商店显示名 |
| `description` | 简短商店描述 |
| `icon` | 商店图标路径 |
| `directory` | 相对于 `plugins/` 的插件目录 |
| `version` | 必须与插件 manifest 版本一致 |

构建全部商店插件并刷新复制的注册表与 bundle：

```powershell
corepack pnpm -r --filter './plugins/*' build
node scripts/build-plugin-store.mjs
```

输出：

```text
apps/renderer/public/plugins/registry.json
apps/desktop/dist/plugins/registry.json
apps/desktop/dist/plugins/<plugin-directory>/
```

桌面构建自动调用商店构建器。修改注册表或替换 bundle 后手动执行一次，并检查复制产物，因为复制器会跳过缺失的可选文件。

## 13. 发布到 GitHub 与 GitCode

两个平台发布同一棵脱敏源码树、同一 commit、同一 tag 和同一批验真资产。

### 准备仓库

- 保持唯一 canonical Git 历史。
- 排除凭据、证书、私钥、本地缓存、日志、数据库、会话导出、dump、构建产物和诊断目录。
- 示例与 fixture 使用 `<OWNER>`、`<REPOSITORY>`、`<VERSION>`、`<SESSION_ID>`、`<WORKSPACE>` 等占位符。
- 推送前运行仓库隐私与 secret 扫描。
- CI 运行 typecheck、测试、构建、插件验证、worker smoke 和打包检查。

### 配置远端并推送同一 commit

```powershell
git remote add github <GITHUB_REPOSITORY_URL>
git remote add gitcode <GITCODE_REPOSITORY_URL>

# 远端已存在时
git remote set-url github <GITHUB_REPOSITORY_URL>
git remote set-url gitcode <GITCODE_REPOSITORY_URL>

git push github HEAD:main
git push gitcode HEAD:main

git tag -a v<VERSION> -m "Plugin release v<VERSION>"
git push github v<VERSION>
git push gitcode v<VERSION>
```

打标签前确保两个远端指向同一 commit。镜像 commit 不一致会使校验和与来源核验产生歧义。

### 发布 Release 资产

在两个平台创建名为 `v<version>` 的 Release，并上传同一批验真文件。插件 Release 的实用资产包括：

```text
<plugin>-v<version>.zip
SHA256SUMS.txt
sbom.cdx.json
release-manifest.json
```

多插件仓库的 ZIP 应包含完整插件目录。GitHub Actions 可构建并发布 GitHub Release；GitCode 管线执行等价步骤。核验两个 Release 页面并比较校验和。

### 从两个平台验证安装

HPort 插件页接受完整 URL 或 `owner/repo`：

```text
https://github.com/<OWNER>/<REPOSITORY>
<OWNER>/<REPOSITORY>

https://gitcode.com/<OWNER>/<REPOSITORY>
<OWNER>/<REPOSITORY>
```

安装器使用 `git clone --depth 1`，因此仓库 URL 安装的是当前默认分支头。保持该分支始终处于可发布状态；需要精确复现 tag 时，使用带版本 ZIP 或本地包。

发布后：

1. 从 GitHub URL 安装。
2. 从 GitCode URL 安装到干净插件目录。
3. 确认两次安装暴露相同 manifest ID 和版本。
4. 通过 HPort 执行发现和无害迁移。
5. 完成适用的原生验收门禁。
6. 比较 bundle 哈希和 Release 校验和。

## 14. 完成定义

- [ ] 官方格式证据和已测版本已记录。
- [ ] `HarnessAdapter` 实现完整必需接口。
- [ ] `plugin.json` 与 `adapter.manifest` 深度相等。
- [ ] 能力、权限、限额和运行时根与实现一致。
- [ ] `dist/index.js` 是仅含 `node:` import 的自包含 ESM。
- [ ] 解析器与写入器使用独立 fixture 和明确降级。
- [ ] 源指纹、计划哈希、幂等和数量语义正确。
- [ ] 原子暂存、journal、`COMMIT_UNKNOWN` 恢复、取消和回滚通过。
- [ ] 精确打包的 worker 在声明运行时根下通过。
- [ ] 适用时原生列表、打开、角色、续聊、重启和回滚门禁通过。
- [ ] 多插件发现和商店打包已验证。
- [ ] GitHub 与 GitCode 包含同一脱敏 commit、tag 和资产。
- [ ] 共享证据已清除个人数据、真实用户路径、会话 ID 和内部报告。
