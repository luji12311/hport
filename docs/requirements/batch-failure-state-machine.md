# 批量迁移失败状态机

## 状态

```text
QUEUED
  → RUNNING
      → SUCCEEDED
      → FAILED
      → CANCELLED
      → COMMIT_UNKNOWN
```

批次状态：

- `running`
- `success`
- `partial`
- `failed`
- `cancelled`
- `rolled_back`

## 单条迁移

每条会话独立记录：

- `operationId`
- `state`
- `successLevel`
- `targetNativeId`
- `error`
- `rollbackState`

## 失败策略

### pause

- 当前条失败后停止后续条目。
- 已完成条目保留。
- 批次标记为 `partial` 或 `failed`。
- 用户可重试失败子集。

### continue

- 当前条失败后继续后续条目。
- 批次汇总成功/失败数量。
- 失败子集可单独重试。

## 重试

- 只重试失败或未执行条目。
- 不重试已成功条目。
- 重试生成新的 attempt，但保留批次血缘。
- 幂等键必须区分 attempt。

## 回滚

- 只回滚本次批次成功条目。
- 每条独立回滚，汇总成功/失败。
- `COMMIT_UNKNOWN` 先验证再决定。
- 不支持回滚的适配器返回 `ROLLBACK_NOT_SAFE`。

## UI

- 显示成功、失败、未执行数量。
- partial/failed 不使用成功样式。
- “重试失败部分”只传失败子集。
- “回滚本次迁移”需二次确认。
