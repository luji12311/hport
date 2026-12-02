# 第三方插件开发与安装

HarnessBridge 第三方插件用于接入新的 AI Harness：发现会话、读取为统一 IR、规划并写入目标格式，以及生成续聊计划。插件入口直接导出完整的 `HarnessAdapter` 对象，由桌面端加载并注册到 Core。

> `plugin.json` 本身就是 HCP-1 `AdapterManifest`，额外允许顶层 `entrypoint`。入口解析顺序为 `plugin.json.entrypoint` → `package.json.main`；两者均缺失时安装报错。

## 1. 插件目录结构

一个插件是一个独立文件夹，推荐结构如下：

```text
my-harness-adapter/
├── plugin.json          # AdapterManifest + 可选 entrypoint
├── package.json         # 可选；main 作为入口回退
├── dist/
│   ├── index.js         # 桌面插件入口，导出 HarnessAdapter
│   ├── cli.js           # 可选：HCP-1 stdio JSON-RPC 包装
│   └── adapter.js       # 可选：Adapter 实现
└── README.md
```

安装后的目录结构：

```text
<userData>/harnessbridge/plugins/
├── my-harness-adapter/
│   ├── plugin.json
│   ├── package.json
│   └── dist/
│       ├── index.js
│       └── cli.js
└── plugin-state.json     # 由 HarnessBridge 维护的启停状态
```

安装器只扫描插件根目录下的直接子目录。每个子目录对应一个插件，`plugin-state.json` 由应用维护。

## 2. plugin.json

`plugin.json` 直接使用 HCP-1 Manifest 字段，并可在顶层增加 `entrypoint`：

```json
{
  "schemaVersion": 1,
  "id": "com.example.adapter.demo",
  "version": "0.1.0",
  "apiVersion": "1.0",
  "irVersions": ["1.0"],
  "name": {
    "zh-CN": "示例 Harness",
    "en": "Example Harness"
  },
  "description": {
    "zh-CN": "示例 Harness 适配器",
    "en": "Example Harness adapter"
  },
  "publisher": {
    "id": "example",
    "name": "Example"
  },
  "entrypoints": {
    "windows": ["node", "dist/cli.js"],
    "linux": ["node", "dist/cli.js"],
    "macos": ["node", "dist/cli.js"]
  },
  "transport": "stdio-jsonrpc",
  "capabilities": [
    "discover",
    "read",
    "write",
    "verify",
    "resume.native",
    "resume.handoff",
    "atomic_write",
    "source_fingerprint"
  ],
  "permissions": [
    "session.discover",
    "session.read",
    "session.write",
    "asset.read",
    "asset.write",
    "fs.read",
    "fs.write"
  ],
  "limits": {
    "maxRpcFrameBytes": 8388608,
    "maxSessionBytes": 67108864,
    "maxAssetBytes": 16777216,
    "maxAssetsPerSession": 100,
    "maxEntriesPerRead": 10000,
    "operationTimeoutMs": 30000,
    "maxConcurrentOperations": 4
  },
  "compatibility": {
    "core": ">=0.1.0",
    "harnessVersions": [">=1.0.0"],
    "testedHarnessVersions": ["1.0.0"]
  },
  "handoff": {
    "markdown": true,
    "prompt": true,
    "referenceFile": true,
    "maxInlineBytes": 32768
  },
  "entrypoint": "./dist/index.js"
}
```

字段关系：

- `plugin.json` 是 Manifest 本体，包装结构 `{ "manifest": ... }` 不作为安装格式。
- `entrypoint` 是桌面端加载 JS 模块的入口，属于安装元数据。
- `entrypoints` 是 HCP-1 stdio JSON-RPC 进程命令，按平台声明，和 `entrypoint` 用途不同。
- `extensions.entrypoint` 不作为入口字段；入口只读取顶层 `entrypoint` 或 `package.json.main`。

## 3. 插件入口

### 3.1 入口解析顺序

1. `plugin.json.entrypoint`。
2. `package.json.main`。
3. 两者均缺失时，插件状态为 `error`。

入口路径按插件根目录解析，须指向插件目录内的真实文件。绝对路径、越过插件根目录的路径和目录入口会在校验阶段报错。

### 3.2 导出约定

入口模块直接导出完整的 `HarnessAdapter` 对象。加载器依次读取：

