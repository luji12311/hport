<p align="center">
  <img src="apps/renderer/public/brand/hport-mark.svg" width="112" height="112" alt="HPort logo">
</p>

<h1 align="center">HPort</h1>
<p align="center"><strong>本地优先的 AI 对话迁移工作台</strong></p>
<p align="center">在 Claude Code、Codex、DSH、TRAE、Cursor 等工具之间安全迁移对话，保留项目、工具调用、思考过程和完整上下文。</p>
<p align="center">
  <a href="https://github.com/luji12311/hport/releases/latest">下载</a> ·
  <a href="https://github.com/luji12311/hport/actions/workflows/ci.yml">CI</a> ·
  <a href="README.en.md">English</a>
</p>
<p align="center">
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="MIT License">
  <img src="https://img.shields.io/github/v/release/luji12311/hport" alt="Release">
  <img src="https://github.com/luji12311/hport/actions/workflows/ci.yml/badge.svg" alt="CI">
  <img src="https://img.shields.io/badge/Windows-10%2F11-blue" alt="Windows 10/11">
</p>

HPort 是一个本地优先的 AI 对话迁移工作台。它把不同 AI 工具中的会话读取为统一中间表示（IR），再按照目标工具的原生格式写入，并提供预检、备份、验证、审计和回滚。

桌面端使用 Electron、React 和 TypeScript；迁移引擎与 Electron 解耦，桌面 GUI、CLI 和 MCP 共用同一个 HCP-1 Core。

## 界面预览

<p align="center"><img src="docs/assets/hport-overview.png" width="920" alt="HPort migration wizard"></p>

## 项目重点

### 1. 在各个 AI 软件之间方便迁移

HPort 的核心目标不是“导出几个文本文件”，而是把完整对话从一个 AI 软件搬到另一个软件：

- 自动发现 Claude Code、Codex、DSH、TRAE、Cursor、OpenCode、Aider 等工具中的本地会话。
- 保留用户/助手角色、思考过程、工具调用、工具结果、图片和产物引用。
- 自动处理 CLI 项目、IDE 工作区、子代理和会话分支。
- 根据目标工具能力选择原生写入或 handoff，并明确展示降级项。

### 2. 在不同电脑之间迁移

除了本机跨软件迁移，HPort 还支持跨设备迁移：

- 导出 `.hcp` 可移植迁移包，包含会话、资产和完整性校验。
- 通过 U 盘、网盘或局域网把迁移包带到另一台电脑。
- 在目标电脑检查会话、资产和兼容性，再导入目标 AI 软件。
- 全程本地处理，不需要把对话上传到 HPort 服务器。

### 3. 解决的核心难点

| 难点 | HPort 的解决方式 |
|---|---|
| 数据格式碎片化 | 统一 HCP-1 IR，兼容 JSONL、Zstd、SQLite、SQLCipher、JSON、protobuf 等存储 |
| 项目/工作区语义不一致 | CLI 按项目、IDE 按工作区建模，自动复用或创建目标项目 |
| 工具调用与思考过程丢失 | 保留 reasoning、tool call、tool result、图片和产物引用，并报告降级 |
| 写入成功但目标软件看不到 | 同时处理 transcript、索引、元数据和 sidecar，并进行原生 UI 验收 |
| 迁移中断导致数据损坏 | 源指纹、计划哈希、原子发布、journal、读回验证和精确回滚 |
| 大量历史会话加载慢 | 并行发现、持久化缓存、SQLite 索引和按需读取 |
| 私有加密数据库难读 | 针对 TRAE 等工具实现 SQLCipher 解密、HMAC 校验和缓存清理 |
| 插件权限与安全 | 独立 Worker、声明式文件/网络权限、商店校验和崩溃隔离 |
| 个人隐私 | 本地优先，无账号、无云数据库、无对话上传 |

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

## 详细功能

### 对话库与工作区

- 在一个界面中聚合 CLI、IDE 和桌面端 AI 工具。
- 按应用、项目/工作区、会话模式分组；TRAE、Cursor 等 IDE 工具按真实项目目录展示。
- 支持标题搜索、时间范围、项目、对话/项目模式和生命周期筛选。
- 预览消息、工具调用、工具结果和思考过程。
- 支持重命名、归档、恢复和删除本地会话。

