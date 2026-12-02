# Contributing to HarnessBridge

感谢参与 HarnessBridge。提交变更前请先阅读本文件和[发布与升级规范](<docs/engineering/release.md>)。

## 开发环境

- Windows 10/11 x64。
- Node.js 24。
- Corepack。
- .NET 8 SDK（编译 Windows launcher 时需要）。

```powershell
corepack enable
corepack prepare pnpm@11.15.1 --activate
corepack pnpm install --frozen-lockfile
```

## 常用命令

```powershell
corepack pnpm dev
corepack pnpm typecheck
corepack pnpm test
corepack pnpm lint
corepack pnpm build
corepack pnpm package:smoke
```

`lint` 当前覆盖 `scripts`、桌面 launcher 脚本和 Vite/ESLint 配置；TypeScript 源码由 `typecheck`、`test`、`build` 共同把关。

## 变更约定

- 业务代码与工程脚本分开提交。
- 新增测试优先覆盖 Core、Adapter、CLI/MCP、Renderer 和 Desktop 公共逻辑。
- 修改发布链路时同步更新 `docs/engineering/release.md`。
- 产品版本只修改根 `package.json`，再运行：

```powershell
corepack pnpm version:set 0.2.0
corepack pnpm version:check
```

- 不要提交证书、私钥、`.pfx`、`.p12`、签名密码或真实用户数据。

## 提交信息

建议使用 Conventional Commits：

```text
feat: add updater channel support
fix: align desktop test gate
docs: update release runbook
chore: refresh lockfile
```

## Pull Request 检查

- `corepack pnpm typecheck` 通过。
- `corepack pnpm test` 通过。
- `corepack pnpm lint` 通过。
- `corepack pnpm build` 通过。
- 涉及发布链路时，`corepack pnpm package:smoke` 通过。
