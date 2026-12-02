# HarnessBridge 项目地图与架构梳理

> 本文面向开发者，目标是把“项目由什么组成、数据怎么流、哪些文件最关键、当前风险是什么、下一步怎么改”一次说清。

## 1. 项目定位

HarnessBridge 是一个跨 AI Harness 的会话迁移工作台，负责把 Claude Code、Codex、DeepSeek Harness、Antigravity、Alma 等客户端里的对话读取为统一 IR，再写入目标客户端。

核心价值：

- 统一不同 AI 客户端的数据格式。
- 迁移前做兼容性、备份、冲突和路径检查。
- 迁移后做读回验证、确认式回滚和审计。
- 通过插件协议扩展新 Harness。
- 同时提供桌面 GUI、CLI 和 MCP 入口。

## 2. 总体架构

```mermaid
flowchart LR
  User[用户] --> GUI[Electron + React GUI]
  User --> CLI[CLI / MCP]
  GUI --> CoreClient[Desktop CoreClient]
  CLI --> Core[HarnessBridge Core]
  CoreClient --> Core
  Core --> Registry[Plugin Registry]
  Registry --> Adapters[Harness Adapters]
  Adapters --> Sources[Claude / Codex / DSH / Antigravity / Alma]
  Core --> Planner[Transfer Planner]
  Planner --> Executor[Transfer Executor]
  Executor --> Store[(SQLite / Memory Store)]
  Executor --> Backups[Backup Manager]
  Executor --> Audit[Audit Log]
  GUI --> Plugins[Plugin Manager]
  Plugins --> Registry
```

关键边界：

- `packages/protocol` 只定义协议和 Schema，不依赖运行时。
- `packages/plugin-sdk` 提供插件开发接口和错误体系。
- `packages/core` 实现迁移引擎，与 Electron 无关。
- `apps/desktop` 负责进程、窗口、IPC、插件加载和桌面生命周期。
- `apps/renderer` 只负责 UI 和用户交互。
- `packages/adapters/*` 负责各家 Harness 的原生格式读写。

## 3. 模块职责

| 模块 | 路径 | 主要职责 |
|---|---|---|
| Protocol | `packages/protocol/src` | Manifest、IR、TransferPlan、Operation、RPC、 canonical hash |
| Plugin SDK | `packages/plugin-sdk/src` | `defineAdapter`、`PluginError`、`DomainCode`、插件上下文类型 |
| Core | `packages/core/src` | 注册表、会话服务、迁移计划、执行器、备份、审计、SQLite |
| Desktop Main | `apps/desktop/src/main` | Electron 主进程、IPC、CoreClient、插件管理、崩溃与 debug 日志 |
| Preload | `apps/desktop/src/preload` | 暴露 `window.harnessbridge` API |
| Renderer | `apps/renderer/src` | 页面、状态、主题、迁移向导、插件页、设置页 |
| CLI | `apps/cli/src` | 命令行与 MCP，真实 Core 模式和 mock 模式 |
| Adapters | `packages/adapters/*` | 各 Harness 的 detect/list/read/write/verify/rollback/resume |

## 4. 核心领域模型

### 4.1 AdapterManifest

Manifest 是插件契约，核心字段包括：

- `id`、`version`、`apiVersion`
- `capabilities`
- `permissions`
- `limits`
- `compatibility`
- `handoff`
- `extensions`

定义位置：`packages/protocol/src/manifest.ts`。

### 4.2 IR

IR 是跨 Harness 的统一会话表示，包含：

- `session`：来源、标题、项目、模型、时间、生命周期、源指纹。
- `entries`：user / assistant / system 消息。
- `blocks`：text、reasoning、tool_call、tool_result、image、unknown 等。
- `assets`：附件。
- `checkpoints`：检查点。
- `degradations`：降级信息。
- `handoff`：交接内容。

定义位置：`packages/protocol/src/ir.ts`。

### 4.3 TransferPlan 与 Operation

- `TransferPlan` 描述一次迁移的步骤、策略、能力、备份和哈希。
- `OperationRecord` 描述执行状态、进度、结果、验证、错误和回滚状态。

Core 入口：`packages/core/src/harness-bridge.ts:22`。

## 5. 迁移数据流

