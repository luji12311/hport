# HPort 架构与详细设计

## 1. 定位与边界

HPort 是本地优先的 AI 对话迁移工作台，负责把不同 Harness 的私有会话格式转换为 HCP-1 IR，再写入目标 Harness 的原生存储。

HPort 负责：

- 会话发现、读取、转换、写入、验证和恢复。
- 迁移计划、能力协商、权限门禁、备份、审计和回滚。
- 桌面 GUI、CLI 和 MCP 三种操作面。
- 内置适配器和第三方插件运行时。

HPort 不负责：

- 模型推理、供应商认证或模型路由。
- 云同步或远程会话托管。
- 替代目标工具自身的账号、权限和项目配置。
- 把只读能力伪装成原生写入能力。

## 2. 总体架构

```mermaid
flowchart LR
  UI[React Renderer] --> Preload[Preload IPC]
  Preload --> Client[Desktop CoreClient]
  CLI[CLI / MCP] --> Core[HarnessBridge Core]
  Client --> Core
  Core --> Registry[Plugin Registry]
  Registry --> Builtin[内置适配器]
  Registry --> Remote[RemotePluginAdapter]
  Remote -->|stdio NDJSON JSON-RPC| Worker[外部插件子进程]
  Builtin --> Native[目标工具原生存储]
  Worker --> Native
  Core --> Planner[Transfer Planner]
  Core --> Executor[Transfer Executor]
  Executor --> Store[(SQLite / Memory Store)]
  Executor --> Backup[Backup Manager]
  Executor --> Audit[Audit Log]
  Client --> Plugins[Plugin Manager]
  Plugins --> Worker
```

关键边界：

- `packages/protocol` 只定义协议类型和 Schema，不依赖 Electron。
- `packages/plugin-sdk` 定义适配器接口、插件 worker 和运行时守卫。
- `packages/core` 实现与 UI 无关的迁移引擎。
- `apps/desktop` 负责 Electron 生命周期、IPC、CoreClient 和插件管理。
- `apps/renderer` 只负责界面和用户交互。
- 内置适配器在宿主进程中运行；外部插件在独立子进程中运行。
- CLI 和 MCP 直接使用 Core，不经过 Electron。

## 3. 仓库模块

| 模块 | 路径 | 职责 |
|---|---|---|
| Protocol | `packages/protocol` | Manifest、IR、TransferPlan、Operation、RPC、canonical hash |
| Plugin SDK | `packages/plugin-sdk` | `HarnessAdapter`、`defineAdapter`、错误模型、worker、运行时守卫、AssetClient |
| Core | `packages/core` | 插件注册、会话服务、计划、执行、备份、审计、SQLite、可移植包 |
| Desktop | `apps/desktop` | Electron 主进程、preload、IPC、CoreClient、插件管理、崩溃恢复 |
| Renderer | `apps/renderer` | 会话库、迁移向导、迁移记录、插件页、设置和专业模式 |
| CLI | `apps/cli` | `hcp` 命令、JSON/NDJSON 输出、MCP stdio 服务 |
| 内置适配器 | `packages/adapters/*` | Claude Code、Codex、DSH、Antigravity、Alma、Mock |
| 商店插件 | `plugins/*` | 独立打包的 HCP-1 插件 |
| 工程脚本 | `scripts` | 版本注入、插件商店构建、打包、隐私扫描、SBOM 和发布清单 |

## 4. 核心领域模型

### 4.1 Adapter Manifest

Manifest 是插件能力和权限的声明，核心字段包括：

- `schemaVersion`、`id`、`version`、`apiVersion`、`irVersions`。
- `name`、`description`、`publisher`。
- `entrypoints`、`transport`。
- `capabilities`、`permissions`、`limits`。
- `compatibility`、`handoff`、`integrity`、`extensions`。

生效能力由三层共同决定：

```text
Manifest 声明 ∩ initialize 协商结果 ∩ Core 授权
```

