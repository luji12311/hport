# HCP-1：Harness Compatibility Protocol v1

- 版本：1.0
- 日期：2026-11-29
- 目标：为任意 AI Harness 提供语言无关的会话发现、读取、转换、写入、验证和恢复协议。

---

## 1. 范围

HCP-1 定义：

- 插件 Manifest
- 统一 IR
- stdio NDJSON JSON-RPC
- 能力与权限协商
- 迁移生命周期
- AssetGateway
- CLI / MCP 操作面
- 版本、安全、升级和测试契约

HCP-1 不定义 GUI、模型路由、供应商认证或云同步实现。

---

## 2. 总体架构

```text
GUI / CLI / MCP
      │ Core Service
      ▼
Plugin Supervisor ── stdio NDJSON JSON-RPC ── Source / Target Plugin
      │
      ├── Operation Journal
      ├── Asset Gateway
      └── Harness Launcher
```

边界：

- GUI、CLI、MCP 与插件进程零直接通信。
- Core 持有唯一编排状态机。
- Plugin 只实现 Harness 私有格式。
- Asset Gateway 是唯一大字节通道。
- Harness Launcher 统一执行 resume，插件只返回 ResumePlan。

---

## 3. CLI 与 AI Agent 操作面

```text
hcp plugins list [--json]
hcp discover --plugin <id> [--cwd <path>] [--json|--ndjson]
hcp read --plugin <id> --session <native-id> [--out <ir.json>] [--json]
hcp plan --source <plugin-id> --target <plugin-id> --input <ir.json> [--dry-run] [--json]
hcp apply --plan <plan.json> [--yes] [--non-interactive] [--json]
hcp status <operationId> [--watch] [--json|--ndjson]
hcp verify <operationId> [--json]
hcp rollback <operationId> [--yes] [--json]
hcp resume <operationId> [--mode native|handoff] [--dry-run] [--json]
hcp cancel <operationId> [--json]
hcp mcp --stdio
hcp completion <bash|zsh|fish|powershell>
hcp __complete <tokens...>
```

输出：

- `--json`：单个 JSON 对象。
- `--ndjson`：每行一个事件。
- `--input -` / `--output -`：stdin/stdout。
- `--dry-run`：零原生写入。
- `--non-interactive`：缺少确认时退出码 2。

退出码：

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 2 | 参数或确认缺失 |
| 3 | 权限不足 |
| 4 | 版本不兼容 |
| 5 | 源已变化 |
| 6 | 校验失败 |
| 7 | 目标冲突 |
| 8 | 已取消 |
| 10 | 内部错误 |

MCP 工具：

- `hcp_discover`
- `hcp_read`
- `hcp_plan`
- `hcp_apply`
- `hcp_status`
- `hcp_verify`
- `hcp_rollback`
- `hcp_resume`
- `hcp_cancel`

---

## 4. Manifest

```json
{
  "schemaVersion": 1,
  "id": "example.harness",
  "version": "1.0.0",
  "apiVersion": "1.0",
  "irVersions": ["1.0", "1.1"],
  "name": { "zh-CN": "示例 Harness", "en": "Example Harness" },
  "description": { "zh-CN": "适配器骨架", "en": "Adapter skeleton" },
  "publisher": { "id": "example", "name": "Example" },
  "entrypoints": {
    "windows": ["node", "dist/index.js"],
    "linux": ["node", "dist/index.js"],
    "macos": ["node", "dist/index.js"]
  },
  "transport": "stdio-jsonrpc",
  "capabilities": [
    "discover", "read", "write", "verify", "resume.native",
    "tool.calls", "tool.results", "images.reference", "artifacts",
    "atomic_write", "source_fingerprint"
  ],
  "permissions": [
    "session.discover", "session.read", "session.write",
    "asset.read", "asset.write", "fs.read", "fs.write"
  ],
  "limits": {
    "maxRpcFrameBytes": 8388608,
    "maxSessionBytes": 1073741824,
    "maxAssetBytes": 536870912,
    "maxAssetsPerSession": 500,
    "maxEntriesPerRead": 100000,
    "operationTimeoutMs": 300000,
    "maxConcurrentOperations": 4
  },
  "compatibility": {
    "core": ">=1.0.0 <2.0.0",
    "harnessVersions": [">=1.0.0 <2.0.0"],
    "testedHarnessVersions": ["1.4.0"]
  },
  "handoff": {
    "markdown": true,
    "prompt": true,
    "referenceFile": true,
    "maxInlineBytes": 32768
  },
  "integrity": {
    "algorithm": "sha256",
    "files": {
      "dist/index.js": "0000000000000000000000000000000000000000000000000000000000000000"
    }
  },
  "extensions": {}
}
```

