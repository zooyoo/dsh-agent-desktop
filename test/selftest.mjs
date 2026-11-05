/**
 * 结构化自检：桩替代 @deepseek-ai/dsh-tools，真跑本机 agent-desktop CLI。
 * 无 CLI 时用例 2~6 打印 SKIP 并继续（不得 fail）。
 */
import { mkdir, cp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveCliPath } from '../lib/cli.js';

const TMP = join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'dsh-agent-desktop-selftest-' + Date.now());

const stubPackage = {
  name: '@deepseek-ai/dsh-tools',
  version: '0.0.0-stub',
  type: 'module',
  main: 'index.js',
  exports: { '.': './index.js' },
};

const stubSource = `
export function defineTool(options) {
  const need = ['name', 'description', 'parameters', 'output', 'execute'];
  for (const k of need) {
    if (options[k] === undefined) throw new Error('defineTool 缺少字段: ' + k);
  }
  if (typeof options.execute !== 'function') throw new Error('execute 必须是函数');
  if (!options.output || typeof options.output !== 'object') throw new Error('output 必须是对象');
  if (!('schema' in options.output)) throw new Error('output.schema 缺失');
  if (typeof options.output.render !== 'function') throw new Error('output.render 必须是函数');

  const spec = options.parameters ?? {};
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('parameters 必须是对象映射');
  }
  const ALLOWED = new Set(['string', 'number', 'integer', 'boolean', 'json']);
  for (const [k, v] of Object.entries(spec)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      throw new Error('参数 ' + k + ' 必须是值 schema 对象（现在拿到 ' + JSON.stringify(v) + '）');
    }
    if (typeof v.type !== 'string' || !ALLOWED.has(v.type)) {
      throw new Error('参数 ' + k + '.type 无效：' + JSON.stringify(v.type));
    }
    if ('required' in v && v.required !== true) {
      throw new Error('参数 ' + k + '.required 只能是 true 或省略');
    }
  }
  return { ...options, __stub: true };
}
`;

async function main() {
  await mkdir(join(TMP, 'node_modules/@deepseek-ai/dsh-tools'), { recursive: true });
  await cp(new URL('../lib', import.meta.url), join(TMP, 'lib'), { recursive: true });
  await writeFile(
    join(TMP, 'node_modules/@deepseek-ai/dsh-tools/package.json'),
    JSON.stringify(stubPackage, null, 2),
  );
  await writeFile(join(TMP, 'node_modules/@deepseek-ai/dsh-tools/index.js'), stubSource);
  await writeFile(
    join(TMP, 'package.json'),
    JSON.stringify({ name: 'dsh-agent-desktop-selftest', type: 'module' }, null, 2),
  );

  const mod = await import(pathToFileURL(join(TMP, 'lib/index.js')).href);

  const declared = new Set(Array.isArray(mod.inject) ? mod.inject : []);
  const tools = new Map();
  const services = {
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
  };

  const ctx = new Proxy(
    { effect() {} },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop in services) {
          if (!declared.has(prop)) {
            throw new Error(`cannot get property "${String(prop)}" without inject`);
          }
          return services[prop];
        }
        return undefined;
      },
    },
  );

  if (!declared.has('tools')) throw new Error("插件没有在 inject 里声明 'tools'");

  mod.apply(ctx, {});
  const names = [...tools.keys()].sort();
  console.log('导出的插件名:', mod.name);
  console.log('注册的工具:', names.join(', '));
  if (names.length !== 9) throw new Error(`工具数量不对，期望 9 个，实际 ${names.length}`);

  const expected = [
    'ad_click',
    'ad_close_app',
    'ad_find',
    'ad_launch',
    'ad_list_windows',
    'ad_press',
    'ad_snapshot',
    'ad_status',
    'ad_type',
  ];
  for (const n of expected) {
    if (!tools.has(n)) throw new Error(`缺少工具：${n}`);
  }

  const hasCli = Boolean(resolveCliPath({}));
  if (!hasCli) {
    console.log('\nSKIP 2~6（未找到 agent-desktop CLI）');
    await rm(TMP, { recursive: true, force: true });
    console.log('\n✅ 自检通过（仅注册校验）');
    return;
  }

  // 2) ad_status
  const status = await tools.get('ad_status').execute({}, {});
  console.log('\n[ad_status] ok=' + status.ok);
  console.log(String(status.summary).slice(0, 120));
  if (!status.ok) throw new Error('ad_status 失败：' + status.summary);
  if (status.data?.platform !== 'windows') {
    throw new Error(`期望 data.platform==='windows'，实际 ${status.data?.platform}`);
  }

  // 3) ad_list_windows
  const wins = await tools.get('ad_list_windows').execute({}, {});
  console.log('\n[ad_list_windows] ok=' + wins.ok);
  console.log(String(wins.summary).split('\n').slice(0, 3).join('\n'));
  if (!wins.ok) throw new Error('ad_list_windows 失败：' + wins.summary);
  if (!Array.isArray(wins.data) || wins.data.length < 1) {
    throw new Error('ad_list_windows 应至少返回 1 个窗口');
  }
  const w0 = wins.data[0];
  if (!w0.id || !w0.app_name) throw new Error('窗口缺 id/app_name');

  // 4) ad_snapshot taskbar
  const snap = await tools.get('ad_snapshot').execute({ surface: 'taskbar' }, {});
  console.log('\n[ad_snapshot taskbar] ok=' + snap.ok);
  console.log(String(snap.summary).split('\n').slice(0, 3).join('\n'));
  if (!snap.ok) throw new Error('ad_snapshot 失败：' + snap.summary);
  if (!(snap.refCount > 0)) throw new Error('refCount 应 > 0');
  if (!snap.snapshotId) throw new Error('snapshotId 为空');

  // 5) 负面：无效 ref
  const badClick = await tools.get('ad_click').execute({ ref: '@invalid' }, {});
  console.log('\n[ad_click @invalid] ok=' + badClick.ok);
  console.log(String(badClick.summary).slice(0, 160));
  if (badClick.ok !== false) throw new Error('无效 ref 应 ok:false');
  if (!String(badClick.summary || '').trim()) throw new Error('无效 ref 应有可读 summary');

  // 6) 负面：不存在的 windowId
  const badFind = await tools.get('ad_find').execute(
    { windowId: 'w-does-not-exist', query: 'test' },
    {},
  );
  console.log('\n[ad_find bad window] ok=' + badFind.ok);
  console.log(String(badFind.summary).slice(0, 160));
  if (badFind.ok !== false) throw new Error('不存在的 windowId 应 ok:false');

  await rm(TMP, { recursive: true, force: true });
  console.log('\n✅ 自检通过');
}

main().catch(async (err) => {
  console.error('\n❌ 自检失败:', err?.message ?? err);
  try {
    await rm(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  process.exit(1);
});