目标插件还会通过 `extensions` 声明项目模型、账号模型、增量写入、归档、会话锁和原生版本固定等信息。

### 4.2 统一 IR

IR 是跨 Harness 的会话表示：

```ts
interface IR {
  irVersion: string;
  session: IRSession;
  entries: IREntry[];
  assets: Asset[];
  checkpoints?: Checkpoint[];
  degradations: Degradation[];
  handoff?: Handoff;
  extensions?: Record<string, unknown>;
}
```

`session` 保存来源、标题、时间、项目、工作区、模型、生命周期、分支关系和源指纹。`entries` 保存 user、assistant、system 消息，`blocks` 支持文本、推理、工具调用、工具结果、图片、artifact 和未知块。

IR 不变量包括：

- `entries[].seq` 从 0 连续。
- 工具调用 ID 唯一，工具结果指向已有调用。
- 资产 ID 存在且 SHA-256 与字节一致。
- 未知块转为 `unknown` 并生成 degradation。
- checkpoint 可以遮蔽被压缩的历史。

### 4.3 TransferPlan 与 Operation

`TransferPlan` 描述一次迁移的完整计划：

- 来源和目标 `SessionRef`。
- 模式、冲突策略、备份策略。
- 步骤、能力需求和损失列表。
- `stableTransferKey`、`planHash`、`policyHash`。
- 源指纹、源模式、目标基线哈希和转换器版本。

`OperationRecord` 描述执行状态：

- 状态、进度、尝试次数和幂等键。
- job、backup、journal token、target、result。
- commit result、verification 和 error。
- 创建时间和更新时间。

## 5. HCP-1 适配器契约

### 5.1 必填方法

| 方法 | 语义 |
|---|---|
| `detect` | 检测工具是否安装、健康、存储根和限制 |
| `listSessions` | 返回会话摘要分页，不读取完整正文 |
| `readSession` | 读取原生会话并返回 IR |
| `planWrite` | 生成纯计划，不写目标 |
| `beginWrite` | 写 staging 和 journal |
| `commitWrite` | 发布目标并返回写入结果 |
| `verifySession` | 读回目标并校验内容、项目和工作区 |
| `resumePlan` | 返回原生续聊或 handoff 计划 |

### 5.2 可选方法

| 方法 | 语义 |
|---|---|
| `rollbackWrite` | 按 journal 恢复写入前状态 |
| `operationStatus` | 查询插件侧操作状态，用于提交结果复核 |
| `cancelOperation` | 请求取消插件侧操作 |
| `dispose` | 释放插件资源 |

### 5.3 RPC 与生命周期

外部插件使用 stdio NDJSON JSON-RPC，一行一个 UTF-8 JSON 对象。主要方法包括：

```text
initialize
harness.discover
harness.read
harness.planWrite
harness.beginWrite
harness.commitWrite
harness.verify
harness.resume.plan
harness.rollbackWrite
operation.status
operation.cancel
progress
log
shutdown
```

写入生命周期：

```text
planWrite
  → beginWrite(operationId, idempotencyKey, planHash)
  → commitWrite(journalToken)
  → verify
  → resume.plan
```

幂等分为三层：

1. `stableTransferKey`：来源、目标、项目、模式和转换器版本的稳定身份。
2. `planHash`：计划内容的 SHA-256，包含源修订、目标基线、策略和转换器版本。
3. `attempt`：一次执行尝试，用于重试和审计。

来源内容增长只改变源修订和 `planHash`，不改变 `stableTransferKey`，从而为同一来源的后续版本保留稳定身份；是否执行增量写入取决于适配器是否声明相应能力。

## 6. 迁移执行、原子写入与回滚