### 4.1 能力

- 基础：`discover`、`read`、`write`、`verify`
- 恢复：`resume.native`、`resume.handoff`
- 增量：`incremental.read`、`incremental.write`、`stream.events`
- 结构：`branching`、`tool.calls`、`tool.results`、`reasoning.plaintext`、`reasoning.opaque`
- 资产：`images.inline`、`images.reference`、`artifacts`、`large_files`、`resumable_transfer`
- 元数据：`timestamps.message`、`timestamps.event`、`usage.tokens`、`compaction`、`lineage`
- Handoff：`handoff.markdown`、`handoff.prompt`
- 写入：`atomic_write`、`source_fingerprint`、`native_version_pinning`

### 4.2 权限

- `session.discover`、`session.read`、`session.write`、`session.delete`
- `asset.read`、`asset.write`
- `fs.read`、`fs.write`
- `network.http`、`process.exec`、`env.read`、`secret.use`
- `clipboard.read`、`notifications`

生效能力：

```text
Manifest 声明 ∩ initialize 返回 ∩ Core 授权
```

目标插件额外声明：

```text
projects: none | flat | nested
accounts: single | multi
lineage: none | fork | subagent
pathNamespaces[]
incrementalWrite: none | append | replace
targetFingerprint
archive.write
sessionLock
```

这些字段用于迁移前的能力规划和冲突处理，不改变基础 Capability 枚举。

---

## 5. IR

```ts
interface IR {
  irVersion: string;
  session: IRSession;
  entries: IREntry[];
  assets: Asset[];
  checkpoints?: Checkpoint[];
  degradations: Degradation[];
  handoff?: Handoff;
  extensions?: Record<string, unknown>;
}
```

### 5.1 Session

```ts
interface IRSession {
  id: string;
  source: {
    sourceInstanceId: string;
    pluginId: string;
    pluginVersion: string;
    harnessId: string;
    nativeId: string;
    nativeVersion?: string;
    accountId?: string;
    locator: Record<string, unknown>;
    locatorAliases?: Record<string, unknown>[];
    sourceRoot?: PathRef;
    pathNamespace?: "windows" | "wsl" | "unc" | "posix" | "unknown";
    sourceRevision?: SourceRevision;
    fingerprint?: { algorithm: "sha256"; value: string };
  };
  title?: string;
  createdAt: string;
  updatedAt?: string;
  sessionKind?: "main" | "fork" | "subagent";
  lifecycle?: "active" | "archived" | "deleted";
  sourcePresence?: "present" | "missing" | "tombstoned";
  cwd?: PathRef;
  cwdHistory?: PathRef[];
  projectRef?: ProjectRef;
  model?: string;
  lineage?: {
    parentSessionId?: string;
    parentPluginId?: string;
    relation: "fork" | "continue" | "spawn" | "import";
    branchId?: string;
  };
  metadata?: Record<string, unknown>;
}

interface ProjectRef {
  stableProjectKey: string;
  sourceInstanceId: string;
  accountId?: string;
  projectId?: string;
  name?: string;
  rootPath?: PathRef;
  observedPaths: PathRef[];
  status?: "active" | "missing" | "archived" | "deleted";
  confidence?: number;
  matchEvidence?: string[];
}

interface PathRef {
  namespace: "windows" | "wsl" | "unc" | "posix" | "unknown";
  distro?: string;
  absolutePath: string;
  original: string;
  normalized?: string;
  realPath?: string;
  exists?: boolean;
  resolution?: "native" | "normalized" | "realpath" | "mapped" | "external" | "missing";
  mappingId?: string;
}

interface SourceRevision {
  algorithm: "sha256";
  value: string;
  strategy: "stat" | "content" | "wal" | "composite";
  size?: number;
  mtime?: number;
  cursor?: string;
  eventCount?: number;
  walSignature?: string;
  snapshotId?: string;
  computedAt: string;
}
```