```mermaid
sequenceDiagram
  participant U as 用户
  participant R as Renderer
  participant C as Desktop CoreClient
  participant H as HarnessBridge Core
  participant S as 源 Adapter
  participant T as 目标 Adapter
  participant D as SQLite / Backup

  U->>R: 选择来源、目标和会话
  R->>C: inspectMigration(request)
  C->>H: discover / listSessions 摘要
  H-->>C: 会话摘要与能力
  C-->>R: 轻量预检结果
  U->>R: 点击开始迁移
  R->>C: startMigration(request, onProgress)
  loop 每条会话
    C->>H: readSession(source)
    H->>S: readSession(ref)
    S-->>H: IR
    C->>H: planTransfer(ir, target, options)
    H->>T: planWrite(ir, target, options)
    T-->>H: WritePlan
    H-->>C: TransferPlan
    C->>H: applyTransfer(plan)
    H->>D: snapshot / backup
    H->>T: beginWrite / commitWrite
    T-->>H: WriteResult
    H->>T: verifySession(target)
    H-->>C: OperationRecord
    C-->>R: progress
  end
  C-->>R: MigrationRecord
```

关键实现：

- 轻量预检：`apps/desktop/src/main/CoreClient.ts` 的 `inspectMigration`。
- 计划生成：`packages/core/src/transfer-planner.ts`。
- 执行与验证：`packages/core/src/transfer-executor.ts`。
- 桌面批量迁移：`CoreClient.startMigration` 逐条处理并在每条后释放 IR、清理缓存和 GC。

## 6. Adapter 能力矩阵

| Adapter | 源格式 | 目标写回 | 原生读回 | 回滚 |
|---|---|---|---|---|
| Mock | 内存 fixture | 内存 | 是 | 是 |
| Claude Code | JSONL | 原生 JSONL | 是 | 视实现 |
| Codex | rollout JSONL | 原生 JSONL | 是 | 视实现 |
| DSH | V4 JSONL / Zstd | 原生 V4 JSONL / Zstd | 是 | 视实现 |
| Antigravity | SQLite + transcript JSONL | 官方 `agentapi` 原生会话，12K 分块 | 是 | 备份后删除 |
| Alma | SQLite chat DB | 原生 workspace/thread/messages 事务 | 是 | 删除本次记录 |

> 能力声明需要按读侧和写侧分别理解。Antigravity 虽然声明了 `tool.calls/tool.results/images/artifacts`，但写侧实际把历史序列化为 Markdown 用户消息；Alma 的图片、artifact 和未知 part 仍存在静默丢失风险。资产传输链路在 Core 层尚未实现。

### 6.1 DSH 适配器要点

- 流式读取未压缩 JSONL。
- 压缩文件有界读取后逐帧解压。
- 自定义 Buffer 行分割，同遍计算 SHA-256。
- 限制解压量、单行大小和记录数，避免大会话打爆主进程。
- 路径优先查找会话，避免顺序试读前序文件。
- 读取原生 `session_projcache_archive_manager_v2` 标题索引作为兜底。

### 6.2 Antigravity 适配器要点

- 通过 `language_server.exe agentapi` 创建原生会话。
- 长内容按 12K 字符分块，后续使用 `send-message`。
- 从 `daemon/hub_*.json` 读取 language server 地址和 CSRF token。
- 支持现有项目 ID；未知项目 ID 不传给 API。
- 创建后修补 `workspace_uris` / `project_id`。
- 失败抛错，不静默回退 handoff。

### 6.3 Alma 适配器要点

- 使用 `BEGIN IMMEDIATE` 事务。
- 创建或复用 workspace。
- 创建 thread 和 messages。
- 保留 text、reasoning、tool parts。
- 写 `activePath`、parent/depth/slot/timestamp/metadata。
- 读回验证消息数、workspace、activePath 和内容 hash。
- 回滚只删除本次 thread/messages，复用 workspace 时保留工作区。

## 7. 桌面运行时

### 7.1 主进程

关键文件：

- `apps/desktop/src/main/main.ts`：应用入口、窗口、IPC、导航安全。
- `apps/desktop/src/main/CoreClient.ts`：GUI 与 Core 的适配层。
- `apps/desktop/src/main/plugins.ts`：本地/GitHub 插件安装、加载、启停。
- `apps/desktop/src/main/crash-guard.ts`：renderer 崩溃恢复。
- `apps/desktop/src/main/debug-log.ts`：debug 和 Electron 原生日志。

### 7.2 Renderer

关键文件：