### 6.1 执行顺序

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as CoreClient / CLI
  participant H as HarnessBridge Core
  participant S as 来源 Adapter
  participant T as 目标 Adapter
  participant D as SQLite / Backup

  U->>C: 选择来源、目标和会话
  C->>H: discover / listSessions
  H->>S: detect / listSessions
  S-->>H: 会话摘要
  C->>H: readSession
  H->>S: readSession
  S-->>H: IR
  C->>H: planTransfer
  H->>T: planWrite
  T-->>H: WritePlan
  C->>H: applyTransfer
  H->>D: 保存 operation / backup
  H->>T: beginWrite
  T-->>H: journal token
  H->>T: commitWrite
  T-->>H: WriteResult
  H->>T: verifySession
  T-->>H: VerificationReport
  H-->>C: OperationRecord
  C-->>U: 进度、验证等级和回滚入口
```

### 6.2 Core 状态机

Core 的主要状态包括：

```text
PLANNED → RESERVED → STAGED → COMMITTED → VERIFYING → COMPLETED
                    ↓          ↓
                ROLLED_BACK   COMMIT_UNKNOWN
```

- `PLANNED`：计划和幂等策略已持久化。
- `RESERVED`：正在复核来源指纹和目标基线。
- `STAGED`：插件已完成 staging 和 journal。
- `COMMITTED`：目标已发布或数据库事务已提交。
- `VERIFYING`：正在读回目标。
- `COMPLETED`：核心验证通过。
- `COMMIT_UNKNOWN`：提交结果不明确，需要查询插件状态或重新验证。
- `ROLLED_BACK`：journal 已恢复写入前状态。

### 6.3 文件型原子写

文件型适配器的基本原语：

1. 在目标同目录创建唯一临时文件。
2. 写入完整字节并调用 `fsync`。
3. 计算 SHA-256 和大小。
4. 校验目标基线未被外部修改。
5. 使用 `rename` 原子发布。
6. 写入或更新 manifest 和 journal。

同目录 rename 保证读者看到的要么是旧文件，要么是完整新文件。

### 6.4 SQLite 型写入

SQLite 型适配器根据目标工具采用两种方式：

- 使用 `BEGIN IMMEDIATE` 事务写入 workspace、thread 和 messages，提交前校验消息数和内容哈希。
- 或先写 staging 数据库，再原子替换目标数据库，并通过 journal 保留原始备份。

回滚只删除本次创建的 thread、messages 和空 workspace；复用已有工作区时保留工作区记录。

### 6.5 回滚约束

回滚前会检查：

- operation 是否处于可回滚状态。
- journal token 是否存在。
- 目标文件或数据库是否被外部修改。
- 原始备份哈希是否仍然有效。
- 目标是否为本次创建。

检测到外部修改时返回 `ROLLBACK_NOT_SAFE`，保留现状供人工复核。已执行原生续聊的操作默认不自动回滚。

### 6.6 验证等级

桌面端把验证结果分为：

| 等级 | 含义 |
|---|---|
| `WRITTEN` | 目标已写入并通过核心内容校验 |
| `LISTED` | 目标会话出现在适配器列表中 |
| `OPENABLE` | 目标提供可打开的会话、命令或 handoff |
| `RESUMABLE` | 目标确认支持原生继续对话 |

界面展示实际达到的等级，不把文件存在等同于原生 UI 可见。

## 7. CLI、MCP 与工作区模型

### 7.1 CLI

CLI 提供以下命令组：

```text
plugins list
discover
read
plan
apply
status
verify
rollback
resume
cancel
resolve
export
inspect
import
mcp --stdio
completion
```

输出支持：

- `--json`：单个 JSON 对象。
- `--ndjson`：每行一个事件。
- `--input -` / `--output -`：stdin/stdout。
- `--dry-run`：零原生写入。
- `--non-interactive`：缺少确认时退出码 2。
- `--yes`：显式确认写入或回滚。

CLI 默认使用 Mock。设置 `HCP_ADAPTER=core`、`HCP_USE_CORE=1` 或传入 `--adapter core` 后，CLI 加载真实 Core 和内置适配器。CLI 使用本地状态目录、SQLite、文件资产客户端和备份目录。

### 7.2 MCP

MCP stdio 服务暴露：

```text
hcp_discover
hcp_read
hcp_plan
hcp_apply
hcp_status
hcp_verify
hcp_rollback
hcp_resume
hcp_cancel
```

原生写入要求 `yes=true`。MCP 与 CLI 共用同一个 `HarnessService` 接口。

### 7.3 CLI 工作区过滤

`discover --cwd` 把工作目录作为查询过滤器；`read --cwd` 把工作目录作为定位元数据。`plan` 从 IR 的 `projectRef` 派生稳定项目键、项目 ID 和来源路径。

### 7.4 IDE 目标位置

IDE 型工具使用以下目标模式：

| 模式 | 含义 |
|---|---|
| `reuse-source-project` | 复用来源工作区路径，目标不存在时创建最小工作区 |
| `choose-existing` | 绑定目标工具已有项目或工作区 |
| `custom-path` | 绑定用户指定目录 |

路径是跨客户端项目映射的主键。比较时忽略大小写、末尾分隔符和 `file://` 编码差异。自定义路径只创建目录；是否创建项目元数据由适配器能力决定。

