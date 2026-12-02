# @harnessbridge/cli

HarnessBridge HCP-1 CLI 与 MCP stdio 操作面。

## 构建

```bash
corepack pnpm --filter @harnessbridge/cli build
node apps/cli/dist/index.js --help
```

默认使用内置 `mock` adapter；mock 状态存放在 `$HCP_STATE_DIR`，未设置时位于系统临时目录。设置 `HCP_ADAPTER=core` 后，CLI 会加载 `@harnessbridge/core` 与 Claude Code、Codex、DSH 三个真实 adapter，Core operation 和 adapter WritePlan sidecar 均存放在 `$HCP_STATE_DIR`。

## 命令示例

```bash
# 插件与发现
hcp plugins list --json
hcp discover --plugin mock --json
hcp discover --plugin mock --ndjson

# 读取 IR
hcp read --plugin mock --session mock-session-1 --out session.ir.json --json

# 从文件或 stdin 生成计划
hcp plan --source mock --target mock.target --input session.ir.json --dry-run --json > plan.json
cat session.ir.json | hcp plan --source mock --target mock.target --input - --json > plan.json

# 执行、查询与验证
hcp apply --plan plan.json --yes --non-interactive --json
hcp status <operationId> --watch --ndjson
hcp verify <operationId> --json

# 恢复、回滚与取消
hcp resume <operationId> --mode native --dry-run --json
hcp resume <operationId> --mode handoff --dry-run --json
hcp rollback <operationId> --yes --json
hcp cancel <operationId> --json

# MCP 与补全
hcp mcp --stdio
hcp completion powershell
hcp __complete discover --
```

`--input -` 和 `--plan -` 从 stdin 读取 JSON；`--out -` 与 `--output -` 写 stdout。`--json` 输出单个 JSON 对象，`--ndjson` 每行一个事件。`--dry-run` 不执行原生写入；`--non-interactive` 缺少确认时退出码为 2。

## 真实 Core 模式

```powershell
$env:HCP_ADAPTER = "core"
$env:HCP_STATE_DIR = "$env:TEMP\harnessbridge-core"

hcp plugins list --json
hcp discover --plugin com.harnessbridge.adapter.claude-code --json
hcp discover --plugin com.harnessbridge.adapter.codex --json
hcp discover --plugin com.harnessbridge.adapter.dsh --json

hcp read --plugin com.harnessbridge.adapter.dsh --session <native-id> --out session.ir.json --json
hcp plan --source com.harnessbridge.adapter.dsh --target com.harnessbridge.adapter.codex --input session.ir.json --dry-run --json > plan.json
hcp apply --plan plan.json --yes --non-interactive --json
hcp status <operationId> --json
hcp verify <operationId> --json
hcp resume <operationId> --mode native --dry-run --json
hcp cancel <operationId> --json
```

限制：

- Core SQLite 依赖当前 Node 运行时提供 `node:sqlite`；operation 跨命令保存在 `$HCP_STATE_DIR/core.sqlite`。
- `plan` 生成的完整 adapter WritePlan 保存在 `$HCP_STATE_DIR/core-write-plans`；从 plan 到 apply 需保留同一状态目录。
- Claude Code、Codex、DSH adapter 当前未实现 `rollbackWrite`，`rollback` 会如实返回 Core 的 `ROLLBACK_NOT_SAFE` 或 `CAPABILITY_UNAVAILABLE`。
- `resume` 只生成真实 adapter 的恢复计划，CLI 本身不启动进程。
- adapter 的 `--cwd` 目前作为查询元数据传递，是否按项目目录过滤取决于对应 adapter。

## MCP 配置示例

```json
{
  "mcpServers": {
    "harnessbridge": {
      "command": "node",
      "args": ["/absolute/path/to/harness_bridge/apps/cli/dist/index.js", "mcp", "--stdio"]
    }
  }
}
```

暴露工具：

- `hcp_discover`
- `hcp_read`
- `hcp_plan`
- `hcp_apply`
- `hcp_status`
- `hcp_verify`
- `hcp_rollback`
- `hcp_resume`
- `hcp_cancel`

`hcp_apply` 与 `hcp_rollback` 需要显式传入 `yes: true`；MCP 执行错误通过工具结果的 `isError: true` 与 `structuredContent.exitCode` 返回。

## 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 2 | 参数错误或确认缺失 |
| 3 | 权限不足 |
| 4 | 版本不兼容 |
| 5 | 源已变化 |
| 6 | 校验失败 |
| 7 | 目标冲突 |
| 8 | 已取消 |
| 10 | 内部错误 |
