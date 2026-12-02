# P0 完善验收矩阵

## 1. Core target 与资产

| 用例 | 预期 |
|---|---|
| DSH → Claude 文件型迁移 | target 包含真实 path/nativeId/metadata.root |
| planner 与 executor 两次 planWrite | 第二次真实 target 不被覆盖 |
| 图片/附件迁移 | 资产字节、SHA-256、大小一致 |
| planWrite 上传资产 | beginWrite/commitWrite 可继续访问 |
| Alma → DSH | 不误报 SOURCE_CHANGED |
| 源文件变化 | 正确检测并阻止写入 |
| 损坏源 | 不生成空会话 |

## 2. 状态机与回滚

| 用例 | 预期 |
|---|---|
| commit 响应丢失 | 进入 COMMIT_UNKNOWN，先 verify |
| 重复 rollback | 幂等，不重复删除 |
| 已完成状态 cancel | 拒绝或保持已完成 |
| 文件型覆盖写失败 | 旧目标备份保留 |
| 验证成功后 | 才清理旧备份 |
| 部分失败 | UI 显示真实成功/失败数量 |
| 失败子集重试 | 只重试失败条目 |

## 3. Desktop 与 UI

| 用例 | 预期 |
|---|---|
| Core 初始化失败 | 明确显示预览/Mock 模式 |
| partial 迁移 | 不使用成功 toast/样式 |
| failed 迁移 | 显示失败原因和重试入口 |
| sensitiveInfo=stop | 命中敏感内容时停止 |
| failurePolicy=pause | 失败后停止后续 |
| failurePolicy=continue | 失败后继续并汇总 |
| 设置保存失败 | 显示 error，不显示已保存 |
| toolStyles | 主进程校验和持久化保留 |
| 历史重试 | 使用正确 pluginId:nativeId |

## 4. Adapter

| 用例 | 预期 |
|---|---|
| DSH 损坏/超限源 | 返回 error degradation 并阻止迁移 |
| Codex 写回 | 不硬编码 approval_policy never |
| Antigravity 写回 | 标明 Markdown 语义降级 |
| Antigravity rollback 备份失败 | 中止删除 |
| 自定义 targetPath | 工作区/项目绑定正确 |
| 取消信号 | 长操作可中断 |
| 私有 schema 变化 | 明确降级或拒绝 |

## 5. 插件隔离

| 用例 | 预期 |
|---|---|
| 外部插件崩溃 | 主应用继续运行 |
| 插件卡死 | 超时终止 |
| 越权文件访问 | 拒绝 |
| 越权网络访问 | 拒绝 |
| 越权进程执行 | 拒绝 |
| 禁用插件 | 不再接收调用 |
| 审计 | 记录方法、权限、结果 |

## 6. 工程与发布

| 用例 | 预期 |
|---|---|
| 干净检出 | install/typecheck/test/build 成功 |
| CI | 自动执行质量门禁 |
| 发布输出 | 使用相对或可配置目录 |
| 安装包 | 签名、checksum、SBOM、latest.yml |
| 自动更新 | 下载、安装、失败回滚 |
| launcher | 版本号注入，无硬编码 |
| 文档 | 版本、测试口径、链接一致 |
