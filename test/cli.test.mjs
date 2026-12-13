import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseEnvelope, resolveCliPath, runCli } from '../lib/cli.js';

// 用当前 Node 进程的可执行文件模拟不同的退出方式，不访问桌面。
function subprocess(source, options) {
  return runCli(['-e', source], { cliPath: process.execPath, ...options });
}

test('显式路径优先，无效路径不静默回退', async (t) => {
  const previous = process.env.AGENT_DESKTOP_CLI;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_DESKTOP_CLI;
    else process.env.AGENT_DESKTOP_CLI = previous;
  });
  process.env.AGENT_DESKTOP_CLI = ` "${process.execPath}" `;
  assert.equal(resolveCliPath(), process.execPath);
  assert.equal(resolveCliPath({ cliPath: tmpdir() }), null);
  assert.equal(resolveCliPath({ cliPath: 'relative.exe' }), null);
  const missing = await runCli(['status'], { config: { cliPath: tmpdir() } });
  assert.equal(missing.error.code, 'CLI_NOT_FOUND');
  assert.match(missing.summary, /cliPath/);
});

test('Windows 从官方 npm 入口解析原生程序', { skip: process.platform !== 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ad test '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cliPath = join(dir, 'agent-desktop.cmd');
  for (const arch of ['x64', 'arm64']) {
    const name = `agent-desktop-win32-${arch}.exe`;
    writeFileSync(cliPath, `@ECHO off\r\n"%~dp0\\${name}" %*\r\n`);
    assert.equal(resolveCliPath({ cliPath }), null);
    writeFileSync(join(dir, name), '');
    assert.equal(resolveCliPath({ cliPath }), join(dir, name));
  }
  writeFileSync(cliPath, '@echo 自定义脚本');
  assert.equal(resolveCliPath({ cliPath }), null);
});

test('允许多行及独立日志，拒绝非布尔 ok 和损坏的信封', () => {
  const expected = { ok: true, data: { ok: false } };
  assert.deepEqual(parseEnvelope(`log\n${JSON.stringify(expected, null, 2)}\nend`), expected);
  assert.deepEqual(parseEnvelope(`{}\r\n${JSON.stringify(expected)}\r\n{log}`), expected);
  for (const bad of ['', 'log', '{}', '{"ok":"false"}', '{"ok":true', '[{"ok":true}]',
    '{"ok":true,"data":{}}\n{"ok":false,"error":{}}']) {
    assert.equal(parseEnvelope(bad), null);
  }
});

test('真实管道按字节保留特殊字符、首尾空白和换行', async () => {
  const stdin = '  --headed 中文 " % & | \\ \r\n第二行\n';
  const r = await subprocess(`
    const data = require('node:fs').readFileSync(0, 'utf8');
    console.log(JSON.stringify({ version: '2.7', ok: true, data }));
  `, { stdin });
  assert.equal(r.ok, true);
  assert.equal(r.data, stdin);
  assert.equal(r.protocolVersion, '2.7');
  assert.equal(r.cliVersion, undefined);
});

test('非零退出保留业务错误和恢复建议，不把异常退出当成功', async () => {
  for (const code of ['STALE_REF', 'WINDOW_NOT_FOUND', 'SNAPSHOT_NOT_FOUND']) {
    const error = { code, message: '不可用', suggestion: '刷新', disposition: { retry: 'unsafe' } };
    const result = await subprocess(`console.log(JSON.stringify(${JSON.stringify({ ok: false, error })})); process.exitCode=1`);
    assert.equal(result.ok, false);
    assert.deepEqual(result.error, error);
    assert.match(result.summary, /刷新.*ad_snapshot/);
  }
  const result = await subprocess(`console.log('{"ok":true,"data":{}}'); process.exitCode=1`);
  assert.equal(result.error.code, 'EXEC_ERROR');
});

test('启动失败、返回命令错误和无效输出分开报告，不回显输出原文', async () => {
  const missing = await runCli(['status'], { cliPath: join(tmpdir(), 'dsh-missing-agent-desktop-001.exe') });
  assert.equal(missing.error.code, 'SPAWN_ERROR');
  for (const line of ['raw-output', '{"ok":true}', '{"ok":true,"command":"other","data":[]}']) {
    const r = await subprocess(`console.log(${JSON.stringify(line)})`);
    assert.equal(r.error.code, 'PARSE_ERROR');
    assert.doesNotMatch(r.summary, /raw-output/);
  }
});

test('区分启动前取消、执行中取消和子进程超时', async () => {
  const early = await runCli(['status'], { signal: AbortSignal.abort(), cliPath: null });
  assert.equal(early.error.code, 'ABORTED');
  const waiting = 'setTimeout(() => {}, 5000)';
  const controller = new AbortController();
  const running = subprocess(waiting, { signal: controller.signal });
  controller.abort();
  assert.equal((await running).error.code, 'ABORTED');
  const timeout = await subprocess(waiting, { timeoutMs: 25 });
  assert.equal(timeout.error.code, 'TIMEOUT');
});
