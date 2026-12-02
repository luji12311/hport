# HarnessBridge 桌面端插件

外部插件放在以下目录的直接子目录中：

```text
%APPDATA%\HarnessBridge\harnessbridge\plugins\<plugin-folder>\
```

设置 `HARNESSBRIDGE_DATA_DIR` 时，目录改为：

```text
<HARNESSBRIDGE_DATA_DIR>\harnessbridge\plugins\<plugin-folder>\
```

## 插件清单

`plugin.json` 本身是 `AdapterManifest`，额外允许顶层 `entrypoint` 字段。入口优先级：

1. `plugin.json.entrypoint`
2. `package.json` 的 `main`

入口必须是相对于插件目录的文件路径。`plugin.json` 仍需满足现有 `AdapterManifest` schema，包括 `entrypoints`、`capabilities`、`permissions`、`limits` 等字段。

```json
{
  "schemaVersion": 1,
  "id": "com.example.adapter.notes",
  "version": "0.1.0",
  "apiVersion": "1.0",
  "irVersions": ["1.0"],
  "name": { "zh-CN": "Notes", "en": "Notes" },
  "description": { "zh-CN": "读取本地笔记会话", "en": "Read local note sessions" },
  "publisher": { "id": "com.example", "name": "Example" },
  "entrypoints": {
    "windows": ["node", "dist/index.js"],
    "linux": ["node", "dist/index.js"],
    "macos": ["node", "dist/index.js"]
  },
  "transport": "stdio-jsonrpc",
  "capabilities": ["discover", "read"],
  "permissions": ["session.discover", "session.read", "fs.read"],
  "limits": {
    "maxRpcFrameBytes": 16777216,
    "maxSessionBytes": 536870912,
    "maxAssetBytes": 104857600,
    "maxAssetsPerSession": 10000,
    "maxEntriesPerRead": 100000,
    "operationTimeoutMs": 300000,
    "maxConcurrentOperations": 2
  },
  "compatibility": {
    "core": ">=0.1.0",
    "harnessVersions": [">=1.0.0"]
  },
  "handoff": {
    "markdown": true,
    "prompt": true,
    "referenceFile": true,
    "maxInlineBytes": 32768
  },
  "entrypoint": "./dist/index.js"
}
```

## 入口导出

桌面端动态导入入口后，依次读取：

1. `module.adapter`
2. `module.default`
3. `module` 本身

入口直接导出进程内 `HarnessAdapter` 对象，需实现 `detect`、`listSessions`、`readSession`、`planWrite`、`beginWrite`、`commitWrite`、`verifySession`、`resumePlan`。插件自行打包依赖，入口无需调用 `createPluginServer` 或 `createAdapter`。

CommonJS：

```js
module.exports = {
  manifest,
  detect,
  listSessions,
  readSession,
  planWrite,
  beginWrite,
  commitWrite,
  verifySession,
  resumePlan,
};
```

ESM：

```js
export const adapter = {
  manifest,
  detect,
  listSessions,
  readSession,
  planWrite,
  beginWrite,
  commitWrite,
  verifySession,
  resumePlan,
};
```

## 安装与启停

- 左侧主导航“插件”页支持两种安装方式：
  - 本地安装：通过 Electron 文件夹对话框选择插件目录。
  - GitHub 安装：输入 `https://github.com/owner/repo` 或 `owner/repo`，通过 `git clone --depth 1` 下载后安装。
- 安装会把所选文件夹或 GitHub 仓库复制到插件目录，校验 `plugin.json` 和入口后动态加载并注册到 Core。
- GitHub 仓库根目录必须包含 `plugin.json`；入口优先级为 `plugin.json.entrypoint` → `package.json.main`。
- 外部插件启停状态保存在 `plugin-state.json`。
- 单个插件缺失清单、入口错误、导出不完整或注册冲突时，该插件显示为“加载失败”，其他插件与应用继续可用。
