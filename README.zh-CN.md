# HPort


<p align="center"><strong>中文</strong> | <a href="README.en.md">English</a></p>
HPort 是一个本地优先的 AI 对话迁移工作台。它把不同 AI 工具中的会话读取为统一中间表示（IR），再按照目标工具的原生格式写入，并提供预检、备份、验证、审计和回滚。

桌面端使用 Electron、React 和 TypeScript；迁移引擎与 Electron 解耦，桌面 GUI、CLI 和 MCP 共用同一个 HCP-1 Core。

## 功能概览

| 功能 | 说明 |
|---|---|
| 对话迁移 | 在来源工具和目标工具之间迁移一个或多个会话 |
| 我的对话 | 搜索、预览、继续、归档或删除本地 AI 工具中的会话 |
| 迁移记录 | 查看进行中、成功、部分失败、失败和已回滚的任务 |
| 可移植迁移包 | 导出 `.hcp` 文件，在另一台设备上检查并导入 |
| 插件商店 | 安装内置适配器，或从本地文件夹、GitHub、GitCode 安装第三方插件 |
| 本地优先 | 会话读取、转换、写入、备份和审计均在本地完成 |
| 安全迁移 | 源指纹、能力协商、原子发布、读回验证、journal 和回滚 |
| 专业模式 | 能力矩阵、插件权限、运行日志、数据路径、协议调试和使用统计 |

## 支持工具

### 内置适配器

| 工具 | 类型 | 读取 | 写入 | 说明 |
|---|---|---|---|---|
| Claude Code | CLI | 是 | 是 | 原生 JSONL 会话，支持工具调用、压缩和分支信息 |
| Codex | CLI | 是 | 是 | 原生 rollout JSONL/Zstd，支持会话索引标题 |
| DeepSeek Harness | 桌面端 | 是 | 是 | V4 JSONL/Zstd，支持流式读取和摘要缓存 |
| Antigravity | IDE | 是 | 通过插件 | 内置适配器负责发现、读取和 handoff；原生写入由 Antigravity Native 插件提供 |
| Alma | 桌面端 | 是 | 是 | 原生 SQLite 会话，使用事务写入和补偿式回滚 |
| Mock | 开发 | 是 | 是 | 用于协议、CLI 和自动化测试，不对应真实工具 |

具体能力以每个适配器的 Manifest 和目标工具版本为准。只读工具会明确降级为 handoff，不会伪装成原生写入成功。

### 内置插件商店

商店当前提供以下插件：

| 插件 | 主要能力 |
|---|---|
| Claude Code | 读取和写入 Claude Code 原生 JSONL |
| Antigravity Native | 以原生 SQLite/protobuf 结构写入 Antigravity |
| TRAE | 读取 TRAE CN / TRAE 本地会话，只读和 handoff |
| Cursor | 读取 Cursor Composer 会话，只读和 handoff |
| Pi | 读取和写入 Pi 官方 JSONL 会话 |
| WorkBuddy | 读取和写入 WorkBuddy SQLite + JSONL 会话 |
| Qwen Code | 读取 Qwen Code JSONL，只读和 handoff |
| OpenCode | 读取 OpenCode SQLite，通过官方 CLI import 写入 |
| Aider | 读取和写入 Aider Markdown 历史 |
| Continue | 读取和写入 Continue 会话 JSON 与索引 |

插件可以从本地文件夹、GitHub 或 GitCode 安装。安装器会递归查找仓库中的 `plugin.json`，因此一个仓库可以同时包含多个插件；每个插件会安装到独立子目录并分别启停。

## 迁移方式

| 界面用语 | 底层模式 | 含义 |
|---|---|---|
| 原工具续聊 | `resume` | 在来源工具中继续原会话 |
| 完整迁移 | `native` | 写入目标工具的原生会话库 |
| 上下文续聊 | `handoff` | 生成目标工具可接收的上下文或交接文件 |
| 备份对话 | `archive` | 导出可移植对话包，用于备份和迁移 |

## 工作区与项目模型

CLI 和 IDE 型工具都围绕工作区路径组织会话：

- CLI 的 `discover --cwd` 和 `read --cwd` 用于按工作目录筛选或补充定位信息。
- `plan` 会继承 IR 中的 `projectRef`、稳定项目键和来源路径。
- IDE 型目标支持三种位置模式：复用源工作区、选择已有工作区、自定义目标目录。
- 路径是跨客户端项目映射的主键；同名但不同路径视为不同项目。
- 目标工作区不存在时，由适配器创建最小项目记录；复用已有工作区时保留其名称、图标和配置。
- `.hcp` 导入支持 `--target-path` 和 `--map old=new`，用于跨设备路径重映射。

## HCP-1 适配器接口

HCP-1 定义语言无关的插件契约，包括 Manifest、统一 IR、stdio NDJSON JSON-RPC、能力与权限协商、迁移生命周期和错误模型。

每个适配器实现 `HarnessAdapter`，必填方法包括：

```ts
detect(ctx)
listSessions(ctx, query?)
readSession(ctx, ref)
planWrite(ctx, input)
beginWrite(ctx, plan, options)
commitWrite(ctx, operation, options?)
verifySession(ctx, ref, expected?)
resumePlan(ctx, ref, options?)
```

可选方法包括 `rollbackWrite`、`operationStatus`、`cancelOperation` 和 `dispose`。完整字段和状态机见 [HCP-1 协议](<docs/protocol/HCP-1.md>) 与 [设计文档](<docs/DESIGN.zh-CN.md>)。

## 原子写入与回滚

HPort 将一次迁移拆成可恢复阶段：

