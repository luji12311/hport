# 开发指南

本指南覆盖 HarnessBridge/HPort 的日常开发、打包、适配器接入、Electron 调试、双平台发布和推送前隐私检查。产品版本以根 [package.json](../package.json) 为唯一来源，发布行为由根脚本和[发布运行手册](engineering/release.md)定义。

## 1. 环境前置条件

| 工具 | 版本要求 | 用途 |
|---|---|---|
| Windows | Windows 10/11 x64 | 完整 Electron 打包、launcher 构建、Authenticode 签名 |
| Node.js | 推荐 24；最低 `>=22.13.0` | 构建与脚本运行时 |
| Corepack | 受支持 Node.js 自带 | 激活固定版本的 pnpm |
| pnpm | `11.15.1` | workspace 安装与递归脚本 |
| Git | 当前稳定版 | 源码管理、标签校验、插件安装 |
| PowerShell | 推荐 7 | launcher、Safe ZIP、签名、发布验真 |
| .NET SDK | 8.0 | 构建 Windows launcher |
| Gitleaks 或 TruffleHog | 可选本地工具 | 推送前 secret 扫描 |

[pnpm-workspace.yaml](../pnpm-workspace.yaml) 已把 pnpm store 固定在仓库内的 `.pnpm-store`。保持该配置，避免安装产物散落到仓库外。

```powershell
node --version
corepack --version
git --version
pwsh --version
dotnet --version
```

## 2. 安装依赖

所有命令从仓库根目录执行。

```powershell
corepack enable
corepack prepare pnpm@11.15.1 --activate
corepack pnpm install --frozen-lockfile
```

只有主动修改依赖或 workspace 成员时，才使用不带 `--frozen-lockfile` 的 `corepack pnpm install`，随后提交更新后的 [pnpm-lock.yaml](../pnpm-lock.yaml)。

## 3. 仓库结构

| 区域 | 路径 | 职责 |
|---|---|---|
| 桌面端 | [apps/desktop](../apps/desktop/) | Electron 主进程、IPC、CoreClient、插件管理、打包 |
| 渲染层 | [apps/renderer](../apps/renderer/) | React UI、Vite 开发服务器、渲染层测试 |
| CLI/MCP | [apps/cli](../apps/cli/) | `hcp` 命令与 MCP stdio 入口 |
| 协议 | [packages/protocol](../packages/protocol/) | HCP-1 Schema、IR、Manifest、RPC 类型 |
| 插件 SDK | [packages/plugin-sdk](../packages/plugin-sdk/) | Adapter 接口、worker、运行时辅助函数 |
| Core | [packages/core](../packages/core/) | 发现、规划、执行、验证、回滚、审计 |
| 内置适配器 | [packages/adapters](../packages/adapters/) | 第一方原生格式适配器 |
| 商店插件 | [plugins](../plugins/) | 自包含插件包与商店注册表 |
| 工程脚本 | [scripts](../scripts/) | 版本、SBOM、打包、发布清单、插件商店 |

完整架构和数据流见[项目地图](PROJECT_MAP.md)。

## 4. 启动开发环境

### 桌面端

```powershell
corepack pnpm dev
```

根脚本委托给 `@harnessbridge/desktop`：构建 Core bundle、准备插件商店、监听主进程 TypeScript、启动渲染层并拉起 Electron。

渲染层开发服务器与 Electron 开发壳统一使用 `127.0.0.1:5173`。Vite preview 仍使用 `127.0.0.1:4173`。

### 仅启动渲染层

```powershell
corepack pnpm --filter @harnessbridge/renderer dev
```

界面地址为 `http://127.0.0.1:5173`。Electron IPC API 需要桌面壳承载，因此迁移和插件调试走桌面端流程。

### CLI

```powershell
corepack pnpm --filter @harnessbridge/cli build
node apps/cli/dist/index.js --help

# 真实 Core 与真实适配器
$env:HCP_ADAPTER = "core"
node apps/cli/dist/index.js plugins list --json
node apps/cli/dist/index.js discover --plugin mock --json
```

CLI 默认使用 mock 模式。设置 `HCP_ADAPTER=core` 后启用真实 Core 服务和第一方适配器。

## 5. 构建

```powershell
corepack pnpm build
```

根构建通过 `--workspace-concurrency=1` 串行执行各 workspace 包。桌面端构建会执行主进程类型检查、编译 TypeScript、打包 CoreClient 与插件 worker、构建渲染层、复制渲染层与静态资源，并刷新插件商店。

常用定向构建：

```powershell
corepack pnpm --filter @harnessbridge/protocol build
corepack pnpm --filter @harnessbridge/plugin-sdk build
corepack pnpm --filter @harnessbridge/core build
corepack pnpm --filter @harnessbridge/renderer build
corepack pnpm --filter @harnessbridge/desktop build
```

