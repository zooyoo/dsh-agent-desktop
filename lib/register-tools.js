import { defineTool } from '@deepseek-ai/dsh-tools';
import { runCli } from './cli.js';
import {
  findResult, invalid, outputSchema, renderResult, renderSnapshotSummary, safe,
  snapshotResult, statusResult, windowsResult,
} from './tool-helpers.js';

const ROLES = new Set(`button textfield edit checkbox switch radio combobox list listitem menu
  menuitem menubar tab tabitem tree treeitem window group link slider spinner progressbar
  scrollbar toolbar tooltip dialog alert image text document pane splitbutton header heading`.split(/\s+/));

const headed = { type: 'boolean', description: '仅明确允许前台或物理操作时传 true' };
const windowId = { type: 'string', description: '来自 ad_list_windows' };
const app = { type: 'string', required: true, description: '应用名，如 notepad 或 Weixin.exe' };
const ref = { type: 'string', required: true, description: '快照引用，如 @s8f3k2p9:e5' };

/** 位置参数前的 -- 和选项的 = 保证值不会被解析成 CLI 开关。 */
export function registerAllTools(ctx, config, run = runCli) {
  function register(command, description, parameters, prepare, format, timeoutMs = 30000) {
    // DSH 按工具所在作用域清理注册，宿主超时留出终止子进程和回传结果的时间。
    ctx.tools.register(defineTool({
      name: `ad_${command.replaceAll('-', '_')}`,
      description,
      parameters,
      output: { schema: outputSchema, render: command === 'snapshot' ? renderSnapshotSummary : renderResult },
      timeoutMs: timeoutMs + 2000,
      execute: safe(command, async (args, exec) => {
        for (const [key, spec] of Object.entries(parameters)) {
          const value = args[key];
          if (spec.type !== 'string' || (value === undefined && !spec.required)) continue;
          if (typeof value !== 'string' || !(key === 'text' ? value : value.trim())) {
            return invalid(command, `${key} 不能为空`);
          }
          if (key !== 'text' && value.includes('\0')) return invalid(command, `${key} 不能包含空字符`);
        }
        if (parameters.ref && !/^@s[\w-]+:e\d+$/.test(args.ref.trim())) {
          return invalid(command, '请使用 ad_snapshot 或 ad_find 返回的完整 ref，如 @s8f3k2p9:e5');
        }
        const argv = [command];
        if (parameters.headed && args.headed === true) argv.push('--headed');
        const error = prepare?.(argv, args);
        if (error) return invalid(command, error);
        const result = await run(argv, {
          config, timeoutMs, signal: exec?.signal, stdin: command === 'type' ? args.text : undefined,
        });
        return result.ok && format ? format(result) : result;
      }),
    }));
  }

  register('status', '查看本机桌面平台、权限、支持的 surface 和 CLI 版本。', {}, null, statusResult);

  register('list-windows', '列出可见窗口及其 id、标题和焦点状态。', {
    app: { type: 'string', description: '按应用名精确过滤，忽略大小写' },
  }, (argv, args) => {
    if (args.app) argv.push(`--app=${args.app.trim()}`);
  }, windowsResult);

  register('snapshot', '抓取无障碍树。摘要展示前 20 个具名元素，完整树在 data.tree。界面改变后重新获取 ref。', {
    windowId,
    surface: { type: 'string', description: '默认 window，可选值见 ad_status' },
    app: { type: 'string', description: '按应用名过滤' },
    interactiveOnly: { type: 'boolean', description: '只看可交互元素，默认 true' },
    compact: { type: 'boolean', description: '折叠无名单子节点，默认 true' },
    maxDepth: { type: 'integer', description: '深度 0–255，默认 6' },
    headed,
  }, (argv, args) => {
    const depth = args.maxDepth === undefined ? 6 : args.maxDepth;
    if (!Number.isInteger(depth) || depth < 0 || depth > 255) return 'maxDepth 必须是 0 至 255 的整数';
    if (args.windowId) argv.push(`--window-id=${args.windowId.trim()}`);
    if (args.surface) argv.push(`--surface=${args.surface.trim()}`);
    if (args.app) argv.push(`--app=${args.app.trim()}`);
    if (args.interactiveOnly !== false) argv.push('-i');
    if (args.compact !== false) argv.push('--compact');
    argv.push(`--max-depth=${depth}`);
  }, snapshotResult, 60000);

  register('find', '在窗口里搜索元素，返回 role、name 和 refId。截断时缩小搜索范围。', {
    windowId: { ...windowId, required: true },
    query: { type: 'string', required: true, description: '常用角色名按角色查，其余按文本查' },
    by: { type: 'string', description: '显式指定 text 或 role，覆盖自动判断' },
    headed,
  }, (argv, args) => {
    const query = args.query.trim();
    const by = args.by?.trim() ?? (ROLES.has(query.toLowerCase()) ? 'role' : 'text');
    if (by !== 'role' && by !== 'text') return 'by 只能为 text 或 role';
    argv.push(`--window-id=${args.windowId.trim()}`, `--${by}=${by === 'role' ? query.toLowerCase() : query}`);
  }, findResult);

  register('click', '点击元素。引用过期时重新观察，不要盲目重试。', { ref, headed }, (argv, args) => {
    argv.push(args.ref.trim());
  });

  register('type', '在光标处插入文本，保留原内容。', {
    ref, text: { type: 'string', required: true, description: '最多 10000 个 UTF-8 字节，保留换行' }, headed,
  }, (argv, args) => {
    if (Buffer.byteLength(args.text) > 10000) return 'text 超过 10000 个 UTF-8 字节，请分段输入并核对结果';
    argv.push(args.ref.trim(), '--stdin');
  });

  register('press', '向当前焦点发送组合键，先确认目标窗口。', {
    keys: { type: 'string', required: true, description: '如 escape、ctrl+c 或 shift+tab' }, headed,
  }, (argv, args) => {
    argv.push('--', args.keys.trim());
  });

  register('launch', '启动或连接应用。结果缺少 window 时用 ad_list_windows 确认。', {
    app, activate: { type: 'boolean', description: '明确传 true 时请求前置并等待窗口' }, headed,
  }, (argv, args) => {
    if (args.activate === true) argv.push('--activate');
    argv.push('--', args.app.trim());
  }, null, 60000);

  register('close-app', '按应用名请求正常退出，保存提示可能阻止关闭。', { app, headed }, (argv, args) => {
    argv.push('--', args.app.trim());
  });
}
