# dsh-agent-desktop 接口与验收约定

## 插件入口

`package.json` 声明 DSH 版本范围、ESM 入口及组合包补丁。插件保留原有 `0.2.x` 版本范围，新增 `^0.3.0-rc.1`。`cordis.patch.yml` 插入同名插件，`id` 和 `name` 均为 `dsh-agent-desktop`。

- `lib/index.js` 导出 `name`、`inject = ['tools']`、`Config` 和 `apply`。`Config.cliPath` 为可选字符串。
- `lib/register-tools.js` 通过 `defineTool` 和 `ctx.tools.register` 注册工具，由宿主管理注册生命周期。输入使用扁平的参数定义，输出含 `schema` 和 `render`。
- `lib/cli.js` 负责查找程序、启动子进程、处理取消和解析 CLI 信封。`lib/tool-helpers.js` 负责结果转换、摘要和错误包装。
- 插件使用 Node 内置模块和宿主共享的 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`，不打包 CLI，不增加 `dependencies` 或 `optionalDependencies`。`lib/` 每个源码文件最多 400 行，`tools/` 每个构建脚本最多 600 行。

## 输入

`headed` 仅供表中最后 7 个工具使用，显式传入布尔值 `true` 才加 `--headed`。`?` 表示可选。除输入正文外，字符串参数去掉首尾空白，提供时不能为空。`ref` 使用快照或搜索返回的完整引用，如 `@s8f3k2p9:e5`。

| DSH 工具 | 参数 | CLI 映射 |
|---|---|---|
| `ad_status` | 无 | `status` |
| `ad_list_windows` | `app?` | `list-windows`，可加 `--app` |
| `ad_snapshot` | `windowId?`、`surface?`、`app?`、`interactiveOnly?`、`compact?`、`maxDepth?` | `snapshot`，默认加 `-i --compact --max-depth=6`，允许深度为 0 至 255 的整数 |
| `ad_find` | `windowId`、`query`、`by?` | `find --window-id`，`by` 可取 `role` 或 `text`。省略时常见角色走 `--role`，其余走 `--text` |
| `ad_click` | `ref` | `click` |
| `ad_type` | `ref`、`text` | `type <ref> --stdin`，非空正文最多 10,000 个 UTF-8 字节，原样写入并关闭输入管道 |
| `ad_press` | `keys` | `press -- <keys>` |
| `ad_launch` | `app`、`activate?` | `launch`，显式传入 `activate: true` 时加 `--activate` |
| `ad_close_app` | `app` | `close-app`，不强制退出 |

## 调用与输出

按 `cliPath`、`AGENT_DESKTOP_CLI` 的顺序读取首个非空设置，路径无效即停止。均为空时按 [README](README.md#找不到-cli-时) 所列位置查找。只运行定位到的可执行文件，不拼接 shell 命令。一个工具调用最多启动一次 CLI，不自动打开系统菜单。

默认子进程超时 30 秒，`snapshot` 和 `launch` 为 60 秒。宿主工具超时另留 2 秒用于回传结果。子进程接收宿主的 `signal`，标准输出和标准错误各限制为 32 MiB。

- 经插件执行的结果必含布尔值 `ok`、CLI 命令名 `command` 和字符串 `summary`。DSH 的参数预校验可在进入插件前拒绝不符合类型的调用。
- `protocolVersion` 来自 CLI 信封的 `version`。`ad_status` 额外用 `data.version` 填充 `cliVersion`。其他命令不为获取版本再启动一次 CLI。
- 成功时 `data` 携带操作结果。`ad_snapshot` 保留原始数据，在顶层和 `data` 中提供 `snapshotId` 和 `refCount`。文本视图仅展示摘要，按深度优先顺序最多列出 20 个具名元素。观察不完整时提示调用方。
- `ad_find.data` 为 `{role, name, refId}` 数组，顶层另有 `totalMatches` 和 `truncated`。若有 `snapshotId` 和 `complete` 也一并保留。`--text` 可匹配名称、值、标题或描述，具体取决于 CLI。
- 失败时保留 CLI 的 `error` 和恢复建议。对于 `STALE_REF`、`SNAPSHOT_NOT_FOUND` 和 `WINDOW_NOT_FOUND`，提示重新观察。非零退出且信封声称成功时按执行失败处理。
- 本地错误区分 `INVALID_ARGS`、`CLI_NOT_FOUND`、`SPAWN_ERROR`、`EXEC_ERROR`、`OUTPUT_LIMIT`、`PARSE_ERROR`、`TIMEOUT`、`ABORTED` 和 `TOOL_ERROR`。取消或超时后先检查实际界面，避免重复操作。

## 验收与发布

1. `npm test` 运行 `test/*.test.mjs` 及 `test/selftest.mjs`。单元测试独立覆盖命令参数、输入管道、取消、异常退出、快照及搜索结果，不向真实应用发送操作。
2. 只读自检检查注册清单和非法引用。存在 CLI 时继续验证状态、窗口、无效目标，并在支持任务栏的 Windows 环境检查快照。自动查找不到 CLI 时打印 `SKIP`，显式提供无效环境变量时自检失败。
3. `test/support.mjs` 在可访问 DSH 安装目录的宿主运行时中检查版本、补丁、工具注册、卸载和输出格式。普通 Node 无法读取 Desktop 的 `app.asar` 时使用替代实现，输出 `SDK=stub`。真实宿主运行方式见 README。
4. `tools/release.mjs` 依次校验版本、依赖、语法、测试、工具清单、发布文件内容和 Git 状态，再打包解压验收、写入清单。源码和解压产物应注册完全相同的 9 个工具。解包后逐文件比对 SHA-256 和文件集合。
5. 有 `.git` 时要求工作区干净，`HEAD` 有对应 `v<版本号>` 标签。`ALLOW_UNTAGGED=1` 仅跳过标签检查。无 `.git` 的源码副本跳过 Git 检查。发布保留当前压缩包和版本号最高的三个压缩包，两者有重叠时只保留一份。