## 6. 测试

```powershell
corepack pnpm test
```

根测试脚本运行所有 workspace 测试脚本，并统一使用 20 秒 Vitest 超时。覆盖协议、SDK、Core、适配器、CLI/MCP、渲染层工具函数和桌面主进程逻辑。

```powershell
# 定向测试
corepack pnpm --filter @harnessbridge/core test
corepack pnpm --filter @harnessbridge/adapter-claude-code test
corepack pnpm --filter @harnessbridge/renderer test
corepack pnpm --filter @harnessbridge/desktop test

# 单个测试文件
corepack pnpm --filter @harnessbridge/core exec vitest run test/core.test.ts
```

适配器变更还需要完成[新增适配器](#10-新增适配器)中的原生验收门槛。

## 7. Lint 与类型检查

```powershell
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm lint:fix
```

当前 lint 门禁覆盖工程脚本、桌面 launcher 脚本、Vite 配置和 ESLint 配置。TypeScript 源码主要由 `typecheck`、`test` 和 `build` 共同把关。

## 8. 打包与发布产物

### 构建 launcher 和 Windows 安装包

```powershell
# 仅生成目录包
corepack pnpm --filter @harnessbridge/desktop pack

# NSIS 安装器、便携 exe、Safe ZIP、更新元数据
corepack pnpm dist

# 完整打包，并校验产物、checksum、SBOM、目录结构和签名
corepack pnpm package:smoke
```

默认输出到 `release/`。需要时覆盖输出目录：

```powershell
$env:HARNESSBRIDGE_RELEASE_DIR = "<RELEASE_OUTPUT_DIRECTORY>"
corepack pnpm package:smoke
```

`package:smoke` 当前按 `HPort-*` 产物名校验：

- `HPort-Setup-<version>-x64.exe`
- `HPort-Portable-<version>-x64.exe`
- `HPort-App-Safe-<version>-x64.zip`
- `HPort-Portable-Safe-<version>-x64.zip`
- `latest.yml`、`*.blockmap`、`sbom.cdx.json`
- `SHA256SUMS.txt`、`release-manifest.json`
- `win-unpacked/HPort.exe`、launcher、`app.asar`、`app-update.yml`

### 版本管理

```powershell
corepack pnpm version:set <VERSION>
corepack pnpm version:check
```

根版本会同步到 desktop、renderer 和 CLI 包。适配器与插件包保留各自独立版本。

### SBOM 与发布清单

```powershell
corepack pnpm sbom:generate
corepack pnpm release:manifest
```

SBOM 是由 pnpm lockfile 生成的 CycloneDX。发布清单记录版本、commit、channel、文件大小和 SHA-256。

### 签名

CI 使用 `CSC_LINK` 和 `CSC_KEY_PASSWORD`。证书只解码到 runner 临时目录。本地签名优先使用 Windows 证书存储；PFX 文件放在仓库外。

```powershell
$env:HARNESSBRIDGE_REQUIRE_SIGNATURE = "1"
corepack pnpm package:smoke
```

## 9. 构建插件商店

商店注册表是 [plugins/registry.json](../plugins/registry.json)，每个条目指向 `plugins/` 下的一个目录。

```powershell
# 先构建全部商店插件
corepack pnpm -r --filter './plugins/*' build

# 刷新注册表并复制插件包
node scripts/build-plugin-store.mjs
```

输出位置：

- `apps/renderer/public/plugins/registry.json`
- `apps/desktop/dist/plugins/registry.json`
- `apps/desktop/dist/plugins/<plugin-directory>/`

桌面端构建会自动调用该脚本。修改注册表或替换插件包后，可手动执行一次。

## 10. 新增适配器

按分发方式选择接入路径。

### A. 第一方内置适配器

1. 创建 `packages/adapters/<adapter>/`，包含 `package.json`、`tsconfig.json`、`src/index.ts`、fixture 和测试。
2. 包名使用 `@harnessbridge/adapter-<adapter>`，依赖 `@harnessbridge/plugin-sdk` 与 `@harnessbridge/protocol`。
3. 使用 `defineAdapter` 导出适配器。实现 `detect`、`listSessions`、`readSession`、`planWrite`、`beginWrite`、`commitWrite`、`verifySession`、`resumePlan`；按能力补充回滚、取消、状态查询和资源释放。
4. 确保 `manifest.id`、能力、权限、限额、存储根和已测 Harness 版本真实准确。
5. 在 `apps/desktop/package.json` 与 `apps/cli/package.json` 中添加依赖。
6. 在 [CoreClient.ts](../apps/desktop/src/main/CoreClient.ts) 中导入，并向 `builtinBindings` 添加 harness ID、显示名、短名、颜色、图标、类型和适配器。
7. 在 [cli/core.ts](../apps/cli/src/core.ts) 的 `CORE_ADAPTER_PACKAGES` 中添加包名。
8. UI 需要图标时，放入 `apps/desktop/assets/tools/`。
9. 执行 `corepack pnpm install`，随后构建、测试和打包。

### B. 商店或第三方插件

1. 创建 `plugins/<plugin>/`，包含 `package.json`、`plugin.json`、`build.mjs`、`src/index.ts`、`scripts/verify.mjs`、fixture 和 `README.md`。
2. `plugin.json` 直接作为 HCP-1 Manifest。顶层 `entrypoint` 指向 `./dist/index.js`，或通过 `package.json.main` 指定入口。
3. 保持 `plugin.json` 与导出的 `adapter.manifest` 深度相等。
4. 打包为自包含 ESM `dist/index.js`。构建脚本遇到非 `node:` 导入时应失败。
5. 只声明实际使用的权限和文件系统根。
6. 在 [plugins/registry.json](../plugins/registry.json) 中添加商店条目。
7. 需要自定义 UI 身份时，在 [CoreClient.ts](../apps/desktop/src/main/CoreClient.ts) 的 `pluginToolIdentities` 中添加映射。
8. 构建并验证插件，然后刷新商店：

```powershell
corepack pnpm --filter @harnessbridge/plugin-<plugin> build
corepack pnpm --filter @harnessbridge/plugin-<plugin> typecheck
corepack pnpm --filter @harnessbridge/plugin-<plugin> verify
node scripts/build-plugin-store.mjs
```

完整插件契约见[第三方插件开发与安装](plugins/README.md)。

### 验收门槛

只有全部适用门槛通过，适配器才算就绪：

1. 源会话可发现、指纹稳定，并能识别源变化。
2. 规划阶段与执行阶段的计划解析一致。
3. 原子暂存、journal、备份和提交完整。
4. 解析器可回读，内容和数量验证通过。
5. 目标应用原生界面列出新会话。
6. 目标应用原生界面打开会话，标题和角色正确。
7. 续聊可用，或结果明确标记为 handoff-only。
8. 重启目标应用后会话仍可见。
9. 回滚精确恢复写入前状态。
10. 打包后的插件 worker 在声明的运行时根下正常工作。

降级能力要如实记录。仅存在文件或数据库记录，不足以证明原生界面可见。

## 11. 调试 Electron

### DevTools 与进程检查

未打包构建默认开启 DevTools，可在渲染层按 `Ctrl+Shift+I`。主进程调试：

```powershell
corepack pnpm --filter @harnessbridge/desktop exec electron --inspect=9229 dist-electron/main/main.js
```

在 Chromium 打开 `chrome://inspect`，附加到 Electron 主进程。

### 日志位置

Windows 默认日志目录：

```text
%APPDATA%\@harnessbridge\desktop\harnessbridge\logs\
```

关键文件：

| 文件 | 内容 |
|---|---|
| `debug.log` | 渲染层、迁移、插件、更新器和进程事件的结构化 JSONL |
| `electron-debug.log` | Chromium/Electron 原生日志 |
| `crash.log` | 启动、渲染/子进程退出、未捕获异常、退出与恢复 |
| `launcher.log` | launcher 退出码、运行时长、重启次数 |
| `startup-error.log` | 启动异常详情 |
| `startup-trace.log` | 渲染层候选路径与启动时间线 |

需要隔离诊断数据时，覆盖数据根：

```powershell
$env:HARNESSBRIDGE_DATA_DIR = "<DIAGNOSTIC_DATA_DIR>"
corepack pnpm dev
```

常用环境变量：

| 变量 | 作用 |
|---|---|
| `HARNESSBRIDGE_DATA_DIR` | 移动应用数据和日志 |
| `HARNESSBRIDGE_RENDERER_URL` | 加载指定渲染层 URL |
| `HARNESSBRIDGE_RENDERER_MODE=file` | 强制 file 模式加载渲染层 |
| `HARNESSBRIDGE_DEBUG_LOG` | 覆盖结构化 debug 日志路径 |
| `HARNESSBRIDGE_ELECTRON_LOG` | 覆盖 Electron 原生日志路径 |

### 崩溃排查

1. 使用全新诊断数据目录复现一次。
2. 收集四份主日志：`debug.log`、`electron-debug.log`、`crash.log`、`launcher.log`。
3. 记录退出前最后的迁移、插件或渲染层事件。
4. 原生崩溃时，收集 `%LOCALAPPDATA%\CrashDumps` 中的 Windows Crash Dumps 或 WER 数据。
5. 分享前脱敏会话内容、token、用户绝对路径和账号标识。

应用已禁用硬件加速；渲染层崩溃后最多自动重载两次，持续失败时显示恢复页。

## 12. 发布检查清单

1. 使用 `version:set` 更新根版本。
2. 更新 [CHANGELOG.md](../CHANGELOG.md) 和相关兼容性说明。
3. 执行干净的 frozen install。
4. 执行 `typecheck`、`test`、`lint`、`build`。
5. 构建并验证所有变更插件，刷新插件商店。
6. 执行 `version:check`。
7. 发布管线开启签名，执行 `package:smoke`。
8. 检查安装器、便携版、Safe ZIP、更新元数据、SBOM、checksum 和 manifest。
9. 完成下一节隐私与 secret 扫描。
10. 提交发布变更，创建与 `v<version>` 一致的标签。
11. 将分支和标签推送到 GitHub 与 GitCode。
12. 核验 GitHub Actions 与 GitCode 镜像。
13. 在干净 Windows 配置中安装签名包，并执行便携版冒烟测试。
14. 将同一批验真产物和发布说明发布到两个 Release 页面。

## 13. GitHub + GitCode 双发布

当前 GitHub Actions 工作流负责构建、验真并创建 GitHub Release。GitCode 源码镜像与 GitCode Release 资产需要仓库配置或手动镜像步骤。

### 配置远端

```powershell
git remote add github <GITHUB_REPOSITORY_URL>
git remote add gitcode <GITCODE_REPOSITORY_URL>

# 远端已存在时
git remote set-url github <GITHUB_REPOSITORY_URL>
git remote set-url gitcode <GITCODE_REPOSITORY_URL>
```

### 推送同一 commit 和标签

```powershell
git push github HEAD:main
git push gitcode HEAD:main

git tag -a v<VERSION> -m "Release v<VERSION>"
git push github v<VERSION>
git push gitcode v<VERSION>
```

打标签前确保两个远端指向同一 commit。镜像 commit 不一致会让 checksum 和来源核验产生歧义。

### 发布资产

将同一批验真文件上传到两个 Release 页面：

```text
HPort-Setup-<version>-x64.exe
HPort-Portable-<version>-x64.exe
HPort-App-Safe-<version>-x64.zip
HPort-Portable-Safe-<version>-x64.zip
latest.yml
*.blockmap
sbom.cdx.json
release-manifest.json
SHA256SUMS.txt
```

GitHub 由 tag 工作流自动创建 Release。GitCode 创建名为 `v<version>` 的 Release，上传相同产物；也可以在 GitCode 管线中自动化等价步骤。

### 更新源

默认构建嵌入 GitHub latest-release URL。GitCode 可以镜像同一批文件供下载，但包内 updater 仍指向 GitHub。若需要 GitCode 原生自动更新，单独构建一份：

```powershell
$env:HARNESSBRIDGE_UPDATE_URL = "<GITCODE_RELEASE_DOWNLOAD_URL>"
$env:HARNESSBRIDGE_UPDATE_CHANNEL = "latest"
corepack pnpm package:smoke
```

该分发物要与 GitHub feed 构建清晰区分，并在打包后检查 `win-unpacked/resources/app-update.yml`。

## 14. 推送前隐私与 secret 扫描

每次推送前，在暂存变更后执行以下检查。

### 暂存区卫生

```powershell
git status --short
git diff --check
git diff --cached --check
git diff --cached --stat
git diff --cached --name-only
```

确认 `.env`、证书、私钥、PFX/P12、日志、数据库、会话导出、dump、构建产物和本地诊断目录保持未跟踪。基础排除规则见 [.gitignore](../.gitignore)。

### Secret 特征

```powershell
git grep --cached -n -I -E "(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----|CSC_KEY_PASSWORD[[:space:]]*=[[:space:]]*[^$<])" -- . ":(exclude)pnpm-lock.yaml"
```

重点人工复核 JSON、YAML、PowerShell、TypeScript、测试 fixture、截图和发布说明中的新增凭据。

### 隐私特征

```powershell
git grep --cached -n -I -E "([A-Za-z]:\\Users\\[^\\]+|/Users/[^/]+|/home/[^/]+|session-[0-9a-f-]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})" -- .
```

将真实值替换为 `<USER>`、`<HOME>`、`<SESSION_ID>`、`<ABSOLUTE_PATH>` 或明确占位符。图片和日志需要人工检查，文本扫描器会漏掉像素和二进制内容。

### 全历史扫描

安装 Gitleaks 后：

```powershell
gitleaks git --redact --log-opts="--all"
gitleaks detect --source . --redact --no-banner
```

安装 TruffleHog 后：

```powershell
trufflehog git file://<REPOSITORY_ROOT> --only-verified
```

工作区扫描干净并不代表历史干净。如果真实凭据进入历史，先轮换凭据，再按仓库维护规范重写历史。

### 最终推送门禁

```powershell
corepack pnpm version:check
git diff --cached --check
git status --short
```

确认暂存文件列表只包含预期源码、测试和文档，并且所有隐私问题已处理，再执行推送。
