# 发布与升级规范

本文定义 HarnessBridge 的 Windows 构建、签名、更新元数据、Safe ZIP、SBOM、checksum 和版本升级流程。

## 1. 工具链

| 工具 | 版本 | 用途 |
|---|---|---|
| Windows | windows-latest / Windows 10+ x64 | Electron 与 Authenticode |
| Node.js | 24 | 构建与脚本运行时 |
| pnpm | 11.15.1 | workspace 与 frozen lockfile |
| .NET SDK | 8.0 | 编译单文件 launcher |
| Electron | 37.10.3 | 桌面运行时 |
| electron-builder | 26.x | NSIS、Portable、更新元数据 |
| electron-updater | 6.8.x | 客户端自动更新运行时依赖 |

## 2. 质量门禁

CI 与本机使用同一组命令：

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
corepack pnpm package:smoke
corepack pnpm lint
corepack pnpm version:check
```

`package:smoke` 会验证：

- NSIS 安装器与 Portable 可执行文件存在且非空。
- `win-unpacked` 包含主程序、launcher、`app.asar` 和 `app-update.yml`。
- `latest.yml` 指向当前版本安装器。
- `SHA256SUMS.txt` 中每个校验值可复算。
- `sbom.cdx.json` 是有效 CycloneDX JSON 且包含组件。
- App Safe ZIP 与 Portable Safe ZIP 目录结构正确。
- 配置签名 Secret 时，安装器、Portable 和 launcher 的 Authenticode 状态为 `Valid`。

## 3. 版本管理

产品版本以根 `package.json` 为唯一来源，同步到：

- `apps/desktop/package.json`
- `apps/renderer/package.json`
- `apps/cli/package.json`

Adapter 包保留各自独立版本。

升级版本：

```powershell
corepack pnpm version:set 0.2.0
corepack pnpm version:check
```

发布标签必须与产品版本一致：

```text
package.json version = 0.2.0
Git tag               = v0.2.0
```

CI 在 tag 构建时自动执行 `scripts/verify-release-tag.mjs`。

## 4. 构建与输出目录

默认输出到仓库根目录：

```text
release/
```

可通过环境变量覆盖：

```powershell
$env:HARNESSBRIDGE_RELEASE_DIR = "D:\build\HarnessBridge\release"
corepack pnpm package:smoke
```

`electron-builder.yml` 本身使用相对路径 `../../release`，保证直接查看配置时不会依赖某台开发机。

## 5. 自动更新

发布配置使用 generic provider：

```yaml
publish:
  - provider: generic
    url: ${env.HARNESSBRIDGE_UPDATE_URL}
    channel: ${env.HARNESSBRIDGE_UPDATE_CHANNEL}
```

默认值：

```text
HARNESSBRIDGE_UPDATE_URL     = https://github.com/harnessbridge/harnessbridge/releases/latest/download
HARNESSBRIDGE_UPDATE_CHANNEL = latest
```

`electron-builder --publish never` 仍会生成：

- `latest.yml`
- 安装器 blockmap
- 安装包内 `resources/app-update.yml`

`electron-updater` 已作为 desktop 运行时依赖加入。主进程运行时调用 `autoUpdater` 的位置属于业务代码边界；本工程层负责依赖、feed 配置、更新元数据和发布产物验真。

## 6. Authenticode 签名

CI Secret：

| Secret | 内容 |
|---|---|
| `CSC_LINK` | PFX 证书文件的 Base64 |
| `CSC_KEY_PASSWORD` | PFX 密码 |

工作流将证书解码到 `$RUNNER_TEMP/harnessbridge-signing.pfx`，再通过 electron-builder 官方环境变量 `CSC_LINK` 与 `CSC_KEY_PASSWORD` 签名。

可配置时间戳服务器：

```powershell
$env:HARNESSBRIDGE_TIMESTAMP_SERVER = "http://timestamp.digicert.com"
```

本地未配置证书时构建仍可进行，但不会产生有效签名。tag 发布建议在 CI 配置签名 Secret，并可设置：

```powershell
$env:HARNESSBRIDGE_REQUIRE_SIGNATURE = "1"
```

## 7. 发布产物

| 产物 | 用途 |
|---|---|
| `HarnessBridge-Setup-<version>-x64.exe` | NSIS 安装版 |
| `HarnessBridge-Portable-<version>-x64.exe` | 单文件便携版 |
| `HarnessBridge-App-Safe-<version>-x64.zip` | launcher + `App/` 常驻安全包 |
| `HarnessBridge-Portable-Safe-<version>-x64.zip` | launcher + Portable 安全包 |
| `latest.yml` | electron-updater 更新清单 |
| `*.blockmap` | 差分更新数据 |
| `sbom.cdx.json` | pnpm lockfile 生成的 CycloneDX SBOM |
| `SHA256SUMS.txt` | 所有发布文件 SHA-256 |
| `release-manifest.json` | 版本、commit、文件大小与哈希清单 |

## 8. Launcher 与 Safe ZIP

launcher 构建流程：

1. `scripts/inject-version.mjs` 写入版本、commit、channel。
2. `dotnet publish` 生成 win-x64 自包含单文件 exe。
3. 配置签名 Secret 时执行 Authenticode 签名。
4. electron-builder 将 launcher 作为 `extraResources` 打包。
5. `scripts/package-safe-zips.ps1` 生成两种 Safe ZIP 并验证必需条目。

launcher 会清除 `ELECTRON_RUN_AS_NODE`，按版本注入结果定位 Portable 或 `App/HarnessBridge.exe`，并保留崩溃重启与日志能力。

## 9. SBOM 与 Checksum

SBOM 直接由 pnpm 11 从锁文件生成，与 frozen install 使用同一份依赖解析结果：

```powershell
corepack pnpm sbom:generate
```

发布收尾会自动执行：

```text
generate-sbom.mjs
package-safe-zips.ps1
generate-release-manifest.mjs
```

## 10. 回滚与升级

- 应用更新失败时保留旧安装目录与旧版本安装包。
- 数据库 schema 变更必须可逆，或在升级前备份。
- Adapter 升级只扩展能力，不删除源会话。
- 迁移记录、journal、审计与备份跨版本保留。
- 无法读取旧记录时显示明确升级提示，进入只读或 handoff 模式。
