# Security Policy

## Supported Versions

当前仅对最新修订版本提供安全修复。

| Version | Supported |
|---|---|
| 0.1.x | Yes |
| < 0.1 | No |

## Reporting a Vulnerability

请通过 GitHub Security Advisory 私下报告安全问题，避免在公开 Issue 中披露可利用细节。

报告请包含：

- 受影响版本与操作系统。
- 复现步骤或最小 PoC。
- 预期行为与实际行为。
- 相关日志位置与去敏后的日志片段。
- 是否涉及会话内容、路径、凭证或签名材料。

维护者会在确认问题后给出修复版本和升级建议。

## Secrets and Signing

- 仓库中禁止提交代码签名证书、私钥、`.pfx`、`.p12` 或密码。
- CI 使用 `CSC_LINK` 与 `CSC_KEY_PASSWORD` Secret。
- `CSC_LINK` 为 PFX 文件的 Base64 字符串，工作流仅解码到 `$RUNNER_TEMP`。
- 本地签名优先使用 Windows 证书存储；确需文件时放在仓库外。
- 发布前运行 `corepack pnpm package:smoke` 验证 checksum、SBOM、Safe ZIP 结构和签名。

## Verify a Release

```powershell
Get-AuthenticodeSignature .\HarnessBridge-Setup-<version>-x64.exe
Get-FileHash .\HarnessBridge-Setup-<version>-x64.exe -Algorithm SHA256
```

校验值应与发布页 `SHA256SUMS.txt` 一致。