1. `module.adapter`。
2. `module.default`。
3. 模块本身。
4. 同时兼容 CommonJS 的嵌套 `default`。

ESM 推荐写法：

```ts
export default {
  manifest,
  detect,
  listSessions,
  readSession,
  planWrite,
  beginWrite,
  commitWrite,
  verifySession,
  resumePlan,
};
```

或使用命名导出：

```ts
export const adapter = {
  manifest,
  detect,
  listSessions,
  readSession,
  planWrite,
  beginWrite,
  commitWrite,
  verifySession,
  resumePlan,
};

export default adapter;
```

CommonJS 写法：

```js
module.exports = {
  manifest,
  detect,
  listSessions,
  readSession,
  planWrite,
  beginWrite,
  commitWrite,
  verifySession,
  resumePlan,
};
```

入口直接提供 Adapter 对象即可。桌面加载器负责导入模块、校验方法并注册到 Core；入口保持为纯模块导出，不自行调用 `createPluginServer`，也不启动 stdio 服务。

`adapter.manifest.id` 必须与 `plugin.json.id` 完全一致。

### 3.3 package.json

`package.json` 在以下场景使用：

- 省略 `plugin.json.entrypoint` 时，通过 `main` 指定入口。
- 声明插件依赖和模块类型。

```json
{
  "name": "@example/harnessbridge-adapter-demo",
  "version": "0.1.0",
  "type": "module",
  "main": "./dist/index.js"
}
```

### 3.4 HCP-1 stdio 入口（可选）

插件还需要通过 HCP-1 stdio JSON-RPC 独立运行时，可提供单独的 `dist/cli.js`：

```ts
import { createPluginServer } from "@harnessbridge/plugin-sdk";
import { adapter } from "./index.js";

createPluginServer({ adapter });
```

该文件由 Manifest 的 `entrypoints` 引用。桌面端加载仍使用 `entrypoint` 或 `package.json.main` 指向的 `dist/index.js`；两个入口职责分开。

## 4. 安装目录

第三方插件安装到 Electron `userData` 下：

```text
<userData>/harnessbridge/plugins
```

常见平台路径：

| 平台 | 路径 |
|---|---|
| Windows | `%APPDATA%\@harnessbridge\desktop\harnessbridge\plugins` |
| macOS | `~/Library/Application Support/HarnessBridge/harnessbridge/plugins` |
| Linux | `~/.config/HarnessBridge/harnessbridge/plugins` |

安装时，HarnessBridge 会把所选插件文件夹复制到插件根目录下。目标文件夹名取自源文件夹名并做安全字符替换；插件根目录已存在同名文件夹时，安装会提示同名冲突。

## 5. 桌面端：左侧「插件」标签

打开桌面端左侧主导航 **插件**，可完成以下操作：

| 操作 | 行为 |
|---|---|
| 本地安装 | 选择包含 `plugin.json` 的插件文件夹；校验 Manifest、入口和 Adapter 方法后复制到插件目录并加载 |
| GitHub 安装 | 输入 `https://github.com/owner/repo` 或 `owner/repo`；下载仓库根目录的 `plugin.json` 和入口文件，校验后安装 |
| 启用 | 重新加载入口、校验 Adapter 并注册到 Core |
| 禁用 | 从 Core 注销 Adapter，调用可选 `dispose()`，保留插件文件和启停状态 |
| 打开目录 | 打开 `<userData>/harnessbridge/plugins` |

插件状态：

- `enabled`：已加载并注册。
- `disabled`：已禁用，文件保留。
- `error`：清单、入口、版本或 Adapter 校验失败，界面显示错误原因。

首次启动时，已安装且未记录禁用状态的外部插件默认启用。启停状态保存在插件根目录的 `plugin-state.json` 中。

### GitHub 安装约定

- 仓库根目录必须包含 `plugin.json`。
- 入口优先级为 `plugin.json.entrypoint` → `package.json.main`。
- 仓库使用 `git clone --depth 1` 下载到系统临时目录，安装完成后自动清理。
- 目标文件夹名使用仓库名；同名插件已存在时会提示冲突。
- GitHub 安装失败、清单校验失败或入口加载失败都会显示在插件卡片中，不影响其他插件。

## 6. Manifest 必填字段