### 7.5 可移植迁移包

`.hcp` 是 ZIP 格式的可移植包，当前结构包括：

```text
manifest.json
projects.json
sessions/<session-key>/ir.json
sessions/<session-key>/assets/<asset-id>
```

导出时写入 IR、资产和 SHA-256 清单；导入时校验条目路径、文件数量、解压大小、IR Schema 和资产哈希，再进入正常迁移计划与执行流程。导入支持目标路径和路径映射。

## 8. 插件系统与商店

### 8.1 内置插件商店

商店索引位于 `plugins/registry.json`。构建脚本把索引和插件产物复制到：

- Renderer 的 `public/plugins`。
- Desktop 的 `dist/plugins`。

桌面端安装商店插件时，从打包后的索引读取插件目录，再复用本地目录安装流程。

### 8.2 安装来源

| 来源 | 输入 | 处理方式 |
|---|---|---|
| 本地 | 插件文件夹或仓库目录 | 直接扫描并复制 |
| GitHub | `https://github.com/owner/repo` 或 `owner/repo` | `git clone --depth 1` 后扫描 |
| GitCode | `https://gitcode.com/owner/repo` 或 `owner/repo` | `git clone --depth 1` 后扫描 |

克隆使用临时目录，安装结束后清理。

### 8.3 一个仓库多个插件

安装器从仓库根目录递归查找 `plugin.json`，最大深度为 5，并跳过：

```text
.git
node_modules
dist
bin
obj
```

找到多个插件时，每个插件安装到独立子目录，目录名为 `<仓库名>-<插件目录名>`。所有插件分别校验 Manifest、解析入口、复制、加载并持久化启停状态。

### 8.4 入口与加载

入口优先级：

```text
plugin.json.entrypoint
  → package.json.main
```

加载流程：

1. 解析并校验 `plugin.json`。
2. 确认入口位于插件目录内。
3. 创建运行时策略。
4. 启动独立插件 worker。
5. 校验入口导出的 `HarnessAdapter` 和必填方法。
6. 核对入口 Manifest ID 与 `plugin.json` ID。
7. 通过 `RemotePluginAdapter` 注册到 Core。
8. 持久化启用或禁用状态。

已知 Harness 身份的外部插件会替换对应内置绑定，例如 Antigravity Native 插件替换内置 Antigravity 只读适配器。

### 8.5 运行时隔离

外部插件运行时守卫覆盖：

- 文件系统允许根、realpath 和符号链接逃逸。
- 未声明 `network.http` 时默认拒绝；声明后按 `runtime.network.allowHosts` 限制主机，列表为空时不额外限制主机。
- 子进程默认拒绝，只有声明 `process.exec` 时才允许。
- 环境变量最小继承。
- 禁止原生 addon、worker thread、inspector 和部分底层 binding。
- RPC 超时、AbortSignal、stderr 截断和崩溃处理。

