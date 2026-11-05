/**
 * 注册全部 ad_* 工具（9 个）。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  normalizeFindMatches,
  queryToFindArgs,
  resolveCliPath,
  runCli,
} from './cli.js';
import {
  collectNamedElements,
  looseOutput,
  makeRegister,
  pushHeaded,
  renderResult,
  renderSnapshotSummary,
  safe,
} from './tool-helpers.js';

export function registerAllTools(ctx, cfg) {
  const register = makeRegister(ctx);
  const cliPath = () => resolveCliPath(cfg);

  register(
    defineTool({
      name: 'ad_status',
      description:
        '查看 agent-desktop 适配器状态：平台、权限、支持的 surface、CLI 版本。无入参。',
      parameters: {},
      output: { schema: looseOutput, render: renderResult },
      timeoutMs: 30000,
      execute: safe(async () => {
        const r = await runCli(['status'], { timeoutMs: 30000, cliPath: cliPath(), config: cfg });
        if (!r.ok) return r;
        const data = r.data ?? {};
        return {
          ...r,
          data,
          summary: `platform=${data.platform ?? '?'} version=${data.version ?? r.cliVersion ?? '?'} surfaces=${(data.supported_surfaces ?? []).length}`,
        };
      }),
    }),
  );

  register(
    defineTool({
      name: 'ad_list_windows',
      description:
        '列出本机可见窗口（id / app_name / title / bounds / is_focused）。可选按 app 过滤。',
      parameters: {
        app: { type: 'string', description: '按应用名过滤（精确、大小写不敏感），例如 Weixin.exe' },
      },
      output: { schema: looseOutput, render: renderResult },
      timeoutMs: 30000,
      execute: safe(async (args) => {
        const argv = ['list-windows'];
        if (args.app) argv.push('--app', String(args.app));
        const r = await runCli(argv, { timeoutMs: 30000, cliPath: cliPath(), config: cfg });
        if (!r.ok) return r;
        const windows = Array.isArray(r.data) ? r.data : [];
        const lines = [`共 ${windows.length} 个窗口`];
        for (const w of windows.slice(0, 15)) {
          lines.push(
            `· ${w.id}  ${w.app_name ?? '?'}  「${w.title ?? ''}」${w.is_focused ? ' [focused]' : ''}`,
          );
        }
        if (windows.length > 15) lines.push(`…另有 ${windows.length - 15} 个`);
        return { ...r, data: windows, summary: lines.join('\n') };
      }),
    }),
  );

  register(
    defineTool({
      name: 'ad_snapshot',
      description:
        '抓取无障碍树快照，返回 snapshotId / refCount / tree。ref 形如 @sXXX:eN，随后用 ad_click / ad_type。默认 interactiveOnly+compact、maxDepth=6。不要自动加 headed。',
      parameters: {
        windowId: { type: 'string', description: '窗口 id（来自 ad_list_windows）' },
        surface: {
          type: 'string',
          description: 'surface：window / focused / taskbar / system-tray 等（默认 window）',
        },
        app: { type: 'string', description: '按应用名过滤' },
        interactiveOnly: {
          type: 'boolean',
          description: '只含可交互元素，默认 true',
        },
        compact: {
          type: 'boolean',
          description: '折叠单子无名节点，默认 true',
        },
        maxDepth: {
          type: 'integer',
          description: '树最大深度，默认 6',
        },
        headed: {
          type: 'boolean',
          description: '显式 true 时透传 --headed（默认不加，避免抢焦点）',
        },
      },
      output: { schema: looseOutput, render: renderSnapshotSummary },
      timeoutMs: 60000,
      execute: safe(async (args) => {
        const interactiveOnly = args.interactiveOnly !== false;
        const compact = args.compact !== false;
        const maxDepth = Number.isFinite(Number(args.maxDepth)) ? Number(args.maxDepth) : 6;

        const argv = ['snapshot'];
        if (args.windowId) argv.push('--window-id', String(args.windowId));
        if (args.surface) argv.push('--surface', String(args.surface));
        if (args.app) argv.push('--app', String(args.app));
        if (interactiveOnly) argv.push('-i');
        if (compact) argv.push('--compact');
        argv.push('--max-depth', String(maxDepth));
        pushHeaded(argv, args.headed);

        const r = await runCli(argv, { timeoutMs: 60000, cliPath: cliPath(), config: cfg });
        if (!r.ok) return r;

        const raw = r.data && typeof r.data === 'object' ? r.data : {};
        const snapshotId = raw.snapshot_id ?? raw.snapshotId ?? '';
        const refCount = raw.ref_count ?? raw.refCount ?? 0;
        const tree = raw.tree ?? null;
        const named = collectNamedElements(tree).slice(0, 20);

        const lines = [
          `snapshotId=${snapshotId}`,
          `refCount=${refCount}`,
          `前 ${named.length} 个有名字的元素：`,
        ];
        for (const el of named) {
          lines.push(`· [${el.role ?? '?'}] ${el.name}${el.refId ? `  ${el.refId}` : ''}`);
        }

        return {
          ok: true,
          command: r.command,
          cliVersion: r.cliVersion,
          snapshotId,
          refCount,
          data: { snapshotId, refCount, tree },
          summary: lines.join('\n'),
        };
      }),
    }),
  );

  register(
    defineTool({
      name: 'ad_find',
      description:
        '在指定窗口里按 query 搜索元素。query 匹配 name 子串或 role；返回 [{role, name, refId}]。',
      parameters: {
        windowId: { type: 'string', required: true, description: '窗口 id（ad_list_windows）' },
        query: {
          type: 'string',
          required: true,
          description: '匹配 name 子串，或常见 role（button/textfield/…）',
        },
        headed: {
          type: 'boolean',
          description: '显式 true 时透传 --headed',
        },
      },
      output: { schema: looseOutput, render: renderResult },
      timeoutMs: 30000,
      execute: safe(async (args) => {
        const windowId = String(args.windowId ?? '').trim();
        const query = String(args.query ?? '').trim();
        if (!windowId || !query) {
          return { ok: false, summary: 'windowId 与 query 均为必填' };
        }
        const argv = ['find', '--window-id', windowId, ...queryToFindArgs(query)];
        pushHeaded(argv, args.headed);
        const r = await runCli(argv, { timeoutMs: 30000, cliPath: cliPath(), config: cfg });
        if (!r.ok) return r;
        const matches = normalizeFindMatches(r.data);
        const lines = [`找到 ${matches.length} 个匹配（query=${query}）`];
        for (const m of matches.slice(0, 20)) {
          lines.push(`· [${m.role ?? '?'}] ${m.name ?? ''}${m.refId ? `  ${m.refId}` : ''}`);
        }
        return {
          ...r,
          data: matches,
          summary: lines.join('\n'),
        };
      }),
    }),
  );

  register(
    defineTool({
      name: 'ad_click',
      description:
        '点击快照里的元素。ref 形如 @sXXX:e8。若 STALE_REF / WINDOW_NOT_FOUND，请重新 ad_snapshot，不要盲重点。',
      parameters: {
        ref: { type: 'string', required: true, description: '合格 ref，例如 @s8f3k2p9:e5' },
        headed: {
          type: 'boolean',
          description: '显式 true 时透传 --headed（允许物理点击/抢焦点）',
        },
      },
      output: { schema: looseOutput, render: renderResult },
      timeoutMs: 30000,
      execute: safe(async (args) => {
        const ref = String(args.ref ?? '').trim();
        if (!ref) return { ok: false, summary: 'ref 必填，形如 @sXXX:e8' };
        const argv = ['click', ref];
        pushHeaded(argv, args.headed);
        return runCli(argv, { timeoutMs: 30000, cliPath: cliPath(), config: cfg });
      }),
    }),
  );

  register(
    defineTool({
      name: 'ad_type',
      description: '向元素输入文本。ref 来自快照；text 为要写入的内容（直接传参，不用 --stdin）。',
      parameters: {
        ref: { type: 'string', required: true, description: '合格 ref，例如 @s8f3k2p9:e5' },
        text: { type: 'string', required: true, description: '要输入的文本' },
        headed: {
          type: 'boolean',
          description: '显式 true 时透传 --headed',
        },
      },
      output: { schema: looseOutput, render: renderResult },
      timeoutMs: 30000,
      execute: safe(async (args) => {
        const ref = String(args.ref ?? '').trim();
        const text = args.text == null ? '' : String(args.text);
        if (!ref) return { ok: false, summary: 'ref 必填，形如 @sXXX:e8' };
        if (args.text == null || args.text === '') {
          return { ok: false, summary: 'text 必填' };
        }
        const argv = ['type', ref, text];
        pushHeaded(argv, args.headed);
        return runCli(argv, { timeoutMs: 30000, cliPath: cliPath(), config: cfg });
      }),
    }),
  );

  register(
    defineTool({
      name: 'ad_press',
      description: '发送按键组合，例如 escape、return、ctrl+c、shift+tab。',
      parameters: {
        keys: { type: 'string', required: true, description: '按键组合，如 escape / ctrl+c' },
        headed: {
          type: 'boolean',
          description: '显式 true 时透传 --headed',
        },
      },
      output: { schema: looseOutput, render: renderResult },
      timeoutMs: 30000,
      execute: safe(async (args) => {
        const keys = String(args.keys ?? '').trim();
        if (!keys) return { ok: false, summary: 'keys 必填，例如 escape 或 ctrl+c' };
        const argv = ['press', keys];
        pushHeaded(argv, args.headed);
        return runCli(argv, { timeoutMs: 30000, cliPath: cliPath(), config: cfg });
      }),
    }),
  );

  register(
    defineTool({
      name: 'ad_launch',
      description: '启动应用（应用名或可执行名）。activate=true 时等待窗口出现并前置。',
      parameters: {
        app: { type: 'string', required: true, description: '应用名，例如 notepad / Weixin.exe' },
        activate: {
          type: 'boolean',
          description: '为 true 时加 --activate，等待窗口并前置',
        },
        headed: {
          type: 'boolean',
          description: '显式 true 时透传 --headed',
        },
      },
      output: { schema: looseOutput, render: renderResult },
      timeoutMs: 60000,
      execute: safe(async (args) => {
        const app = String(args.app ?? '').trim();
        if (!app) return { ok: false, summary: 'app 必填' };
        const argv = ['launch', app];
        if (args.activate === true) argv.push('--activate');
        pushHeaded(argv, args.headed);
        return runCli(argv, { timeoutMs: 60000, cliPath: cliPath(), config: cfg });
      }),
    }),
  );

  register(
    defineTool({
      name: 'ad_close_app',
      description: '优雅关闭应用（close-app）。按应用名匹配。',
      parameters: {
        app: { type: 'string', required: true, description: '应用名，例如 notepad / Weixin.exe' },
        headed: {
          type: 'boolean',
          description: '显式 true 时透传 --headed',
        },
      },
      output: { schema: looseOutput, render: renderResult },
      timeoutMs: 30000,
      execute: safe(async (args) => {
        const app = String(args.app ?? '').trim();
        if (!app) return { ok: false, summary: 'app 必填' };
        const argv = ['close-app', app];
        pushHeaded(argv, args.headed);
        return runCli(argv, { timeoutMs: 30000, cliPath: cliPath(), config: cfg });
      }),
    }),
  );
}
