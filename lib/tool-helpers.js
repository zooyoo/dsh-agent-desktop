/** 工具共享的输出约束、摘要和错误处理。 */
export const outputSchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean', required: true },
    command: { type: 'string', required: true },
    summary: { type: 'string', required: true },
  },
};

export function renderResult(_args, { summary, ...result }) {
  // 窗口和匹配项在 JSON 中已有完整列表，文本视图只保留统计与提示。
  const list = result.ok && (result.command === 'list-windows' || result.command === 'find');
  const head = list ? summary.split('\n· ', 1)[0] : summary;
  return [{ type: 'text', text: `${head}\n${JSON.stringify(result)}` }];
}

export function renderSnapshotSummary(args, value) {
  if (!value.ok) return renderResult(args, value);
  return [{ type: 'text', text: value.summary }];
}

export function invalid(command, message, code = 'INVALID_ARGS') {
  return { ok: false, command, summary: message, error: { code, message } };
}

export function safe(command, execute) {
  return async (args = {}, ctx = {}) => {
    try {
      return await execute(args, ctx);
    } catch (err) {
      return invalid(command, `工具执行失败，${err?.message ?? String(err)}`, 'TOOL_ERROR');
    }
  };
}

/** 仅用于摘要，保留结构化结果里的原始名称。 */
function label(name) {
  const text = String(name ?? '').trim().replace(/[\r\n]+/g, ' ');
  return text.length > 160 ? `${text.slice(0, 160).toWellFormed()}…` : text;
}

function elementLine({ role, name, refId }) {
  return `· [${role ?? '?'}] ${label(name)}${refId ? `  ${refId}` : ''}`;
}

function element(node) {
  return { role: node.role ?? null, name: node.name ?? null, refId: node.ref_id ?? node.refId ?? null };
}

/** 迭代深度优先遍历。找到足够多的元素后不再访问剩余子树。 */
export function collectNamedElements(root, limit = 20) {
  const result = [];
  const stack = [root];
  while (stack.length && result.length < limit) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (typeof node.name === 'string' && node.name.trim()) {
      result.push(element(node));
      if (result.length === limit) break;
    }
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
  }
  return result;
}

function malformed(command) {
  return invalid(command, `CLI 返回的 ${command} 数据格式异常，请检查 CLI 版本`, 'PARSE_ERROR');
}

export function statusResult(result) {
  const { data } = result;
  if (!data?.platform) return malformed(result.command);
  const surfaces = data.supported_surfaces?.length ?? '?';
  return { ...result, summary: `platform=${data.platform} version=${data.version ?? '?'} surfaces=${surfaces}` };
}

export function windowsResult(result) {
  const windows = result.data;
  if (!Array.isArray(windows) || windows.some((w) => w?.id == null)) return malformed(result.command);
  const lines = [`共 ${windows.length} 个窗口`];
  for (const w of windows.slice(0, 15)) {
    lines.push(`· ${w.id}  ${w.app_name ?? '?'}  「${label(w.title)}」${w.is_focused ? ' [focused]' : ''}`);
  }
  if (windows.length > 15) lines.push(`…另有 ${windows.length - 15} 个`);
  return { ...result, summary: lines.join('\n') };
}

export function snapshotResult(result) {
  const raw = result.data;
  const snapshotId = raw?.snapshot_id ?? raw?.snapshotId;
  const refCount = raw?.ref_count ?? raw?.refCount;
  const tree = raw?.tree;
  const validTree = tree === null ? refCount === 0 : typeof tree === 'object' && !Array.isArray(tree);
  if (typeof snapshotId !== 'string' || !snapshotId.trim() || !Number.isInteger(refCount) || refCount < 0 || !validTree) {
    return malformed(result.command);
  }
  const named = collectNamedElements(raw.tree);
  const lines = [`snapshotId=${snapshotId}`, `refCount=${refCount}`];
  if (raw.complete === false || raw.truncated) lines.push('快照不完整，未列出不代表不存在。');
  lines.push(`前 ${named.length} 个有名字的元素`, ...named.map(elementLine));
  if (refCount > named.length) lines.push('仅展示摘要，可用 ad_find 继续查找。');
  return {
    ...result, snapshotId, refCount,
    data: { ...raw, snapshotId, refCount },
    summary: lines.join('\n'),
  };
}

export function findResult(result) {
  const raw = result.data;
  const matches = Array.isArray(raw) ? raw : raw?.matches;
  if (!Array.isArray(matches) || matches.some((item) => !item || typeof item !== 'object')) {
    return malformed(result.command);
  }
  const data = matches.map(element);
  const totalMatches = raw.total_matches ?? raw.totalMatches ?? data.length;
  if (!Number.isInteger(totalMatches) || totalMatches < data.length) return malformed(result.command);
  const truncated = Boolean(raw.truncated || totalMatches > data.length);
  const lines = [`找到 ${totalMatches} 个匹配`];
  if (truncated || raw.complete === false) lines.push(`结果不完整，返回 ${data.length} 个，请缩小搜索范围。`);
  lines.push(...data.slice(0, 20).map(elementLine));
  const snapshotId = raw.snapshot_id ?? raw.snapshotId;
  return {
    ...result, data, totalMatches, truncated,
    ...(snapshotId != null && { snapshotId }),
    ...(raw.complete != null && { complete: raw.complete }),
    summary: lines.join('\n'),
  };
}