### 迁移向导与预检

- 自动识别来源和目标工具，展示能力矩阵与可写入级别。
- 第三步预检只做目标检测，不拉取目标全部会话，避免长时间等待。
- 支持复用源项目、选择已有项目/工作区、自定义路径。
- 支持跳过、复制、新建和覆盖策略，可配置自动备份。
- 内置常见密钥、令牌、密码、私钥和内网地址扫描，可提示、脱敏或阻止。
- 批量迁移支持并发、逐项结果、失败暂停和进度反馈。

### 插件商店与扩展

- 内置 10 个官方插件，覆盖 Claude Code、Antigravity、TRAE、Cursor、Pi、WorkBuddy、Qwen Code、OpenCode、Aider 和 Continue。
- 支持本地文件夹、GitHub 和 GitCode 安装。
- 一个仓库包含多个 `plugin.json` 时自动批量安装。
- 外部插件运行在独立子进程，按声明的文件系统和网络权限执行。

### 跨设备迁移包

- 导出 `.hcp` 可移植迁移包，包含会话、资产和校验信息。
- 在另一台设备上检查迁移包，再导入目标工具。
- 支持包完整性校验、来源识别和导入结果报告。

### CLI 与 MCP

- `hcp` CLI 提供发现、读取、计划、写入、验证、回滚和恢复命令。
- `hcp mcp --stdio` 通过 Model Context Protocol 暴露同一套 Core 能力。
- CLI 与桌面端共享协议、规划器、执行器和存储安全机制。

### 安全与可恢复性

- HCP-1 统一 IR，保留消息角色、思考、工具调用、工具结果、图片和产物引用。
- 源指纹、计划哈希、幂等键和稳定迁移键防止重复与误写。
- 文件型适配器使用原子发布；数据库型适配器使用事务和补偿回滚。
- 写前 journal、写后读回验证、崩溃恢复和精确回滚。
- 无法确定提交结果时明确标记 `COMMIT_UNKNOWN`，不伪装成功。

### 性能与离线体验

- 并行发现、单插件超时、持久化发现缓存和延迟后台刷新。
- Codex 使用 SQLite 线程索引，避免逐个解压 ZST rollout。
- 批量迁移逐项清理 IR 缓存并让出事件循环，控制内存占用。
- 核心迁移流程无需账号、云数据库或对话上传。

## 参考与致谢

HPort 在存储格式、运行时读取、SQLCipher 处理、transcript 导出和迁移安全方面调研或参考了以下项目。

### Cursor、IDE 与 transcript

