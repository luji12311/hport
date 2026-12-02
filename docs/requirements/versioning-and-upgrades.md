# 版本兼容与升级策略

## 版本层级

- `protocol.apiVersion`：HCP-1 协议主版本。
- `adapter.version`：适配器自身版本。
- `harness.testedVersions`：已验证的 Harness 版本。
- `core.version`：迁移引擎版本。
- `desktop.version`：桌面应用版本。

## 产品版本与发布标签

- 产品版本遵循 SemVer：`MAJOR.MINOR.PATCH`。
- 根 `package.json` 是产品版本唯一来源。
- `apps/desktop`、`apps/renderer`、`apps/cli` 必须与根版本一致。
- Adapter 包保留独立版本，不随桌面产品版本强制同步。
- 发布标签使用 `v<MAJOR.MINOR.PATCH>`，必须与根版本一致。

```powershell
corepack pnpm version:set 0.2.0
corepack pnpm version:check
```

完整构建、签名、SBOM、Safe ZIP 与自动更新流程见[发布与升级规范](<../engineering/release.md>)。

## 兼容规则

- 主版本不同：拒绝加载。
- 次版本不同：能力协商，缺失能力降级。
- 修订版本不同：允许加载，记录警告。
- 私有 schema 变化：必须检测关键表和字段，缺失时进入只读或 handoff 模式。

## Adapter 检测

每个适配器必须检测：

- Harness 可执行文件或数据根。
- 关键数据库/文件格式版本。
- 必需表和字段。
- 写入 API 是否可用。
- 回滚 API 是否可用。

## 迁移记录

- 记录源/目标 adapter 版本。
- 记录协议版本。
- 记录计划哈希和源指纹策略。
- 跨版本保留可读性。
- 无法读取旧记录时显示明确升级提示。

## 自动更新

- 使用 `electron-updater` 6.8.x。
- 发布配置使用 generic provider，feed 地址由 `HARNESSBRIDGE_UPDATE_URL` 配置。
- 发布 `latest.yml`、blockmap、`SHA256SUMS.txt`、`release-manifest.json` 和 CycloneDX SBOM。
- `package:smoke` 验证更新元数据、checksum、SBOM、Safe ZIP 结构和可选 Authenticode 签名。
- 后台下载，延迟安装。
- 安装失败回滚到旧版本。
- 更新前自动备份应用数据。

## 回滚

- 应用更新可回滚。
- 数据库 schema 迁移必须可逆或具备升级前备份。
- Adapter 升级不得删除源数据。
- 迁移记录和 journal 必须保留。

## 验收

- 干净安装可启动。
- 旧版本数据可读取。
- 更新失败可恢复。
- 所有发布产物可验证签名和 checksum。
