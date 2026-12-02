# 迁移成功等级与验收规范

## 1. 成功等级

| 等级 | 名称 | 判定条件 | UI 文案 |
|---|---|---|---|
| L1 | `WRITTEN` | 目标文件或数据库事务已提交 | 已写入 |
| L2 | `LISTED` | 目标客户端/Harness 能列出新会话 | 已写入，目标可列出 |
| L3 | `OPENABLE` | 目标会话可读取、可打开、结构完整 | 已迁移，目标可打开 |
| L4 | `RESUMABLE` | 目标会话可追加一轮并保持上下文 | 已迁移，可继续对话 |

## 2. 默认成功判定

- 普通迁移至少达到 L2。
- 原生适配器应达到 L3。
- 完成 native oracle 后才能标记 L4。
- Antigravity 当前通过官方 API 创建原生会话，但历史为 Markdown 用户消息，最高标记 L3，并显示“语义降级”。
- handoff 模式最高标记 L2，并显示“已生成交接文件”。

## 3. 结果状态

- `success`：所有选中会话达到宣称等级。
- `partial`：部分会话成功，部分失败。
- `failed`：没有会话成功。
- `rolled_back`：本次写入已撤销。
- `commit_unknown`：提交结果不确定，必须先验证再决定后续动作。

## 4. 单项结果

每条会话必须记录：

- `conversationId`
- `sourceNativeId`
- `targetNativeId`
- `state`
- `successLevel`
- `verificationChecks`
- `degradations`
- `error`
- `operationId`
- `rollbackState`

## 5. UI 规则

- 不得把 `partial/failed` 显示为成功。
- 成功 toast 必须包含实际等级。
- 结果页必须显示成功/失败数量。
- “重试”只重试失败子集。
- “回滚”只影响本次操作 ID。
- L4 未验证时不得显示“可继续对话”。

## 6. 回滚范围

| 类型 | 回滚行为 |
|---|---|
| 新会话 | 删除本次创建的会话/文件 |
| 覆盖写 | 从备份恢复旧目标 |
| 工作区/项目 | 仅删除本次创建且无其他会话的工作区 |
| 附件 | 删除本次复制的附件 |
| 外部 API | 优先验证是否已提交；无法补偿时标记 `ROLLBACK_NOT_SAFE` |

## 7. 验收命令

每个适配器至少执行：

```text
detect → listSessions → readSession → planWrite → beginWrite → commitWrite → verifySession → rollbackWrite
```

真实 native oracle 增加：

```text
目标客户端列出 → 打开会话 → 追加一轮 → 读回上下文
```
