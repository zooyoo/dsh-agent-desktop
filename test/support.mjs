/** 自检与解包验收共用同一套插件入口和工具清单检查。 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const EXPECTED_TOOLS = [
  'ad_click', 'ad_close_app', 'ad_find', 'ad_launch', 'ad_list_windows',
  'ad_press', 'ad_snapshot', 'ad_status', 'ad_type',
];

const install = process.env.DSH_INSTALL_DIR;
const anchor = install && join(install, 'package.json');
// 普通 node 不能直接访问 Desktop 的 app.asar。宿主自检使用 Desktop 自带的运行时。
const host = anchor && existsSync(anchor) ? createRequire(anchor) : null;
const boot = host?.('@deepseek-ai/dsh-app-boot');
const sdk = boot?.getDshRuntimeVersion() ?? 'stub';

// 无 DSH 时只替代两个宿主导出，参数检查由下方的断言完成。
const fallback = {
  '@deepseek-ai/dsh-tools': 'export const defineTool = options => options',
  '@deepseek-ai/schemastery': `export default {
    object: fields => ({ fields }), string: () => ({ description: () => ({ type: 'string' }) })
  }`,
};

async function loadPlugin(root, pkg) {
  const urls = new Map();
  for (const [name, source] of Object.entries(fallback)) {
    assert.ok(pkg.peerDependencies?.[name], `缺少宿主 peer ${name}`);
    urls.set(name, host ? pathToFileURL(host.resolve(name)).href : `data:text/javascript,${encodeURIComponent(source)}`);
  }
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const url = urls.get(specifier);
      return url ? { url, shortCircuit: true } : next(specifier, context);
    },
  });
  try {
    return await import(pathToFileURL(join(root, pkg.main)).href);
  } finally {
    hook.deregister();
  }
}

/** 使用真实的 Cordis 和 DSH 工具服务，只替代无关的提示词消费者。 */
async function mount(plugin) {
  const { Context } = host('@deepseek-ai/cordis');
  const { ToolsService } = host('@deepseek-ai/dsh-tools');
  const { NativeToolRegistry } = host('@deepseek-ai/dsh-tools/pipeline');
  const ctx = new Context();
  const registry = new NativeToolRegistry();
  const layers = [];
  async function add(mod) {
    const layer = ctx.plugin(mod);
    layers.push(layer);
    await layer;
  }
  try {
    await add({ name: 'prompt', apply(c) { c.provide('systemPrompt', { tools() {} }); } });
    await add(ToolsService);
    await add({ name: 'root', inject: ['tools'], apply(c) { c.tools.setRoot(registry); } });
    await add(plugin);
    const tools = new Map(registry.getAll().map((tool) => [tool.name, tool]));
    await layers.pop().dispose();
    assert.equal(registry.getAll().length, 0, '卸载后仍有工具注册');
    return tools;
  } finally {
    for (const layer of layers.reverse()) await layer.dispose();
  }
}

export function captureTools() {
  const tools = new Map();
  const ctx = { tools: { register(tool) {
    assert.ok(!tools.has(tool.name), `重复注册 ${tool.name}`);
    tools.set(tool.name, tool);
    return () => tools.delete(tool.name);
  } } };
  return { ctx, tools };
}

export async function verifyPlugin(root = ROOT) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-agent-desktop');
  assert.equal(pkg.exports['.'], `./${pkg.main}`);
  assert.ok(pkg.engines?.dsh, '缺少 DSH 兼容范围');
  const patch = join(root, pkg.dsh.bundle.patch);
  assert.ok(existsSync(patch));
  if (boot) {
    assert.equal(boot.evaluatePluginCompatibility(pkg), undefined);
    for (const version of ['0.2.1-rc.1', '0.2.2', '0.3.0-rc.1', '0.3.0']) {
      assert.equal(boot.evaluatePluginCompatibility(pkg, {}, version), undefined, `版本声明排除了 ${version}`);
    }
    assert.deepEqual(boot.loadOverlayPatches('dsh', patch), [{ insert: [{ id: pkg.name, name: pkg.name }] }]);
  }
  const plugin = await loadPlugin(root, pkg);
  assert.equal(plugin.name, pkg.name);
  assert.deepEqual(plugin.inject, ['tools']);
  assert.ok(plugin.Config);
  let tools;
  if (host) {
    assert.deepEqual(plugin.Config({}), {});
    assert.equal(plugin.Config({ cliPath: process.execPath }).cliPath, process.execPath);
    tools = await mount(plugin);
  } else {
    assert.equal(plugin.Config.fields.cliPath?.type, 'string');
    const captured = captureTools();
    await plugin.apply(captured.ctx);
    tools = captured.tools;
  }
  assert.deepEqual([...tools.keys()].sort(), EXPECTED_TOOLS);
  for (const tool of tools.values()) {
    assert.ok(tool.description?.trim());
    assert.equal(typeof tool.execute, 'function');
    assert.equal(typeof tool.output.render, 'function');
    assert.equal(tool.output.schema.type, 'object');
    const fields = host ? tool.parameters.properties : tool.parameters;
    for (const field of Object.values(fields)) {
      assert.ok(['string', 'boolean', 'integer'].includes(field.type));
    }
  }
  return { tools, sdk };
}

export function assertOutput(tool, args, value) {
  assert.equal(typeof value.ok, 'boolean');
  assert.ok(value.summary?.trim());
  assert.equal(value.command, tool.name.slice(3).replaceAll('_', '-'));
  if (host) {
    const { validateJsonSchemaValue } = host('@deepseek-ai/dsh-tools');
    assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value), []);
  } else {
    assert.deepEqual(JSON.parse(JSON.stringify(value)), value, '工具结果必须能无损转换为 JSON');
  }
  const [block] = tool.output.render(args, value);
  assert.equal(block.type, 'text');
  assert.ok(block.text.startsWith(value.summary.split('\n')[0]));
}
