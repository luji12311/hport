# DSH → Antigravity 迁移验收标准

## 预检

- 已安装：能找到 Antigravity.exe 或 language_server.exe。
- 运行中：存在有效 hub，PID 存活，端口可访问。
- 未运行：`canStart=false`，提示“打开 Antigravity 后继续”。
- 不健康：hub 过期、PID 不存在、端口不可达时明确失败。

## 写入

- `planWrite` 在 LS 不可用时直接报 `ANTIGRAVITY_NOT_RUNNING`。
- `beginWrite` 不得在 commit 前返回成功 target。
- `commitWrite` 成功后再标记 WRITTEN。
- agentapi 超时、取消、非零退出统一领域错误。
- 长内容分块发送，块大小不超过 12K。

## 验证

- `listSessions` 能找到新 conversationId。
- `readSession` 能读回标题与消息。
- 验证记录包含 `native-container`、`markdown`、`semantic-degradation`。
- 最高等级 L3，不宣称无损。

## 回滚

- 备份失败时停止删除。
- 删除本次 conversation、brain、annotation、summary row。
- 复用项目/工作区不删除。
- 回滚结果可读回。

## COMMIT_UNKNOWN

- commit 响应丢失时进入 `COMMIT_UNKNOWN`。
- `operationStatus` 能查询 agentapi/summary DB。
- 已提交则恢复 COMPLETED/VERIFYING。
- 未提交则允许安全回滚。

## 真实测试

1. 启动 Antigravity。
2. 等待新 hub 文件生成。
3. DSH → Antigravity 迁移 1 个普通会话。
4. 验证 Antigravity 列表与读回。
5. 二次确认回滚。
6. 验证 Antigravity 无残留，DSH 源文件哈希不变。
