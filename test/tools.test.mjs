import assert from 'node:assert/strict';
import test from 'node:test';
import { assertOutput, captureTools, verifyPlugin } from './support.mjs';
import { collectNamedElements } from '../lib/tool-helpers.js';

// 先通过宿主或替代导出加载入口，再复用同一份已加载的注册模块。
const verified = await verifyPlugin();
const { registerAllTools } = await import('../lib/register-tools.js');
const ref = '@sz4mbbrtkwiag:e1';
const windowId = '1234';

function fixture(data) {
  const { ctx, tools } = captureTools();
  const calls = [];
  const optionsLog = [];
  const config = { cliPath: 'test' };
  const signal = new AbortController().signal;
  registerAllTools(ctx, config, async (argv, options) => {
    calls.push(argv);
    optionsLog.push(options);
    if (data instanceof Error) throw data;
    return { ok: true, command: argv[0], data, summary: '完成' };
  });
  async function call(name, args = {}) {
    const tool = tools.get(`ad_${name}`);
    const index = calls.length;
    const result = await tool.execute(args, { signal });
    const options = optionsLog[index];
    if (options) {
      assert.equal(options.signal, signal);
      assert.equal(options.config, config);
      assert.ok(tool.timeoutMs > options.timeoutMs);
    }
    assertOutput(tool, args, result);
    return result;
  }
  return { call, calls, optionsLog };
}

test(`入口和九个工具通过 ${verified.sdk} 注册检查`, () => {
  assert.equal(verified.tools.size, 9);
});

test('状态和窗口信息使用实际数据，过滤参数保留空格', async () => {
  const status = await fixture({ platform: 'linux', version: '1.4.1', supported_surfaces: ['window'] }).call('status');
  assert.match(status.summary, /linux.*1\.4\.1.*surfaces=1/);
  const { call, calls } = fixture([{ id: '1', title: 'A', is_focused: true }]);
  const windows = await call('list_windows', { app: 'Test App' });
  assert.match(windows.summary, /focused/);
  assert.deepEqual(calls, [['list-windows', '--app=Test App']]);
});

test('快照保留完整数据和不完整标志，文本视图只显示前 20 项', async () => {
  const children = Array.from({ length: 21 }, (_, i) => ({ name: `控件-${i}`, ref_id: ref }));
  const tree = { children };
  const { call, calls } = fixture({ snapshot_id: 's1', ref_count: 21, complete: false, tree });
  const result = await call('snapshot', { surface: 'taskbar' });
  assert.deepEqual(calls[0], ['snapshot', '--surface=taskbar', '-i', '--compact', '--max-depth=6']);
  assert.equal(result.snapshotId, 's1');
  assert.equal(result.data.refCount, 21);
  assert.deepEqual(result.data.tree, tree);
  assert.equal(result.data.complete, false);
  const rendered = verified.tools.get('ad_snapshot').output.render({}, result)[0].text;
  assert.match(rendered, /不完整[\s\S]*控件-19/);
  assert.doesNotMatch(rendered, /控件-20/);
  await call('snapshot', { windowId, interactiveOnly: false, compact: false, maxDepth: 0 });
  assert.deepEqual(calls[1], ['snapshot', '--window-id=1234', '--max-depth=0']);
});

test('深层匿名容器不会导致递归溢出，达到摘要上限后停止遍历', () => {
  let root = { name: '最后一项', get children() { throw new Error('多余遍历'); } };
  for (let i = 0; i < 20000; i++) root = { children: [root] };
  assert.equal(collectNamedElements(root, 1)[0].name, '最后一项');
});

test('查找可明确指定文本或角色，保留截断标志和快照引用', async () => {
  const { call, calls } = fixture({ snapshot_id: 's1', total_matches: 2, matches: [{ role: 'button', name: '按', ref_id: ref }] });
  const result = await call('find', { windowId, query: 'Button' });
  assert.equal(result.totalMatches, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.snapshotId, 's1');
  assert.deepEqual(result.data, [{ role: 'button', name: '按', refId: ref }]);
  assert.match(result.summary, /不完整/);
  await call('find', { windowId, query: 'Button', by: ' text ' });
  await call('find', { windowId, query: 'custom', by: 'role' });
  await call('find', { windowId, query: '--headed' });
  assert.deepEqual(calls.map((args) => args.at(-1)), ['--role=button', '--text=Button', '--role=custom', '--text=--headed']);
});

test('五个动作不自动请求前台，不把正文放进命令行', async () => {
  const { call, calls, optionsLog } = fixture({});
  await call('click', { ref });
  const text = ' --headed 中文 & % "\n';
  await call('type', { ref, text });
  assert.equal(optionsLog[1].stdin, text);
  await call('press', { keys: 'ctrl+c' });
  await call('launch', { app: 'My App', activate: true, headed: true });
  await call('close_app', { app: '--force' });
  assert.deepEqual(calls, [
    ['click', ref], ['type', ref, '--stdin'], ['press', '--', 'ctrl+c'],
    ['launch', '--headed', '--activate', '--', 'My App'], ['close-app', '--', '--force'],
  ]);
});

test('不合格引用、空参数、超限文本和非法范围在调用前拒绝', async () => {
  const { call, calls } = fixture({});
  for (const [name, args] of [
    ['click', { ref: '@invalid' }], ['type', { ref, text: '' }], ['type', { ref, text: '你'.repeat(3334) }],
    ['snapshot', { maxDepth: -1 }], ['snapshot', { maxDepth: 256 }], ['press', { keys: '  ' }],
    ['find', { windowId, query: ' ' }], ['find', { windowId, query: 'x', by: 'name' }],
    ['launch', { app: 'a\0b' }], ['close_app', { app: ' ' }],
  ]) assert.equal((await call(name, args)).error.code, 'INVALID_ARGS');
  assert.equal(calls.length, 0);
});

test('格式损坏不能伪装成零结果，动作异常不重复执行', async () => {
  const { call } = fixture({});
  for (const name of ['status', 'list_windows', 'snapshot', 'find']) {
    const args = name === 'find' ? { windowId, query: 'test' } : {};
    assert.equal((await call(name, args)).error.code, 'PARSE_ERROR');
  }
  const broken = fixture(new Error('出错'));
  assert.equal((await broken.call('click', { ref })).error.code, 'TOOL_ERROR');
  assert.equal(broken.calls.length, 1);
});