- `apps/renderer/src/App.tsx`：页面路由和全局错误边界。
- `apps/renderer/src/state/AppContext.tsx`：工具、会话、历史、设置、选择状态。
- `apps/renderer/src/pages/MigrationWizard.tsx`：三步迁移向导。
- `apps/renderer/src/components/ConversationPicker.tsx`：会话搜索、分组、虚拟化选择。
- `apps/renderer/src/pages/PluginsPage.tsx`：插件管理。
- `apps/renderer/src/pages/SettingsPage.tsx`：主题、工具图标、迁移默认值。

当前 UI 状态管理使用 React Context，没有引入独立状态库；路由使用 hash + History API，没有引入 React Router。

## 8. 插件系统

插件安装目录：

```text
<userData>/harnessbridge/plugins
```

安装方式：

- 本地文件夹。
- GitHub 仓库 / `owner/repo`。

加载流程：

1. 读取 `plugin.json`。
2. 校验 Manifest。
3. 解析入口：`plugin.json.entrypoint` → `package.json.main`。
4. 动态 import。
5. 校验 Adapter 方法。
6. 注册到 Core。
7. 启停状态持久化。

文档入口：

- `docs/plugins/README.md`
- `apps/desktop/PLUGINS.md`

## 9. 构建、测试与发布

### 9.1 Workspace

- pnpm workspace。
- TypeScript strict。
- Vitest。
- Electron 37 + React 19 + Vite 7。

### 9.2 当前测试

- Protocol、Plugin SDK、Core。
- 5 个适配器。
- CLI / MCP。
- Renderer 主题和颜色。
- Desktop 主题设置。

### 9.3 发布产物

- NSIS 安装版。
- Portable 便携版。
- 常驻 App 安全包。
- C# 安全启动器。

### 9.4 工程化现状

| 项目 | 当前状态 |
|---|---|
| Workspace | pnpm 11.15.1，13 个实际参与构建/检查的项目 |
| 类型检查 | 根 `corepack pnpm typecheck`，递归覆盖所有包 |
| 测试 | 根 `corepack pnpm test`，覆盖 Protocol、Plugin SDK、Core、Adapter、CLI/MCP、Renderer、Desktop |
| Lint | 根 `corepack pnpm lint`，覆盖工程脚本、launcher 脚本和 Vite/ESLint 配置 |
| CI | `.github/workflows/ci.yml`，windows-latest，frozen install → typecheck → test → build → package smoke |
| 发布输出 | 默认仓库根 `release/`，支持 `HARNESSBRIDGE_RELEASE_DIR` 覆盖 |
| 自动更新 | electron-updater + generic provider，生成 `latest.yml` 与 `app-update.yml` |
| 签名 | 支持 `CSC_LINK` / `CSC_KEY_PASSWORD` CI Secret，证书不进入仓库 |
| SBOM | pnpm 原生 CycloneDX，基于 frozen lockfile |
| 校验和 | `SHA256SUMS.txt` + `release-manifest.json` |
| Launcher | 版本注入 + .NET 8 单文件编译 + 可选 Authenticode |
| Safe ZIP | App Safe 与 Portable Safe 两种结构，打包时自动验真 |
| 文档 | `docs/README.md` 与 `docs/engineering/release.md` |

## 10. 当前优势

- Core 与 Electron 解耦，可复用于 CLI/MCP。
- IR + Manifest 契约清晰，适配器边界稳定。
- 迁移具备计划、备份、执行、验证、回滚、审计闭环。
- DSH 大会话采用流式读取，内存风险已显著降低。
- Antigravity 和 Alma 都已实现原生写回。
- 桌面端有崩溃恢复、debug 日志和 Windows dump。
- 插件支持本地和 GitHub 安装，文档完整。

## 11. 主要风险与技术债

### P0

1. **Core 丢失 adapter 解析后的真实 target**
   - `TransferPlanner` 第一次 `planWrite` 只保留 `id/losses/estimatedBytes`，`TransferPlan.target` 仍是通用 ref（`packages/core/src/transfer-planner.ts:62-127`）。
   - `TransferExecutor` 第二次 `planWrite` 后，`beginWrite` 仍传 `target: plan.target`（`packages/core/src/transfer-executor.ts:174-199`）。
   - DSH / Claude / Codex 的 `beginWrite/commitWrite/verify` 依赖真实 `target.nativeId/path/metadata.root`，adapter 单测直接使用 `planWrite().target`，绕过了 Core 集成问题。
   - 结果：文件型目标在 Core 集成路径下可能在 commit 验证或 executor 二次验证失败并回滚。