`stableProjectKey` 是项目身份的唯一稳定键：
- 源工具提供原生 projectId 时优先使用。
- 否则由账号 + 规范化根路径派生。
- `observedPaths` 保存历史 cwd、改名前的路径和符号链接路径。
- `rootPath` 只表示当前主根路径，不单独作为身份。

### 5.2 Entry 与 Block

```ts
interface IREntry {
  id: string;
  seq: number;
  role: "user" | "assistant" | "system";
  blocks: Block[];
  createdAt?: string;
  model?: string;
  stopReason?: string;
  usage?: Usage;
  source?: { eventId?: string; sequence?: number; nativeType?: string };
  visibility?: "model" | "user" | "internal";
  shadowedByCheckpointId?: string;
}

type Block =
  | { type: "text"; text: string }
  | {
      type: "reasoning";
      text?: string;
      encrypted?: string;
      signature?: string;
      visibility: "plaintext" | "opaque" | "redacted";
    }
  | { type: "tool_call"; id: string; name: string; arguments: unknown }
  | {
      type: "tool_result";
      toolCallId: string;
      content: ContentBlock[];
      isError: boolean;
    }
  | { type: "image"; assetId: string; name?: string; altText?: string }
  | {
      type: "artifact";
      assetId: string;
      name?: string;
      role?: "attachment" | "output" | "input" | "intermediate";
    }
  | { type: "unknown"; originalType: string; data: unknown };
```

### 5.3 Asset

```ts
interface Asset {
  id: string;
  kind: "image" | "artifact" | "file" | "attachment";
  name: string;
  mediaType: string;
  size: number;
  sha256: string;
  storage:
    | { mode: "reference"; reference: { assetId: string; gatewayId?: string } }
    | { mode: "inline"; inlineBase64: string }
    | { mode: "missing"; missingReason: string };
}
```

### 5.4 Degradation

```ts
interface Degradation {
  id: string;
  capability?: string;
  strategy: "lossless" | "text-fallback" | "placeholder" | "skip" | "error";
  count: number;
  severity: "info" | "warning" | "error";
  path: string;
  message: string;
  details?: Record<string, unknown>;
}
```

### 5.5 不变量

- `entries[].seq` 从 0 连续。
- `tool_call.id` 唯一。
- `tool_result.toolCallId` 指向已有调用。
- 图片/Artifact 的 `assetId` 存在于 `assets`。
- 资产 SHA-256 与字节一致。
- 未知块转为 `unknown` 并产生 degradation。
- checkpoint 通过 `shadowedByCheckpointId` 标记被遮蔽历史。

---

## 6. JSON-RPC

传输：stdio NDJSON，一行一个 UTF-8 JSON 对象；不使用 batch；请求 id 为字符串 UUID。

| 方法 | 方向 | 语义 | 幂等 |
|---|---|---|---|
| `initialize` | Core → Plugin | 版本、权限、限额、资产网关协商 | 是 |
| `shutdown` | Core → Plugin | 优雅退出 | 是 |
| `harness.discover` | Core → Plugin | 元数据扫描 | 是 |
| `harness.read` | Core → Plugin | 读取原生会话并返回 IR | 是 |
| `harness.planWrite` | Core → Plugin | 纯计划，不写目标 | 是 |
| `harness.beginWrite` | Core → Plugin | 写 staging/journal | 是 |
| `harness.commitWrite` | Core → Plugin | 原子发布目标与 manifest | 是 |
| `harness.rollbackWrite` | Core → Plugin | 回滚 | 是 |
| `harness.verify` | Core → Plugin | 读回验证 | 是 |
| `harness.resume.plan` | Core → Plugin | 返回 ResumePlan | 是 |
| `operation.cancel` | Core → Plugin | 请求取消 | 是 |
| `operation.status` | Core → Plugin | 查询插件侧状态 | 是 |
| `progress` | Plugin → Core | 进度通知 | 通知 |
| `log` | Plugin → Core | 结构化日志 | 通知 |