`plugin.json` 按 HCP-1 `ManifestSchema` 校验。必填字段如下：

| 字段 | 要求 |
|---|---|
| `schemaVersion` | 固定为 `1` |
| `id` | 非空字符串，使用点或连字符分段，例如 `com.example.adapter.demo` |
| `version` | SemVer，例如 `0.1.0` |
| `apiVersion` | `major.minor`，例如 `1.0` |
| `irVersions` | 非空数组，每项为 `major.minor` |
| `name` | 本地化文本映射，至少一种语言 |
| `description` | 本地化文本映射，至少一种语言 |
| `publisher` | `{ id, name }`，两项均为非空字符串 |
| `entrypoints` | `windows`、`linux`、`macos` 三个数组；每项至少包含可执行文件和入口脚本两个字符串 |
| `transport` | 固定为 `stdio-jsonrpc` |
| `capabilities` | HCP-1 能力枚举数组 |
| `permissions` | HCP-1 权限枚举数组 |
| `limits` | 七个正整数限额，见下方示例 |
| `compatibility` | `core` 版本范围、`harnessVersions` 数组；`testedHarnessVersions` 可选 |
| `handoff` | `markdown`、`prompt`、`referenceFile` 三个布尔值，以及非负整数 `maxInlineBytes` |

可选字段：

| 字段 | 说明 |
|---|---|
| `integrity` | `sha256` 文件校验表 |
| `extensions` | 插件扩展信息 |
| `entrypoint` | 桌面端 JS 模块入口，优先级高于 `package.json.main` |

完整协议见 [HCP-1 插件协议](<../protocol/HCP-1.md>)。

## 7. Adapter 必填方法

入口导出的对象须实现以下成员：

```ts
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
  operationStatus?(ctx: PluginContext, operationId: string): Promise<OperationStatus>;
  cancelOperation?(
    ctx: PluginContext,
    operationId: string,
  ): Promise<{ ok: boolean; operationId: string }>;
  dispose?(): Promise<void> | void;
}
```

必填方法用途：

| 方法 | 用途 |
|---|---|
| `detect` | 检测 Harness 是否安装、版本、存储根和健康状态 |
| `listSessions` | 分页列出会话摘要 |
| `readSession` | 将会话读取为统一 IR |
| `planWrite` | 生成写入计划、损失报告和资产需求 |
| `beginWrite` | 开始写入并返回 operation 与 journal token |
| `commitWrite` | 提交写入 |
| `verifySession` | 写后回读验证 |
| `resumePlan` | 生成 native、handoff、resume 或 archive 计划 |

可选方法：

- `rollbackWrite`：支持回滚时实现。
- `operationStatus`：查询 operation 状态。
- `cancelOperation`：取消 operation。
- `dispose`：插件禁用或关闭时释放资源。

## 8. 安装前检查

- `plugin.json` 通过 HCP-1 Manifest 校验。
- `entrypoint` 或 `package.json.main` 指向已构建的 JS 文件。
- 入口文件位于插件目录内。
- 入口导出完整 `HarnessAdapter`，八个必填方法均为函数。
- `adapter.manifest.id` 与 `plugin.json.id` 一致。
- `apiVersion` 与宿主主版本兼容，`irVersions` 存在交集。
- `capabilities` 与 `permissions` 匹配实际实现。
- 发布包包含 `dist` 构建产物和运行依赖。

## 9. 常见错误

| 提示 | 处理 |
|---|---|
| `缺少 plugin.json` | 将 `plugin.json` 放在插件文件夹根目录 |
| `缺少 plugin.json.entrypoint 或 package.json.main` | 添加顶层 `entrypoint`，或在 `package.json` 中填写 `main` |
| `插件入口必须位于插件目录内` | 将入口改为插件目录内的相对路径 |
| `插件入口不存在` | 先构建插件，并核对入口文件名和大小写 |
| `插件入口必须导出 HarnessAdapter` | 使用默认导出、命名导出 `adapter` 或 CJS `module.exports` |
| `插件缺少适配器方法` | 补齐八个必填方法 |
| `manifest.id ... 不一致` | 统一 `plugin.json.id` 与 `adapter.manifest.id` |
| `插件目录中已存在同名文件夹` | 使用新的源文件夹名，或先清理旧插件目录 |