2. **资产迁移链路未实现**
   - 所有 adapter 只填写 `assetRequirements`。
   - Core 没有读取、上传、下载或复制资产。
   - `PluginRegistry.withContext` 每次创建 `new MemoryAssetClient()`（`packages/core/src/plugin-registry.ts:85-96`），内置 adapter 也没有调用 `assetClient`。
   - 图片和附件当前只写占位符或 `asset:` 引用。

3. **Alma 作为源时存在指纹语义冲突**
   - Alma `fingerprint` 是 thread + messages 的 canonical content hash（`packages/adapters/alma/src/index.ts:428-445`）。
   - `locator.filePath` 是 `chat_threads.db`。
   - 目标 adapter 的 `assertSourceUnchanged` 对数据库文件字节做 SHA-256 后与该 content hash 比较（`packages/adapters/dsh/src/common.ts:341-353`）。
   - Alma → 文件型目标会稳定误报 `SOURCE_CHANGED`。

4. **项目未纳入父仓库跟踪**
   - HPort 已初始化为独立 Git 仓库，版本管理与发布流程已分离。

6. **插件仍在主进程动态 import**
   - JS 异常可捕获，但 native addon 崩溃可能直接终止主进程。

7. **真实 Core 失败会静默降级 Mock，但 UI 不感知**
   - `apps/desktop/src/main/main.ts:343-361` 捕获真实 CoreClient 初始化失败后创建 `MockCoreClient`。
   - preload 仍暴露完整原生 API，Renderer 仍显示“Desktop API 已连接”。
   - 用户可能把示例工具、示例会话和示例历史当成本机真实数据。

8. **真实能力与 UI 承诺不一致**
   - `CoreClient` 的 `closeTarget/openTarget` 是空实现，但 UI 提示已关闭/已打开。
   - 预检把 `targetRunning`、`degradedCount`、`sensitiveCount` 固定为保守值。
   - `partial/failed` 迁移结果仍显示成功 toast 和成功结果页。
   - 设置保存失败被吞掉，页面仍显示“已保存”；`toolStyles` 在真实 IPC 校验中被丢弃。

### P1

4. **JobQueue 并发与恢复语义不完整**
   - `pump` 中 `await run` 使 `concurrency > 1` 仍实际串行（`packages/core/src/job-queue.ts:85-95`）。
   - handler 只在内存，重启后无法恢复 queued/running 作业。
   - `COMMIT_UNKNOWN`、`resumeToken` 和提交结果尚未进入持久化 OperationRecord。

5. **权限、取消和进度上下文偏弱**
   - 注册时直接授予 Manifest 全部权限。
   - `PluginRegistry.withContext` 的 `AbortController` 从未 abort，`reportProgress` 和日志为空。
   - SDK Server 与 Core Registry 的能力/权限规则重复，存在策略漂移。

6. **CoreClient 偏厚**
   - 同时负责设置、插件、发现、会话转换、迁移编排和回滚映射，建议拆成 SettingsStore、DiscoveryService、MigrationService、PluginService。

5. **MigrationWizard 单文件偏大**
   - 步骤、表单、预检、执行、结果、回滚都集中在一个组件，建议拆成 Step1/Step2/Step3/ResultPanel。

### P2

8. **Adapter 公共代码重复**
   - PathRef、原子写、JSONL、SQLite 打开等工具在多个适配器中重复，建议抽 `@harnessbridge/adapter-kit`。

9. **原生写回验证标准不统一**
   - 文件型、SQLite 型、API 型适配器的 verify 维度不同，建议建立 capability profile 和统一验证报告。

10. **Desktop 与 Renderer 契约双份维护**
    - `apps/desktop/src/shared/types.ts` 与 `apps/renderer/src/types.ts` 复制了 Tool、Conversation、MigrationRequest、AppSettings、HarnessBridgeApi。
    - `PageId` 已出现漂移，`toolStyles` 也曾在主进程校验中丢失。

11. **Renderer 状态管理偏薄**
    - `AppContext.refresh` 使用 `Promise.all`，任一接口失败会阻止其他成功结果更新。
    - `setSettings` 吞掉保存错误，设置页无法区分 saving/saved/error。
    - 迁移向导单文件承载步骤、预检、执行、结果和回滚，状态数量多。