| 项目 | 参考内容 |
|---|---|
| [S2thend/cursor-history](https://github.com/S2thend/cursor-history) | Composer、Agent transcript、Store/ACP 的发现、搜索、导出、备份与恢复 |
| [S2thend/cursor-history-mcp](https://github.com/S2thend/cursor-history-mcp) | 将 Cursor 历史能力包装为 MCP 服务 |
| [ay-bh/chat-history](https://github.com/ay-bh/chat-history) | Cursor IDE/CLI/Hooks 只读索引、BM25 搜索和增量指纹 |
| [skillsynchq/txcript](https://github.com/skillsynchq/txcript) | IDE Composer 与 CLI Store 的统一模型、原生写入和 UI oracle 文档 |
| [xhluca/session-migrate](https://github.com/xhluca/session-migrate) | 多 harness 会话迁移与 Cursor CLI Store 兼容 |
| [Nwflower/dsh-chat-import](https://github.com/Nwflower/dsh-chat-import) | Cursor JSONL、composerHeaders、幂等、降级和 WAL 指纹 |
| [thomas-pedersen/cursor-chat-browser](https://github.com/thomas-pedersen/cursor-chat-browser) | workspace/global 读取、搜索和 Markdown/HTML/PDF 导出 |
| [saharmor/cursor-view](https://github.com/saharmor/cursor-view) | Cursor 历史浏览、搜索和 JSON/HTML 导出 |
| [mikhailsal/cursor-chronicle](https://github.com/mikhailsal/cursor-chronicle) | FTS、提取、统计、Markdown 和备份恢复 |
| [Cedriccmh/cursor-trace-exporter](https://github.com/Cedriccmh/cursor-trace-exporter) | 详细 JSON、工具调用和 thinking 字段导出 |

### TRAE、SQLCipher 与导出

| 项目 | 参考内容 |
|---|---|
| [yororoA/Trae2OpenCode](https://github.com/yororoA/Trae2OpenCode) | TRAE 运行时 CDP 读取、分页、工具结果和隔离往返 |
| [0xnolanyu/trae-chat-exporter](https://github.com/0xnolanyu/trae-chat-exporter) | TRAE SQLCipher 提钥与导出流程研究 |
| [ZedeX/trae-chat-decrypt](https://github.com/ZedeX/trae-chat-decrypt) | TRAE schema 证据、内存提钥和 SQLCipher 解密 |
| [yiyiqd/trae-session-export](https://github.com/yiyiqd/trae-session-export) | `server_history_info`、`history_v2` 和任务摘要回退 |
| [xitula/trae-session-export](https://github.com/xitula/trae-session-export) | TRAE 固定 key 兼容与逐页解密 |
| [yuanjing001/trae-chats-exporter](https://github.com/yuanjing001/trae-chats-exporter) | memento/旧 ChatStore 的 thought、tool 和 finish summary 展示 |
| [ameca42/trae-chat-export-to-markdown](https://github.com/ameca42/trae-chat-export-to-markdown) | memento `state.vscdb` 路径发现 |
| [talesov/aitools-extraction](https://github.com/talesov/aitools-extraction) | schema fingerprint、一致快照和 provenance 设计 |
| [hexxyan/trae-db-recovery](https://github.com/hexxyan/trae-db-recovery) | 损坏库恢复和草稿旁路 |
| [RyanRuiLiu/trae-cn-chat-share](https://github.com/RyanRuiLiu/trae-cn-chat-share) | SQLCipher HMAC、WAL、重加密和原子替换 |
| [fanchen000/ChatExporter](https://github.com/fanchen000/ChatExporter) | 工具调用/工具结果统一消息模型 |
| [Oh-My-Trae/trae-db-decrypt](https://github.com/Oh-My-Trae/trae-db-decrypt) | 内存提钥和纯 Python 页解密 |
| [taxueseek/session-digger](https://github.com/taxueseek/session-digger) | 跨工具只读索引与 FTS 思路 |
| [shennian-studio/db-archive-skill](https://github.com/shennian-studio/db-archive-skill) | 提钥、解密和清洁 JSONL 流水线 |
| [Tools-sammeng5232/chat-export-hub](https://github.com/Tools-sammeng5232/chat-export-hub) | 多 Agent live export hub 与调度思路 |

### 迁移框架、协议与界面

| 项目 | 参考内容 |
|---|---|
| [Delight0628/SessionHarbor](https://github.com/Delight0628/SessionHarbor) | 备份、dry-run、事务和回滚框架 |
| [Model Context Protocol](https://github.com/modelcontextprotocol/modelcontextprotocol) | MCP stdio 与工具协议设计 |
| [Cursor 官方文档](https://cursor.com/docs/) | IDE 会话存储、Share/Fork、Hooks 和导入导出边界 |
| [Magpie](https://usemagpie.ai) | 桌面端信息密度和本地 Agent 管理界面参考 |

这些项目是研究和设计参考，不代表 HPort 捆绑了它们的代码；各项目遵循各自许可证。完整调研笔记见 `docs/implementation/`（本地开发资料，不随公开仓库发布）。

## 许可证

HPort 使用 [MIT License](LICENSE)。

内置字体遵循对应开源许可证：Noto Sans SC 使用 SIL Open Font License，DejaVu Sans Mono 使用 DejaVu Fonts License。

## 进一步阅读

- [架构与详细设计](<docs/DESIGN.zh-CN.md>)
- [HCP-1 插件协议](<docs/protocol/HCP-1.md>)
- [第三方插件开发与安装](<docs/plugins/README.md>)
- [发布与升级规范](<docs/engineering/release.md>)
- [贡献指南](<CONTRIBUTING.md>)