1. 读取来源并计算源指纹。
2. 生成迁移计划和目标写入计划。
3. 创建来源快照或目标基线备份。
4. `beginWrite` 写入 staging 和 journal。
5. `commitWrite` 发布目标文件或提交数据库事务。
6. `verifySession` 读回并校验内容、数量、工作区和来源修订。
7. 失败时按 journal 回滚；提交结果不明确时进入 `COMMIT_UNKNOWN`，先复核再处理。

文件型适配器通常使用“同目录临时文件 → 写入并 fsync → 校验 SHA-256 → rename 发布”。SQLite 型适配器使用事务或补偿式回滚。回滚只移除本次创建的会话和 sidecar；复用已有的工作区或项目时会保留。

桌面端和 CLI 都要求显式确认写入或回滚。迁移结果会区分 `WRITTEN`、`LISTED`、`OPENABLE` 和 `RESUMABLE`，按实际验证等级展示。

## 本地优先与隐私

- 迁移 Core 不包含云同步，也不把会话内容上传到 HPort 服务。
- 应用数据保存在本地用户数据目录，包括 SQLite 操作库、设置、迁移历史、发现缓存、插件状态和备份。
- 来源会话默认只读；完整迁移创建目标副本，不删除来源内容。
- 外部插件运行在独立子进程中，通过 stdio JSON-RPC 通信；主进程不直接导入第三方插件代码。
- 插件运行时限制文件系统根目录、环境变量、网络主机、子进程、原生 addon、worker thread 和 inspector。
- 迁移前可扫描私钥、API key、token、密码和内网地址，并选择提示、自动脱敏或停止。
- 自动脱敏使用内存中的临时只读源，原会话保持不变。
- 打包版会检查应用更新；从 GitHub 或 GitCode 安装插件时会访问对应仓库。上述网络行为与会话迁移 Core 分离。

## 性能与缓存

- 桌面端并发发现各工具会话，发现结果缓存 10 分钟，并持久化到本地 JSON。
- 过期缓存先返回旧结果，再延迟刷新；单插件发现超过 8 秒时返回超时结果，其他插件与页面继续。
- DSH 适配器维护文件级摘要缓存，以文件大小、修改时间、工作区指纹和适配器版本判断是否复用。
- DSH 摘要扫描使用有限并发，标题缺失时读取原生标题索引兜底。
- Core 缓存已读取的 IR，写入、回滚或批量任务结束后主动失效。
- 批量迁移按用户设置的并发数处理，每条任务结束后清理 IR 缓存并触发垃圾回收。
- `.hcp` 包对 IR 和资产执行 SHA-256 校验，并限制压缩包大小、解压大小和条目数量。

## 快速开始

### 环境要求

- Node.js 22.13 或更高版本；发布工程使用 Node.js 24。
- pnpm 11.15.1。
- 构建 Windows 启动器时需要 .NET 8 SDK。

### 安装与启动

```bash
corepack enable
corepack prepare pnpm@11.15.1 --activate
corepack pnpm install --frozen-lockfile
corepack pnpm dev
```

### 构建与测试

```bash
# 类型检查
corepack pnpm typecheck

# 单元测试、集成测试和插件运行时测试
corepack pnpm test

# 工程脚本与配置检查
corepack pnpm lint

# 构建全部 workspace 包
corepack pnpm build

# 构建 Windows 安装版/便携版并执行打包冒烟测试
corepack pnpm package:smoke

# 检查产品版本是否一致
corepack pnpm version:check
```

## CLI 快速开始

```bash
# 构建 CLI
corepack pnpm --filter @harnessbridge/cli build

# 查看命令
node apps/cli/dist/index.js --help

# 默认使用 Mock，适合验证协议和命令链路
node apps/cli/dist/index.js plugins list --json
node apps/cli/dist/index.js discover --plugin mock --json
node apps/cli/dist/index.js read --plugin mock --session mock-session-1 --out session.ir.json --json
node apps/cli/dist/index.js plan --source mock --target mock.target --input session.ir.json --dry-run --json
node apps/cli/dist/index.js apply --plan plan.json --yes --json

# 启动 MCP stdio 服务
node apps/cli/dist/index.js mcp --stdio
```

切换到真实 Core 和内置适配器：

```powershell
$env:HCP_ADAPTER = "core"
node apps/cli/dist/index.js plugins list --json
```

POSIX shell 使用 `HCP_ADAPTER=core`。CLI 默认状态目录位于临时目录，可通过 `HCP_STATE_DIR` 或 `--state-dir` 指定；Core 数据库可通过 `HCP_CORE_DB` 指定。

## 仓库结构

```text
apps/
  desktop/    Electron 主进程、preload、IPC、CoreClient、插件管理
  renderer/   React 页面、状态、主题和迁移向导
  cli/        hcp 命令行与 MCP stdio 服务
packages/
  protocol/   HCP-1 Manifest、IR、TransferPlan、RPC 和 Schema
  plugin-sdk/ HarnessAdapter 类型、插件 worker、运行时守卫和 AssetClient
  core/       插件注册、会话服务、计划、执行、备份、审计和 SQLite
  adapters/   内置 Claude Code、Codex、DSH、Antigravity、Alma、Mock 适配器
plugins/      内置插件商店中的独立插件包
scripts/      构建、打包、版本、隐私扫描、SBOM 和发布脚本
docs/         协议、设计、插件和工程文档
```

## 进一步阅读

- [架构与详细设计](<docs/DESIGN.zh-CN.md>)
- [HCP-1 插件协议](<docs/protocol/HCP-1.md>)
- [第三方插件开发与安装](<docs/plugins/README.md>)
- [发布与升级规范](<docs/engineering/release.md>)
- [贡献指南](<CONTRIBUTING.md>)
