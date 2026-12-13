/** 使用真实 CLI 做只读自检，日志只保留统计信息。 */
import assert from 'node:assert/strict';
import { resolveCliPath } from '../lib/cli.js';
import { assertOutput, verifyPlugin } from './support.mjs';

async function main() {
  const { tools, sdk } = await verifyPlugin();
  console.log(`DSH SDK=${sdk}，注册工具 ${tools.size} 个`);
  async function call(name, args = {}, ok = true) {
    const tool = tools.get(name);
    const result = await tool.execute(args, { signal: new AbortController().signal });
    assertOutput(tool, args, result);
    assert.equal(result.ok, ok, `${name} ${result.error?.code ?? '结果不符合预期'}`);
    return result;
  }

  const badClick = await call('ad_click', { ref: '@invalid' }, false);
  assert.equal(badClick.error.code, 'INVALID_ARGS');
  if (!resolveCliPath()) {
    assert.ok(!process.env.AGENT_DESKTOP_CLI?.trim(), 'AGENT_DESKTOP_CLI 已设置但路径无效');
    console.log('SKIP 未找到 agent-desktop，已验证工具注册和参数校验');
    return;
  }

  const status = await call('ad_status');
  const expected = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
  assert.equal(status.data.platform, expected);
  assert.equal(status.cliVersion, status.data.version);
  console.log(status.summary);

  const windows = await call('ad_list_windows');
  console.log(`可见窗口 ${windows.data.length} 个`);
  if (windows.data.length) assert.ok(windows.data[0].id && windows.data[0].app_name);

  if (process.platform === 'win32' && status.data.supported_surfaces?.includes('taskbar')) {
    const snapshot = await call('ad_snapshot', { surface: 'taskbar' });
    assert.ok(snapshot.snapshotId && snapshot.refCount > 0);
    assert.ok(snapshot.data.tree);
    console.log(`任务栏快照包含 ${snapshot.refCount} 个引用`);
  }
  const badFind = await call('ad_find', { windowId: 'w-does-not-exist', query: 'test' }, false);
  assert.ok(['WINDOW_NOT_FOUND', 'INVALID_ARGS'].includes(badFind.error.code), badFind.error.code);
  console.log('只读自检通过');
}

await main();
