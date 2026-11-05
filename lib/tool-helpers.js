/**
 * 工具层共用：渲染、安全包装、注册辅助。
 */

/** 人读 summary + 完整 JSON。 */
export function renderResult(_args, value) {
  const head = typeof value?.summary === 'string' ? value.summary : '';
  const body = JSON.stringify(value, null, 2);
  return [{ type: 'text', text: head ? `${head}\n\n${body}` : body }];
}

/**
 * ad_snapshot 专用：只打摘要，避免把整棵 tree 塞进对话上下文。
 * 完整 tree 仍在工具结果的 data 字段里，由宿主按需取用。
 */
export function renderSnapshotSummary(_args, value) {
  const head = typeof value?.summary === 'string' ? value.summary : '';
  return [{ type: 'text', text: head || JSON.stringify({ ok: value?.ok }) }];
}

/** 输出 schema 只强制 ok/summary。 */
export const looseOutput = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean', required: true },
    summary: { type: 'string', required: true },
  },
};

/** 异常 → ok:false，避免打穿宿主。 */
export function safe(execute) {
  return async (args, ctx) => {
    try {
      return await execute(args, ctx);
    } catch (err) {
      const msg = err?.message ?? String(err);
      return {
        ok: false,
        summary: `工具执行失败：${msg}。请确认已安装 agent-desktop（npm i -g agent-desktop），或检查插件配置 cliPath。`,
      };
    }
  };
}

/** register + effect 清理。 */
export function makeRegister(ctx) {
  return (tool) => {
    const dispose = ctx.tools.register(tool);
    ctx.effect?.(() => dispose);
  };
}

/** 透传 headed：仅当调用方显式传 true 时加 --headed。 */
export function pushHeaded(argv, headed) {
  if (headed === true) argv.push('--headed');
}

/**
 * 从 accessibility tree 里按 DFS 收集有名字的元素（带 ref）。
 * @param {object} node
 * @param {Array<{role?:string,name:string,refId?:string}>} out
 */
export function collectNamedElements(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  const name = typeof node.name === 'string' ? node.name.trim() : '';
  if (name) {
    out.push({
      role: node.role ?? null,
      name,
      refId: node.ref_id ?? node.refId ?? null,
    });
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectNamedElements(child, out);
  }
  return out;
}
