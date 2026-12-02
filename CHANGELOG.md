# Changelog

本项目所有重要变更都会记录在此文件。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.1.0] - 2026-11-30

### Added

- 新增 Windows `windows-latest` GitHub Actions：frozen install、typecheck、test、build、package smoke、工程 lint 与版本校验。
- 新增 `electron-updater` 运行时依赖、generic publish provider、`latest.yml` 与 `app-update.yml` 生成链路。
- 新增 Authenticode CI Secret 支持，证书仅写入 Runner 临时目录。
- 新增 launcher 版本注入、.NET 8 单文件编译、App Safe ZIP 与 Portable Safe ZIP 脚本。
- 新增 pnpm 原生 CycloneDX SBOM、SHA-256 checksum 和 release manifest。
- 新增 `docs/engineering/release.md` 发布与升级规范。
- 新增 `CONTRIBUTING.md`、`SECURITY.md` 与文档索引。

### Changed

- 根 `test` 脚本接入 renderer 与 desktop 测试，并统一 Vitest 20 秒超时。
- 根 `lint` 脚本改为工程脚本与构建配置门禁。
- desktop 包增加 `packageManager` 标记，electron-builder 正确识别 pnpm 并剔除 vitest/eslint/typescript 等开发依赖。
- Electron 发布输出从本机绝对路径改为相对 `release/`，支持 `HARNESSBRIDGE_RELEASE_DIR` 覆盖。
- launcher 便携版候选路径移除 `0.1.0` 硬编码，改为构建期版本注入。

### Fixed

- 修复干净环境未启用全局 `pnpm` shim 时根脚本无法执行的问题。
- 修复发布路径不可跨机器复现的问题。
- 修复 renderer/desktop 测试未进入根测试门禁的问题。