### 6.1 initialize

```jsonl
{"jsonrpc":"2.0","id":"1","method":"initialize","params":{"protocolVersion":"1.0","apiVersion":"1.0","irVersions":["1.0","1.1"],"permissions":["session.discover","session.read","session.write","asset.read","asset.write"],"limits":{"maxRpcFrameBytes":8388608,"maxSessionBytes":1073741824,"maxAssetBytes":536870912,"operationTimeoutMs":300000},"hostCapabilities":["assetGateway","operationJournal","processBroker"],"assetGateway":{"baseUrl":"http://127.0.0.1:54321/v1","tokenRef":"opaque:asset-token"}}}
{"jsonrpc":"2.0","id":"1","result":{"selectedApiVersion":"1.0","selectedIrVersion":"1.1","effectiveCapabilities":["discover","read","write","verify","resume.native","tool.calls","tool.results","images.reference","artifacts","atomic_write","source_fingerprint"],"limitations":[],"pluginInfo":{"id":"example.harness","version":"1.0.0"}}}
```

### 6.2 写入生命周期

```text
harness.planWrite
  → harness.beginWrite(operationId, idempotencyKey, planHash)
  → harness.commitWrite(journalToken)
  → harness.verify
  → harness.resume.plan
```

- `operationId` 由 Core 铸造。
- `idempotencyKey` 调用方提供，重试时保持不变。
- 幂等拆成三层：
  1. `stableTransferKey = hash(sourceInstanceId, sourceAccountId, harnessId, nativeId, targetInstanceId, targetAccountId, targetProjectId|ungrouped, mode, transformVersion)`
  2. `planHash = SHA256(canonicalJSON(planWithoutResumeToken))`，包含 sourceRevisionHash、targetBaselineHash、policyHash、冲突策略和转换器版本。
  3. `attempt` 表示一次执行尝试，用于重试和审计。
- 来源内容增长只改变 `sourceRevisionHash` 和 `planHash`，不改变 `stableTransferKey`，从而支持增量追加而不是错误地创建新迁移。
- `resumeToken` 由 Core 签名，包含 operationId、pluginId、pluginVersion、planHash、过期时间。
- `beginWrite` 写插件侧 journal。
- `commitWrite` 先写临时目标，再写无正文 manifest，最后原子发布。
- `verify` 可重复执行。
- 已发生 native resume 的操作默认不可自动回滚。

### 6.2 多来源批迁

```ts
interface BatchTransferPlan {
  batchId: string;
  items: TransferPlan[];
  sourceGroups: Array<{
    sourceInstanceId: string;
    accountId?: string;
    itemIds: string[];
  }>;
  targetGroups: Array<{
    targetInstanceId: string;
    accountId?: string;
    projectId?: string;
    itemIds: string[];
  }>;
  manifests: string[];
}
```

规则：
- 每个来源单独生成 plan 和 manifest。
- 同一目标项目可以承接多个来源，但项目合并与对话冲突分开处理。
- 批级状态聚合子项状态；部分失败时保留成功项，失败项可单独重试。

### 6.3 SelectionSet

```ts
interface SelectionSet {
  selectionId: string;
  sourceFilters: Record<string, unknown>;
  filterHash: string;
  querySnapshotId: string;
  selectedSessionKeys: string[];
  excludedSessionKeys: string[];
  createdAt: string;
  expiresAt?: string;
}
```

`sessionKey = hash(sourceInstanceId, accountId, harnessId, nativeId)`。选择状态不依赖当前渲染的 DOM 行，分页、虚拟化和筛选变化都不会丢失选择。

---

## 7. AssetGateway

端点：

- `POST /v1/assets`
- `HEAD /v1/assets/{assetId}`
- `GET /v1/assets/{assetId}`，支持 Range
- `PUT /v1/assets/{assetId}/chunks?offset=N`
- `POST /v1/assets/{assetId}:complete`
- `DELETE /v1/assets/{assetId}`，仅未引用资产