12. **Adapter 失败与降级语义不统一**
    - DSH 对损坏、超限或不支持的源可能返回空 placeholder IR，迁移仍继续。
    - Codex 写回硬编码 `approval_policy: "never"` 和 `sandbox_policy: workspace-write`。
    - 取消信号和超时未完整接入内置 adapter。
    - Antigravity rollback 在备份复制失败后仍可能继续删除原生会话文件。

13. **文档与实现同步成本**
    - 文档较完整，但适配器能力、限制和发布说明仍需随版本自动生成或定期核对。

## 12. 建议路线

### 阶段 1：Core 正确性打底

- 修复 TransferPlanner/Executor 丢失 adapter 真实 target 的问题。
- 建立真实资产迁移链路，替换 MemoryAssetClient 占位实现。
- 统一源指纹语义，区分文件字节哈希与记录内容哈希。
- 为 Core 增加真实 adapter 集成测试，不再只覆盖 mock。

### 阶段 2：工程化打底

- 已将 `harness_bridge` 工程化基线落地；纳入父仓库或独立 Git 仓库仍由维护者决定。
- 发布输出已改为相对 `release/`，支持 `HARNESSBRIDGE_RELEASE_DIR`。
- 已增加 GitHub Actions：typecheck、test、build、package smoke。
- 已统一根 test/lint 门禁，renderer/desktop 测试进入根门禁。
- 发布链路已脚本化：Authenticode 签名、checksum、SBOM、latest.yml 和 electron-updater。
- launcher 编译、Safe ZIP 制作和版本号注入已脚本化。

### 阶段 4：Core 与 Desktop 解耦

- 拆分 CoreClient。
- 抽出 MigrationService。
- 将插件加载迁移到独立进程或 worker。
- 为插件崩溃增加超时和自动禁用。

### 阶段 5：UI 模块化

- 拆分 MigrationWizard。
- 引入轻量路由或集中式路由表。
- 将会话选择状态从全局 Context 拆到向导局部状态。
- 增加 UI E2E 测试。

### 阶段 6：Adapter 平台化

- 新增 `@harnessbridge/adapter-kit`。
- 统一 SQLite、JSONL、Zstd、原子写、回滚备份工具。
- 建立 adapter conformance test suite。
- 为新 Harness 提供脚手架命令。

## 13. 关键文件索引

| 主题 | 文件 |
|---|---|
| Core 门面 | `packages/core/src/harness-bridge.ts:22` |
| 迁移计划 | `packages/core/src/transfer-planner.ts` |
| 迁移执行 | `packages/core/src/transfer-executor.ts` |
| 插件注册 | `packages/core/src/plugin-registry.ts` |
| 会话服务 | `packages/core/src/session-service.ts` |
| SQLite 存储 | `packages/core/src/storage/sqlite.ts` |
| IR Schema | `packages/protocol/src/ir.ts` |
| Manifest Schema | `packages/protocol/src/manifest.ts` |
| 桌面 Core 适配 | `apps/desktop/src/main/CoreClient.ts:169` |
| Electron 入口 | `apps/desktop/src/main/main.ts` |
| 插件管理 | `apps/desktop/src/main/plugins.ts` |
| Renderer 状态 | `apps/renderer/src/state/AppContext.tsx:66` |
| 迁移向导 | `apps/renderer/src/pages/MigrationWizard.tsx` |
| DSH 适配器 | `packages/adapters/dsh/src/index.ts` |
| Antigravity 适配器 | `packages/adapters/antigravity/src/index.ts` |
| Alma 适配器 | `packages/adapters/alma/src/index.ts` |

## 14. 结论

HarnessBridge 已经具备完整产品骨架：协议、Core、插件、桌面、CLI、适配器、备份、回滚、审计和发布链路都已打通。

当前最需要优先做的不是继续堆功能，而是：

1. 修复 Core 丢失真实 target、资产链路缺失、Alma 指纹冲突三个 P0。
2. 拆分过厚的 CoreClient 与 MigrationWizard。
3. 将插件加载移出主进程。
4. 统一 adapter 公共工具和 conformance 测试。
5. 决定 `harness_bridge` 的 Git 仓库归属并持续维护发布 Secret。

完成这五项后，项目会从“能用的个人工具”进入“可协作、可维护、可长期扩展的工程化产品”阶段。
