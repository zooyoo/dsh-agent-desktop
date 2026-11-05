/**
 * agent-desktop CLI：定位、执行、解析 JSON 信封。
 *
 * 查找顺序（命中即用）：
 *   1. 插件配置 config.cliPath
 *   2. 环境变量 AGENT_DESKTOP_CLI
 *   3. 常见安装位置（Windows %APPDATA%\npm\agent-desktop.cmd 等）
 *   4. PATH 中的 agent-desktop.cmd / agent-desktop
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export const CLI_NOT_FOUND_SUMMARY =
  '未找到 agent-desktop CLI，请先 npm i -g agent-desktop，或在插件配置里指定 cliPath';

const REF_HINT = 'ref 属于快照，请重新 ad_snapshot 后再操作';

/** 常见 accessibility role；query 命中时走 --role，否则走 --text。 */
const KNOWN_ROLES = new Set([
  'button',
  'textfield',
  'edit',
  'checkbox',
  'switch',
  'radio',
  'combobox',
  'list',
  'listitem',
  'menu',
  'menuitem',
  'menubar',
  'tab',
  'tabitem',
  'tree',
  'treeitem',
  'window',
  'group',
  'link',
  'slider',
  'spinner',
  'progressbar',
  'scrollbar',
  'toolbar',
  'tooltip',
  'dialog',
  'alert',
  'image',
  'text',
  'document',
  'pane',
  'splitbutton',
  'header',
  'heading',
]);

/**
 * @param {object} [config]
 * @returns {string|null}
 */
export function resolveCliPath(config = {}) {
  const configured = trimPath(config.cliPath);
  if (configured && existsSync(configured)) return configured;

  const fromEnv = trimPath(process.env.AGENT_DESKTOP_CLI);
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  for (const candidate of commonInstallPaths()) {
    if (existsSync(candidate)) return candidate;
  }

  return findInPath();
}