规则：

- 默认分片 4 MiB，最大 8 MiB。
- 分片与整文件都做 SHA-256。
- 内容寻址去重。
- 单会话默认 500 个资产，单资产默认 512 MiB。
- inline base64 仅允许 256 KiB 以内的显式策略。
- 日志、IR、handoff 默认只保存 assetRef。

Bundle：

```text
bundle.json
manifest.json
assets/<sha256>
```

---

## 8. 错误模型

```json
{
  "jsonrpc": "2.0",
  "id": "9",
  "error": {
    "code": -32005,
    "message": "source fingerprint changed",
    "data": {
      "domainCode": "SOURCE_CHANGED",
      "retryable": false,
      "details": {
        "expected": "sha256:aaa",
        "actual": "sha256:bbb"
      },
      "degradations": [],
      "traceId": "01J..."
    }
  }
}
```

domainCode：

- `CAPABILITY_UNAVAILABLE`
- `PERMISSION_DENIED`
- `VERSION_INCOMPATIBLE`
- `SOURCE_NOT_FOUND`
- `SOURCE_CHANGED`
- `INVALID_NATIVE_FORMAT`
- `TARGET_WRITE_CONFLICT`
- `VERIFICATION_FAILED`
- `ASSET_MISSING`
- `ASSET_CORRUPT`
- `OFFSET_MISMATCH`
- `OPERATION_CANCELLED`
- `TIMEOUT`
- `QUOTA_EXCEEDED`
- `PLUGIN_CRASHED`
- `UNSUPPORTED_FEATURE`
- `ROLLBACK_NOT_SAFE`

---

## 9. 版本策略

- `schemaVersion`：Manifest/IR Schema 整数主版本。
- `apiVersion`：RPC API `major.minor`。
- `irVersion`：IR `major.minor`。
- 插件 `version`：SemVer。
- Harness 原生版本：`compatibility.harnessVersions` + `testedHarnessVersions`。

规则：

- 同 major 兼容，minor 只增可选字段/方法。
- 删除字段、改变语义、改变枚举含义必须递增 major。
- 未知顶层字段只允许出现在 `extensions`。
- 未知块转为 `unknown` 并产生 degradation。
- 能力废弃至少保留两个 minor。
- Harness 版本不匹配时，写入与 native resume 默认 fail closed。

---

## 10. 安全

- 插件独立子进程。
- 默认网络 deny，仅允许 loopback AssetGateway。
- 路径规范化、允许根、reparse point 防护、no-follow。
- ProcessBroker 只接收 executableId + argv 数组，无 shell。
- 环境变量白名单，不继承父进程凭据。
- 日志默认脱敏。
- 插件包哈希、签名、staging 健康检查、原子切换。
- 升级前排空 in-flight operation，失败回滚旧版本。

OS 沙箱：

- Windows：Restricted Token/AppContainer + Job Object。
- macOS：Seatbelt。
- Linux：Landlock + seccomp，能力不足时退化为 bubblewrap/独立用户。

---

## 11. 测试契约

| 等级 | 内容 |
|---|---|
| L0 | Manifest / IR / RPC Schema |
| L1 | 握手、版本、权限、能力、限额 |
| L2 | 发现、读取、IR、工具配对、资产、降级 |
| L3 | plan、begin/commit、原子发布、幂等、冲突 |
| L4 | verify、ResumePlan、启动参数 |
| L5 | 崩溃、取消、超时、权限、路径、资产损坏、升级回滚 |
| L6 | 真实 Harness native oracle |
| L7 | Handoff oracle |
| L8 | Windows/macOS/Linux/WSL 平台矩阵 |

必需 fixtures：

- 最小会话。
- 工具调用/结果配对与孤儿结果。
- reasoning plaintext/opaque/redacted。
- 图片 inline/reference/missing。
- 大 Artifact 断点续传。
- compaction 与 shadowed entries。
- branch/fork/spawn lineage。
- 未知块与扩展字段。
- 源文件读取期间变化。
- 目标冲突、只读目标、磁盘满。
- beginWrite 后插件崩溃。
- 资产哈希损坏。
- 版本不匹配与权限缺失。
