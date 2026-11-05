# dsh-agent-desktop · SPEC

> 把 [vercel-labs/agent-desktop](https://github.com/vercel-labs/agent-desktop) 的 CLI 封成 DSH 插件，
> 让 Agent 直接调用（不走沙盒子进程，因此不需要每次授权）。
>
> 作者：Coding Agent · 实现方：Cursor · 验收方：Coding Agent

## 1. 目标

DSH 插件 `dsh-agent-desktop`，暴露若干工具操作本机 GUI。**插件本身不含任何 UI 自动化逻辑**，
只做：参数校验 → 调用 `agent-desktop` CLI → 解析它返回的 JSON 信封 → 转成工具结果。

CLI 输出统一形如：

```json
{"version":"2.6","ok":true,"command":"snapshot","data":{...}}
{"version":"2.6","ok":false,"command":"click","error":{"code":"STALE_REF","message":"...","suggestion":"..."}}
```

## 2. 硬性约束

1. **零运行时依赖**，只用 Node 内置模块；ESM；`type: module`
2. 插件契约：
   - `export const name = 'dsh-agent-desktop'`
   - `export const inject = ['tools']`
   - `parameters` 必须是「属性名 → 定义」的扁平映射（**不是**完整 JSON Schema）
   - 可用 type：`string` / `number` / `integer` / `boolean` / `json`
   - `output` 必须同时有 `schema` 与 `render`，render 返回 `[{type:'text',text}]`
3. 所有工具用 `safe()` 包裹：任何异常 → `ok:false + summary`，不抛到宿主
4. 单文件行数上限：**`lib/**` ≤ 400 行**，`tools/**`（构建脚本）≤ 600 行
5. 不写死用户路径（CLI 路径可配置，默认自动探测）

## 3. CLI 定位

查找顺序（命中即用）：

1. 插件配置 `config.cliPath`
2. 环境变量 `AGENT_DESKTOP_CLI`
3. 常见安装位置：`%APPDATA%\npm\agent-desktop.cmd`（Windows）、`/usr/local/bin/agent-desktop`、`/opt/homebrew/bin/agent-desktop`
4. `PATH` 中的 `agent-desktop.cmd` / `agent-desktop`

找不到 → 所有工具返回 `ok:false`，summary 提示：
`未找到 agent-desktop CLI，请先 npm i -g agent-desktop，或在插件配置里指定 cliPath`。

**注意（Windows）**：必须调 `.cmd`，直接调 `agent-desktop` 会命中 `.ps1` 被执行策略拦截。

## 4. 工具清单（9 个）

| 工具 | 入参 | 行为 |
|---|---|---|
| `ad_status` | — | `status`：平台、权限、支持的 surface、版本 |
| `ad_list_windows` | `app`（可选过滤） | `list-windows`：id / app_name / title / bounds / is_focused |
| `ad_snapshot` | `windowId` / `surface` / `app` / `interactiveOnly`(默认 true) / `compact`(默认 true) / `maxDepth`(默认 6) | `snapshot`：返回 `snapshotId`、`refCount`、`tree`（JSON） |
| `ad_find` | `windowId`（必填）、`query`（必填，匹配 name 的子串或 role） | `find`，返回匹配元素 `[{role, name, refId}]` |
| `ad_click` | `ref`（必填，形如 `@sXXX:e8`） | `click` |
| `ad_type` | `ref`（必填）、`text`（必填） | `type`（不要用 `--stdin` 以外的怪写法，直接传参即可） |
| `ad_press` | `keys`（必填，如 `escape`、`ctrl+c`） | `press` |
| `ad_launch` | `app`（必填）、`activate`（bool） | `launch` |
| `ad_close_app` | `app`（必填） | `close-app` |

### 通用出参

`{ ok, command, cliVersion?, data?, error?, summary }`

- CLI 返回 `ok:false` → 插件也返回 `ok:false`，`summary` 里带 `error.code` 与 `error.suggestion`
- 子进程超时（默认 30s，snapshot 可放宽到 60s）→ `ok:false` + 「CLI 超时，可能是目标窗口无响应」

## 5. 关键行为

1. **ref 会过期**：CLI 返回 `STALE_REF` / `WINDOW_NOT_FOUND` 时，summary 必须明确提示
   「ref 属于快照，请重新 ad_snapshot 后再操作」——不要自动重试（可能误点）。
2. **`ad_snapshot` 的输出可能很大**：`tree` 原样返回，但 `render` 里只打印摘要
   （snapshotId、refCount、前 20 个有名字的元素），完整 JSON 交给工具结果的 data 字段。
3. **不自动加 `--headed`**：默认保持无焦点干扰。需要物理输入时由调用方显式传 `headed:true`
   （`ad_snapshot` / `ad_click` 等工具保留该参数并透传）。
4. **不自动打开 shell surface**（开始菜单等）——已知跨进程会失效，工具里不提供该操作。

## 6. 测试（`test/selftest.mjs`）

不依赖 mock，直接对真实 CLI 跑（本机已安装 1.2.0）：

1. 注册工具数 = 9
2. `ad_status` → `ok:true` 且 `data.platform === 'windows'`
3. `ad_list_windows` → `ok:true` 且至少 1 个窗口，字段含 `id`/`app_name`
4. `ad_snapshot{surface:'taskbar'}` → `ok:true` 且 `refCount > 0`，`snapshotId` 非空
5. **负面**：`ad_click{ref:'@invalid'}` → `ok:false`，summary 里有可读原因（不抛错）
6. **负面**：`ad_find` 传不存在的 windowId → `ok:false`

无 CLI 环境（CI）时：1 通过、2~6 打印 `SKIP` 并继续（不得 fail）。

## 7. 交付

- `package.json` / `cordis.patch.yml`（`- insert: [{ id: dsh-agent-desktop, name: dsh-agent-desktop }]`）
- `lib/index.js`（name/inject/apply）、`lib/cli.js`（定位+执行+解析）、`lib/register-tools.js`
- `test/selftest.mjs`
- `tools/release.mjs`（照抄 dsh-steam 的九道闸门，工具名换成本项目的 9 个）
- `README.md`（安装、配置、9 个工具说明、Windows 注意事项）
- 版本 `0.1.0`