function trimPath(v) {
  if (typeof v !== 'string') return '';
  return v.trim().replace(/^["']|["']$/g, '');
}

function commonInstallPaths() {
  const out = [];
  if (process.platform === 'win32') {
    const appdata = process.env.APPDATA;
    if (appdata) out.push(join(appdata, 'npm', 'agent-desktop.cmd'));
    const local = process.env.LOCALAPPDATA;
    if (local) out.push(join(local, 'npm', 'agent-desktop.cmd'));
  } else {
    out.push('/usr/local/bin/agent-desktop', '/opt/homebrew/bin/agent-desktop');
  }
  return out;
}

/** 在 PATH 里找可执行文件；Windows 优先 .cmd，避免命中被策略拦截的 .ps1。 */
function findInPath() {
  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const names =
    process.platform === 'win32'
      ? ['agent-desktop.cmd', 'agent-desktop.exe', 'agent-desktop']
      : ['agent-desktop'];

  for (const dir of dirs) {
    for (const name of names) {
      const full = join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/**
 * 跑 CLI 并解析 JSON 信封。
 * @param {string[]} args
 * @param {{ timeoutMs?: number, cliPath?: string|null, config?: object }} [opts]
 * @returns {Promise<object>} 统一工具结果 { ok, command, cliVersion?, data?, error?, summary }
 */
export async function runCli(args, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30000;
  const cliPath = opts.cliPath ?? resolveCliPath(opts.config ?? {});

  if (!cliPath) {
    return {
      ok: false,
      command: args[0] ?? '',
      summary: CLI_NOT_FOUND_SUMMARY,
    };
  }

  const { stdout, stderr, error: spawnErr, timedOut } = await execCli(cliPath, args, timeoutMs);

  if (timedOut) {
    return {
      ok: false,
      command: args[0] ?? '',
      summary: 'CLI 超时，可能是目标窗口无响应',
      error: { code: 'TIMEOUT', message: `超过 ${timeoutMs}ms` },
    };
  }

  const envelope = parseEnvelope(stdout);
  if (!envelope) {
    const detail = [spawnErr?.message, stderr, stdout].filter(Boolean).join(' | ').slice(0, 400);
    return {
      ok: false,
      command: args[0] ?? '',
      summary: `CLI 输出无法解析为 JSON 信封：${detail || '(无输出)'}`,
      error: {
        code: 'PARSE_ERROR',
        message: spawnErr?.message ?? 'invalid JSON',
      },
    };
  }

  return envelopeToResult(envelope, args[0] ?? '');
}

function execCli(cliPath, args, timeoutMs) {
  return new Promise((resolve) => {
    // Windows 上 .cmd 不能直接 execFile（EINVAL），也不能 shell:true（DEP0190）。
    // 走 cmd.exe /d /s /c，参数原样追加，避免命中被策略拦截的 .ps1。
    let file = cliPath;
    let argv = args;
    if (process.platform === 'win32' && /\.cmd$/i.test(cliPath)) {
      file = process.env.ComSpec || 'cmd.exe';
      argv = ['/d', '/s', '/c', cliPath, ...args];
    }

    execFile(
      file,
      argv,
      {
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const timedOut =
          Boolean(error) &&
          (error.killed === true ||
            error.code === 'ETIMEDOUT' ||
            /ETIMEDOUT|timed out/i.test(String(error.message ?? '')));
        resolve({
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          error,
          timedOut,
        });
      },
    );
  });
}

/** 从 stdout 里抽出第一段 JSON 对象（CLI 偶发在 JSON 前后打日志）。 */
function parseEnvelope(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return null;

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && 'ok' in obj) return obj;
    } catch {
      /* try next */
    }
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      if (obj && typeof obj === 'object' && 'ok' in obj) return obj;
    } catch {
      return null;
    }
  }
  return null;
}

function envelopeToResult(envelope, fallbackCommand) {
  const command = envelope.command ?? fallbackCommand;
  const cliVersion = envelope.version;

  if (envelope.ok) {
    return {
      ok: true,
      command,
      cliVersion,
      data: envelope.data,
      summary: summarizeOk(command, envelope.data),
    };
  }

  const err = envelope.error ?? {};
  const code = err.code ?? 'ERROR';
  const message = err.message ?? '未知错误';
  const suggestion = err.suggestion ? `；建议：${err.suggestion}` : '';
  let summary = `${code}: ${message}${suggestion}`;

  if (code === 'STALE_REF' || code === 'WINDOW_NOT_FOUND') {
    summary += `。${REF_HINT}`;
  }

  return {
    ok: false,
    command,
    cliVersion,
    error: err,
    summary,
  };
}

function summarizeOk(command, data) {
  if (command === 'list-windows' && Array.isArray(data)) {
    return `共 ${data.length} 个窗口`;
  }
  if (command === 'snapshot' && data && typeof data === 'object') {
    const id = data.snapshot_id ?? data.snapshotId ?? '';
    const n = data.ref_count ?? data.refCount ?? 0;
    return `snapshotId=${id} refCount=${n}`;
  }
  if (command === 'find' && data && typeof data === 'object') {
    const n = Array.isArray(data.matches)
      ? data.matches.length
      : Array.isArray(data)
        ? data.length
        : data.total_matches ?? 0;
    return `找到 ${n} 个匹配`;
  }
  if (command === 'status' && data && typeof data === 'object') {
    return `platform=${data.platform ?? '?'} version=${data.version ?? '?'}`;
  }
  return `${command} 成功`;
}

/**
 * 把 find 的 query 映射成 CLI 参数：已知 role → --role，否则 --text（覆盖 name 子串）。
 * @param {string} query
 * @returns {string[]}
 */
export function queryToFindArgs(query) {
  const q = String(query ?? '').trim();
  if (!q) return [];
  if (KNOWN_ROLES.has(q.toLowerCase())) {
    return ['--role', q.toLowerCase()];
  }
  return ['--text', q];
}

/**
 * 规范化 find 匹配列表为 [{role, name, refId}]。
 * @param {unknown} data
 * @returns {Array<{role:*, name:*, refId:*}>}
 */
export function normalizeFindMatches(data) {
  const raw = Array.isArray(data)
    ? data
    : Array.isArray(data?.matches)
      ? data.matches
      : [];
  return raw.map((m) => ({
    role: m?.role ?? null,
    name: m?.name ?? null,
    refId: m?.ref_id ?? m?.refId ?? null,
  }));
}
