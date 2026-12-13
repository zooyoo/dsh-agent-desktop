/** 定位并直接执行 agent-desktop，解析 CLI 的 JSON 信封。 */
import { execFile } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

export const CLI_NOT_FOUND_SUMMARY =
  '未找到 agent-desktop CLI，请先 npm i -g agent-desktop，或在插件配置里指定 cliPath';

const REF_HINT = 'ref 属于快照，请重新 ad_snapshot 后再操作';
const WINDOWS = process.platform === 'win32';

function trimPath(value) {
  return typeof value === 'string' ? value.trim().replace(/^(["'])(.*)\1$/, '$2') : '';
}

function executable(path) {
  if (!isAbsolute(path)) return null;
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    if (WINDOWS) {
      if (/\.exe$/i.test(path)) return path;
      // npm 的全局和项目内 .cmd 都以 %~dp0 指向原生程序。直接调用它，
      // 让引号、&、% 等按普通参数传递，并让取消信号到达实际的 CLI。
      if (!/\.cmd$/i.test(path) || stat.size > 8192) return null;
      const shim = readFileSync(path, 'utf8');
      const target = shim.match(/^"%~dp0[\\/]([^"%\r\n]*agent-desktop-win32-(?:x64|arm64)\.exe)"\s+%\*\s*$/im);
      return target ? executable(resolve(dirname(path), target[1])) : null;
    }
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
}

/** 明确指定的路径无效时停止，避免误用另一份 CLI 操作桌面。 */
export function resolveCliPath(config = {}) {
  const explicit = trimPath(config.cliPath) || trimPath(process.env.AGENT_DESKTOP_CLI);
  if (explicit) return executable(explicit);

  const dirs = WINDOWS
    ? [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean).map((dir) => join(dir, 'npm'))
    : ['/usr/local/bin', '/opt/homebrew/bin'];
  dirs.push(...(process.env.PATH ?? '').split(delimiter).map(trimPath));
  const names = WINDOWS ? ['agent-desktop.exe', 'agent-desktop.cmd'] : ['agent-desktop'];
  for (const dir of new Set(dirs)) {
    if (!isAbsolute(dir)) continue;
    for (const name of names) {
      const file = executable(join(dir, name));
      if (file) return file;
    }
  }
  return null;
}

function failure(command, code, summary) {
  return { ok: false, command, error: { code, message: summary }, summary };
}

/** 一次调用对应一个子进程，不自动重试可能已经生效的操作。 */
export async function runCli(args, { config, cliPath, timeoutMs = 30000, signal, stdin } = {}) {
  const command = args[0] ?? '';
  const aborted = () => failure(command, 'ABORTED', '调用已取消，请先核对桌面状态');
  if (signal?.aborted) return aborted();
  const file = cliPath === undefined ? resolveCliPath(config) : cliPath;
  if (!file) {
    const explicit = trimPath(config?.cliPath) || trimPath(process.env.AGENT_DESKTOP_CLI);
    return failure(command, 'CLI_NOT_FOUND', explicit
      ? '请检查 cliPath 或 AGENT_DESKTOP_CLI，需指定可执行文件的绝对路径。Windows 支持 .exe 或官方 npm .cmd。'
      : CLI_NOT_FOUND_SUMMARY);
  }

  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const { error, stdout, inputError } = await new Promise((done) => {
    let inputError;
    const child = execFile(file, args, {
      signal: stop,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    }, (error, stdout) => done({ error, stdout, inputError }));
    // CLI 可能在读取输入前因参数错误退出，此时优先保留它的错误信封。
    child.stdin?.on('error', (err) => { inputError = err; });
    child.stdin?.end(stdin);
  });

  if (signal?.aborted) return aborted();
  if (deadline.aborted) {
    return failure(command, 'TIMEOUT', `CLI 超时，可能是目标窗口无响应（${timeoutMs} ms），请先核对桌面状态`);
  }
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return failure(command, 'OUTPUT_LIMIT', 'CLI 输出超过 32 MiB，请缩小观察范围');
  }
  if (error && typeof error.code === 'string') {
    return failure(command, 'SPAWN_ERROR', `无法执行 agent-desktop（${error.code}），请检查路径和执行权限`);
  }

  // CLI 在业务失败时同时返回非零退出码和结构化的恢复建议。
  const envelope = parseEnvelope(stdout);
  if (envelope?.command && envelope.command !== command) {
    return failure(command, 'PARSE_ERROR', 'CLI 输出的命令与请求不符');
  }
  if (envelope?.ok === false) return envelopeToResult(envelope, command);
  if (error || inputError) {
    return failure(command, 'EXEC_ERROR', `CLI 执行异常（${error?.signal ?? error?.code ?? inputError?.code}），请先核对桌面状态`);
  }
  if (!envelope || !Object.hasOwn(envelope, 'data')) {
    return failure(command, 'PARSE_ERROR', 'CLI 输出无法解析为有效 JSON 信封，请检查 CLI 版本');
  }
  return envelopeToResult(envelope, command);
}

/** 正常输出只解析一次，同时兼容多行 JSON 和单独成行的日志。 */
export function parseEnvelope(stdout) {
  const text = stdout?.trim();
  if (!text) return null;
  function parse(candidate) {
    try {
      const value = JSON.parse(candidate);
      return typeof value?.ok === 'boolean' ? value : null;
    } catch {
      return undefined;
    }
  }
  // 只接收完整对象，避免把数组或多条互相矛盾的结果误报为一次成功。
  const whole = parse(text);
  if (whole !== undefined || !text.includes('\n')) return whole ?? null;
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trimStart().startsWith('{'));
  const end = lines.findLastIndex((line) => line.trimEnd().endsWith('}'));
  if (start < 0 || end < start) return null;
  if (start !== 0 || end !== lines.length - 1) {
    const embedded = parse(lines.slice(start, end + 1).join('\n'));
    if (embedded !== undefined) return embedded;
  }
  let envelope = null;
  for (const line of lines) {
    if (!line.trimStart().startsWith('{') || !line.trimEnd().endsWith('}')) continue;
    const result = parse(line);
    if (result) {
      if (envelope) return null;
      envelope = result;
    }
  }
  return envelope;
}

function envelopeToResult(envelope, command) {
  const result = { ok: envelope.ok, command };
  // 信封的 version 是协议版本。程序版本由 status 单独报告。
  if (envelope.version != null) result.protocolVersion = envelope.version;
  if (envelope.ok) {
    if (command === 'status' && envelope.data?.version) result.cliVersion = envelope.data.version;
    return { ...result, data: envelope.data, summary: `${command} 成功` };
  }
  const error = envelope.error ?? {};
  const code = error.code ?? 'ERROR';
  let summary = `${code}: ${error.message ?? '未知错误'}`;
  if (error.suggestion) summary += `。建议 ${error.suggestion}`;
  if (code === 'WINDOW_NOT_FOUND') summary += '。请用 ad_list_windows 确认窗口';
  if (['STALE_REF', 'WINDOW_NOT_FOUND', 'SNAPSHOT_NOT_FOUND'].includes(code)) {
    summary += `。${REF_HINT}`;
  }
  return { ...result, error, summary };
}