## 9. 本地优先与隐私设计

### 9.1 数据落点

应用数据保存在本地用户数据目录：

```text
<用户数据目录>/
  harnessbridge.sqlite
  gui-settings.json
  migration-history.json
  discovery-cache.json
  plugins/
  backups/
```

来源和目标会话仍由各 AI 工具保存在自己的原生位置。HPort 的 SQLite 只保存操作、任务、审计、备份索引和会话覆盖信息。

### 9.2 网络边界

- 迁移 Core 不上会话内容到 HPort 服务。
- 打包版会检查应用更新并下载更新。
- 从 GitHub 或 GitCode 安装插件时会访问对应仓库。
- 外部插件未声明 `network.http` 时默认拒绝；声明后按 Manifest 的允许列表放行，列表为空时不额外限制主机。
- CLI 默认使用本地文件资产客户端；SDK 也提供 HTTP AssetClient 供宿主集成。

### 9.3 敏感信息

迁移预检扫描以下模式：

- 私钥。
- API key。
- token。
- 密码赋值。
- localhost 或内网 URL。

用户策略包括：

| 策略 | 行为 |
|---|---|
| `prompt` | 显示数量和脱敏样本，要求确认 |
| `redact` | 生成脱敏 IR，通过内存只读源继续迁移 |
| `stop` | 发现敏感信息时阻止迁移 |

自动脱敏不修改原会话。

### 9.4 日志与发布扫描

调试日志、Electron 原生日志和崩溃日志保存在本地数据目录。仓库提供 `privacy:scan`，检查个人用户路径、私钥、API key 和邮箱，并阻止数据库、迁移包、压缩包、可执行文件和日志进入发布文本扫描范围。

## 10. 性能与缓存设计

### 10.1 发现缓存

桌面端为每个插件维护发现缓存：

- TTL 为 10 分钟。
- 缓存同时保存在内存和 `discovery-cache.json`。
- 多个插件并行发现。
- 单插件发现超时为 8 秒。
- 过期后先返回旧缓存，10 秒后后台刷新。
- 迁移、重命名、生命周期变化、打开或关闭目标工具后主动失效。

会话列表默认复用发现摘要；搜索和项目筛选会直接调用适配器的 `listSessions`。

### 10.2 DSH 摘要缓存

DSH 适配器使用版本化文件级摘要缓存：

```text
version
adapterVersion
root
workspaceFingerprint
entries[filePath] = { mtimeMs, size, summary }
```

缓存失效条件：

- 缓存版本或适配器版本变化。
- DSH 根目录变化。
- `workspace.json` 的大小或修改时间变化。
- 会话文件大小或修改时间变化。
- 文件集合数量变化。

扫描使用有限并发；未命中缓存的文件才进行流式摘要扫描。标题缺失时读取原生标题索引兜底。缓存保存失败不影响只读发现。

### 10.3 IR 缓存

`SessionService` 按以下键缓存 IR：

```text
pluginId + instanceId + accountId + nativeId/path
```

读取返回结构化克隆，避免调用方修改缓存。写入、回滚和批量任务结束后会失效相关缓存。

### 10.4 批量迁移

桌面端按用户设置的并发数运行 worker。每条任务结束后：

- 清理 Core IR 缓存。
- 触发垃圾回收。
- 让出事件循环。
- 更新进度和迁移历史。

失败策略支持继续或暂停，成功项保留，失败项可单独重试。

### 10.5 大会话与资产

- DSH 支持未压缩 JSONL 流式读取和有界 Zstd 解压。
- 限制单行大小、解压字节、记录数和会话大小。
- `.hcp` 限制压缩包、解压包、单条目和条目数量。
- 资产通过 AssetClient 边界处理，包导入导出执行 SHA-256 校验。

