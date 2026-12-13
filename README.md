# dsh-agent-desktop

在 DeepSeek Harness Desktop 中通过 [agent-desktop](https://github.com/vercel-labs/agent-desktop) 查询本机窗口、查找控件并执行桌面操作。插件提供 9 个 `ad_*` 工具，使用宿主提供的 DSH 组件，需另装 CLI。

已在 Windows 上使用 DSH `0.3.0-rc.1` 和 agent-desktop `1.4.1` 验证工具注册、卸载与只读操作。兼容声明保留原有的 `0.2.x` 范围，详见 `package.json`。

## 安装与检查

1. 在本机运行 `npm install -g agent-desktop`，再运行 `agent-desktop status` 检查平台权限。Windows 如限制 PowerShell 脚本，可运行 `agent-desktop.cmd status`。
2. 在 DSH Desktop 的插件管理中选择安装，填入本地仓库目录的绝对路径，或已构建的 `.tgz` 包路径。按安装结果启用插件，界面提示需要重启时再重启。
3. 在使用该插件的会话中调用 `ad_status`。成功时可看到 `platform`、CLI 版本以及支持的桌面区域数量。桌面权限、工具开关和审批以宿主及操作系统设置为准。

### 找不到 CLI 时

在插件配置的 `cliPath` 中填写可执行文件的绝对路径，也可以在启动 DSH 前设置环境变量 `AGENT_DESKTOP_CLI`。插件优先读取 `cliPath`，其次读取环境变量。显式指定的路径无效时会报错，清空错误设置即可恢复自动查找。

- Windows 自动检查 `%APPDATA%\npm`、`%LOCALAPPDATA%\npm` 和 `PATH`。可指定原生 `.exe`，也可指定能直接定位 x64 或 ARM64 原生程序的官方 npm `.cmd`。插件直接运行对应的 `.exe`。自定义脚本、`.ps1` 和其他格式的启动器请改填原生程序路径。
- macOS 和 Linux 依次检查 `/usr/local/bin`、`/opt/homebrew/bin` 和 `PATH` 中可执行的 `agent-desktop`。

## 使用流程

先用 `ad_list_windows` 找到目标窗口的 `id`。将它作为 `windowId` 传给 `ad_snapshot` 或 `ad_find`，从结果中复制 `@s…:eN` 形式的完整引用。执行动作后重新观察，确认操作是否生效。窗口变化、引用过期、超时或取消后，先检查当前状态再决定是否重试。

| 工具 | 用法 |
|---|---|
| `ad_status` | 检查平台、权限、程序版本和支持的 `surface` |
| `ad_list_windows` | 列出窗口、标题、位置和焦点状态。可用 `app` 按应用名精确过滤，忽略大小写 |
| `ad_snapshot` | 可指定 `windowId`、`app` 或 `surface`。默认只看可交互元素、折叠无名单子节点，最大深度为 6 |
| `ad_find` | 必填 `windowId` 和 `query`。常见角色名自动按角色查，其余按文本查。可传 `by: "text"` 搜索字面文本 `button`，或传 `by: "role"` 明确指定角色 |
| `ad_click` | 用完整 `ref` 点击控件 |
| `ad_type` | 用 `ref` 和 `text` 在光标处插入内容，保留空白和换行。单次最多 10,000 个 UTF-8 字节 |
| `ad_press` | 用 `keys` 发送组合键，如 `ctrl+c`。先确认当前焦点 |
| `ad_launch` | 用 `app` 启动或连接应用。`activate: true` 请求前置并等待窗口。结果中没有 `window` 时再次列出窗口 |
| `ad_close_app` | 用 `app` 请求正常退出。保存提示可能阻止关闭 |

默认不传 `--headed`。仅在明确允许前台或物理操作时传 `headed: true`。插件不会自动切到前台模式、强制关闭应用或重试动作。窗口标题、输入内容和快照可能包含私人信息，分享工具结果前请检查。

`ad_snapshot` 的文本视图仅展示前 20 个具名元素，结构化结果在 `data.tree` 中保留 CLI 返回的树。需要更多元素时可用 `ad_find` 定向查询。快照的 `data.complete` 为 `false`、`data.truncated` 为 `true`，或搜索结果标明不完整时，不能据此断定目标不存在。

## 开发与发布

使用 Node.js `22.19.0` 或更高版本。仓库测试可直接运行，无需安装额外依赖。

```powershell
npm test
```

这会执行单元测试和 `node test/selftest.mjs`。未找到 CLI 时跳过真实桌面查询。`SDK=stub` 表示只使用了宿主替代实现。要验证真实版本，可在带有 `DSH_INSTALL_DIR` 和 `DSH_NODE_EXECUTABLE` 的 Desktop PowerShell 子进程中运行以下命令。

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE --test test/cli.test.mjs test/tools.test.mjs
& $env:DSH_NODE_EXECUTABLE test/selftest.mjs
```

检查日志中的 `DSH SDK` 版本。完整的参数、结果和验收约定见源码仓库的 `SPEC.md`。

正式打包前保持 Git 工作区干净，并为 `HEAD` 创建与 `package.json` 版本对应的 `v<版本号>` 标签。运行 `npm run release` 后，根目录生成 `.tgz`，`release/<版本号>/manifest.json` 记录文件摘要、测试与解包验收结果。脚本只在本地打包，不上传到注册表。

许可证为 MIT。