## 11. 持久化与审计

SQLite Store 使用 Node 内置 `node:sqlite`，主要表包括：

| 表 | 内容 |
|---|---|
| `jobs` | 任务状态、进度、重试和结果 |
| `operations` | 迁移计划、状态、幂等键、journal 和验证 |
| `backups` | 备份路径、大小、哈希和元数据 |
| `audits` | 操作、插件、结果、时间和 trace ID |
| `session_overrides` | 标题覆盖、归档、删除和恢复状态 |

关键索引覆盖任务状态、操作 ID、稳定迁移键、活动稳定键、幂等键、备份操作 ID 和会话生命周期。

## 12. 构建、测试与发布

### 12.1 常用命令

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm dev
corepack pnpm typecheck
corepack pnpm test
corepack pnpm lint
corepack pnpm build
corepack pnpm package:smoke
corepack pnpm version:check
```

### 12.2 测试层次

| 层次 | 覆盖内容 |
|---|---|
| Protocol | Manifest、IR、TransferPlan、hash 和 Schema |
| Plugin SDK | RPC、错误、运行时守卫和 AssetClient |
| Core | 计划、执行、幂等、备份、验证、回滚和恢复 |
| Adapter | 各工具原生格式、路径、原子写和回滚 |
| Plugin runtime | 打包后的 worker、文件系统根和子进程行为 |
| CLI / MCP | 命令、输出、确认、退出码和工具调用 |
| Renderer / Desktop | 主题、项目摘要、设置、插件和迁移逻辑 |

### 12.3 发布产物

发布工程生成 Windows 安装版、便携版、App Safe ZIP、Portable Safe ZIP、更新清单、SBOM、SHA-256 校验和与发布清单。产品版本以根 `package.json` 为唯一来源，适配器包保留独立版本。

## 13. 关键实现索引

| 主题 | 实现 |
|---|---|
| Core 门面 | [harness-bridge.ts](<../packages/core/src/harness-bridge.ts#L24-L49>) |
| 适配器接口 | [types.ts](<../packages/plugin-sdk/src/types.ts#L66-L80>) |
| 插件 worker | [worker.ts](<../packages/plugin-sdk/src/worker.ts#L42-L64>) |
| 运行时守卫 | [runtime-guards.ts](<../packages/plugin-sdk/src/runtime-guards.ts#L698-L711>) |
| 插件注册与权限 | [plugin-registry.ts](<../packages/core/src/plugin-registry.ts#L46-L125>) |
| 迁移计划 | [transfer-planner.ts](<../packages/core/src/transfer-planner.ts#L35-L163>) |
| 迁移执行 | [transfer-executor.ts](<../packages/core/src/transfer-executor.ts#L220-L475>) |
| 文件原子写 | [common.ts](<../packages/adapters/dsh/src/common.ts#L287-L325>) |
| Continue 原子写与回滚 | [native-write.ts](<../plugins/continue/src/native-write.ts#L504-L717>) |
| Alma 事务写入 | [index.ts](<../packages/adapters/alma/src/index.ts#L624-L853>) |
| 桌面插件管理 | [plugins.ts](<../apps/desktop/src/main/plugins.ts#L827-L1079>) |
| 发现缓存 | [CoreClient.ts](<../apps/desktop/src/main/CoreClient.ts#L444-L529>) |
| DSH 摘要缓存 | [index.ts](<../packages/adapters/dsh/src/index.ts#L1263-L1496>) |
| CLI Core 装配 | [core.ts](<../apps/cli/src/core.ts#L894-L938>) |
| CLI 命令 | [cli.ts](<../apps/cli/src/cli.ts#L47-L80>) |
| 可移植包 | [transfer-package.ts](<../packages/core/src/transfer-package.ts#L69-L235>) |
| 插件商店构建 | [build-plugin-store.mjs](<../scripts/build-plugin-store.mjs#L5-L23>) |
