/**
 * dsh-agent-desktop 发布脚本：校验 → 构建 → 打包产物冒烟 → 出清单。
 *
 * 用法：node tools/release.mjs
 * 任一校验失败 → 退出码 1，且不产出 manifest（tgz 也不会落到项目根）。
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NODE = process.execPath;
const PKG_NAME = 'dsh-agent-desktop';

/** SPEC §4 规定的工具名（顺序无关；共 9 个）。 */
const REQUIRED_TOOLS = new Set([
  'ad_status',
  'ad_list_windows',
  'ad_snapshot',
  'ad_find',
  'ad_click',
  'ad_type',
  'ad_press',
  'ad_launch',
  'ad_close_app',
]);

/** MAJOR.MINOR.PATCH only —— 拒绝 -rc / -final 等后缀。 */
const STRICT_SEMVER = /^\d+\.\d+\.\d+$/;

const PATH_LEAK = /[A-Za-z]:\\Users\\/;
const SECRET_LEAK = /sk-[A-Za-z0-9]{16,}/;

function fail(check, how) {
  console.error(`\n❌ 校验失败：${check}`);
  console.error(`   怎么修：${how}`);
  process.exit(1);
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function listLibJs(root = ROOT) {
  const libDir = join(root, 'lib');
  return readdirSync(libDir)
    .filter((f) => f.endsWith('.js'))
    .map((f) => join(libDir, f))
    .sort();
}

/** 递归列出目录下所有文件（相对 posix 风格路径）。 */
function listFilesRecursive(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, name.name);
    if (name.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(relative(base, full).split(sep).join('/'));
  }
  return out.sort();
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: process.env,
    ...opts,
  });
}

function loadPackage() {
  const pkgPath = join(ROOT, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    fail('无法读取 package.json', `确认 ${pkgPath} 是合法 JSON：${err.message}`);
  }
  return pkg;
}

function checkVersion(pkg) {
  const version = String(pkg.version ?? '');
  if (!STRICT_SEMVER.test(version)) {
    fail(
      `package.json.version「${version}」不是合法的 MAJOR.MINOR.PATCH`,
      '改成纯数字三段，例如 0.1.0；不要带 -rc1 / -final / -new 等后缀',
    );
  }
  const tgzName = `${PKG_NAME}-${version}.tgz`;
  return { version, tgzName };
}

function checkDependencies(pkg) {
  const deps = pkg.dependencies;
  if (deps && typeof deps === 'object' && Object.keys(deps).length > 0) {
    fail(
      `dependencies 非空：${Object.keys(deps).join(', ')}`,
      'SPEC 要求零运行时依赖；删掉 dependencies，只允许 Node 内置模块（peerDependencies 可保留）',
    );
  }
}

function checkSyntax() {
  const files = listLibJs();
  if (files.length === 0) {
    fail('lib/ 下没有 .js 文件', '确认实现代码在 lib/');
  }
  for (const file of files) {
    const r = run(NODE, ['--check', file]);
    if (r.status !== 0) {
      fail(
        `node --check 失败：${relative(ROOT, file)}`,
        `修复语法错误后重试。stderr:\n${r.stderr || r.stdout || '(无输出)'}`,
      );
    }
  }
  return files;
}

function checkSelftest() {
  const started = Date.now();
  const r = run(NODE, ['test/selftest.mjs']);
  const finishedAt = new Date().toISOString();
  const elapsedMs = Date.now() - started;
  const stdout = r.stdout ?? '';
  const stderr = r.stderr ?? '';

  if (r.status !== 0) {
    fail(
      'test/selftest.mjs 未通过',
      `修好自检后再发布。exit=${r.status}\n${stdout}\n${stderr}`,
    );
  }

  const m = stdout.match(/注册的工具:\s*(.+)/);
  if (!m) {
    fail(
      '自检 stdout 里找不到「注册的工具: …」行',
      '确认 selftest 仍打印该行，且脚本能解析到工具名列表',
    );
  }
  const toolNames = m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();

  return {
    toolNames,
    tests: {
      cmd: 'node test/selftest.mjs',
      passed: true,
      finishedAt,
    },
    elapsedMs,
  };
}

function checkToolNames(toolNames) {
  const got = new Set(toolNames);
  const missing = [...REQUIRED_TOOLS].filter((t) => !got.has(t));
  const extra = toolNames.filter((t) => !REQUIRED_TOOLS.has(t));
  if (missing.length || extra.length || got.size !== REQUIRED_TOOLS.size) {
    fail(
      `工具名集合与 SPEC §4 不一致：实际=[${toolNames.join(', ')}]`,
      `必须恰好是这 ${REQUIRED_TOOLS.size} 个（顺序无关）：${[...REQUIRED_TOOLS].sort().join(', ')}` +
        (missing.length ? `\n缺少：${missing.join(', ')}` : '') +
        (extra.length ? `\n多余：${extra.join(', ')}` : ''),
    );
  }
  return [...REQUIRED_TOOLS].sort();
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trimEnd();
  } catch (err) {
    const detail = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join('\n').trim();
    fail(
      `git ${args.join(' ')} 失败`,
      `确认本机已装 git 且仓库可读。详情：\n${detail || '(无输出)'}`,
    );
  }
}

/**
 * 闸门 7：Git 一致性——工作区干净，且 HEAD 已打 v<version> tag。
 * 无 .git 则 SKIP；ALLOW_UNTAGGED=1 只跳过 tag 检查。
 */
function checkGitConsistency(version) {
  if (!existsSync(join(ROOT, '.git'))) {
    console.log('○ [7/9] SKIP Git 一致性（无 .git，例如从 npm 包解压）');
    return;
  }

  const status = git(['status', '--porcelain']);
  if (status.trim() !== '') {
    const dirty = status
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    const shown = dirty.slice(0, 10);
    const more = dirty.length > 10 ? `\n  …另有 ${dirty.length - 10} 条` : '';
    fail(
      '工作区不干净（有未提交改动）',
      `先 commit 再发布。脏文件清单（最多 10 条）：\n${shown.map((l) => `  ${l}`).join('\n')}${more}`,
    );
  }

  if (process.env.ALLOW_UNTAGGED === '1') {
    console.log('○ [7/9] SKIP tag 检查（ALLOW_UNTAGGED=1）；工作区已干净');
    return;
  }

  const expected = `v${version}`;
  const tagsAtHead = git(['tag', '--points-at', 'HEAD'])
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (!tagsAtHead.includes(expected)) {
    fail(
      `HEAD 未打 tag ${expected}`,
      `先执行：git tag -a ${expected} -m "${PKG_NAME} ${version}"\n` +
        `当前 HEAD 上的 tag：${tagsAtHead.length ? tagsAtHead.join(', ') : '(无)'}`,
    );
  }
  console.log(`✓ [7/9] Git 一致性：工作区干净，HEAD 有 ${expected}`);
}

function scanLeaks() {
  const targets = [...listLibJs(), join(ROOT, 'README.md')].filter((p) => existsSync(p));

  const hits = [];
  for (const file of targets) {
    const text = readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (PATH_LEAK.test(line)) {
        hits.push({
          file: relative(ROOT, file),
          line: i + 1,
          kind: '本机绝对路径',
          sample: line.trim().slice(0, 120),
        });
      }
      if (SECRET_LEAK.test(line)) {
        hits.push({
          file: relative(ROOT, file),
          line: i + 1,
          kind: '疑似密钥',
          sample: line.trim().slice(0, 120),
        });
      }
    });
  }
  if (hits.length) {
    const detail = hits
      .map((h) => `  - ${h.file}:${h.line} [${h.kind}] ${h.sample}`)
      .join('\n');
    fail(
      `扫描到禁止内容（本机路径 / 疑似密钥）共 ${hits.length} 处`,
      `删掉或改掉以下命中后再发布：\n${detail}`,
    );
  }
}

function stagePackage() {
  const required = ['package.json', 'README.md', 'LICENSE', 'cordis.patch.yml', 'lib'];
  for (const name of required) {
    if (!existsSync(join(ROOT, name))) {
      fail(`缺少发布必需文件：${name}`, '补齐后再跑 release');
    }
  }

  const staging = mkdtempSync(join(tmpdir(), `${PKG_NAME}-release-`));
  const pkgDir = join(staging, 'package');
  mkdirSync(pkgDir, { recursive: true });

  for (const name of ['package.json', 'README.md', 'LICENSE', 'cordis.patch.yml']) {
    copyFileSync(join(ROOT, name), join(pkgDir, name));
  }
  cpSync(join(ROOT, 'lib'), join(pkgDir, 'lib'), { recursive: true });

  return { staging, pkgDir };
}

function buildTgz(tgzName, pkgDir, staging) {
  const tmpTgz = join(staging, tgzName);
  const r = run('tar', ['-czf', tmpTgz, '-C', staging, 'package']);
  if (r.status !== 0) {
    fail(
      'tar 打包失败',
      `确认系统有 tar（Windows 10+ 自带 bsdtar）。stderr:\n${r.stderr || r.stdout || '(无输出)'}`,
    );
  }

  const filesMeta = listFilesRecursive(pkgDir).map((relPath) => {
    const full = join(pkgDir, relPath);
    const st = statSync(full);
    return {
      path: relPath,
      bytes: st.size,
      sha256: sha256File(full),
    };
  });

  return {
    tmpTgz,
    tgzSha: sha256File(tmpTgz),
    tgzBytes: statSync(tmpTgz).size,
    filesMeta,
  };
}

async function verifyPackedArtifact(tmpTgz, pkg) {
  const extractDir = mkdtempSync(
    join(tmpdir(), `${PKG_NAME}-verify-${randomBytes(4).toString('hex')}-`),
  );
  try {
    const untar = run('tar', ['-xzf', tmpTgz, '-C', extractDir]);
    if (untar.status !== 0) {
      fail(
        '解压打包产物失败',
        `tar -xzf 退出 ${untar.status}。stderr:\n${untar.stderr || untar.stdout || '(无输出)'}`,
      );
    }

    const pkgRoot = join(extractDir, 'package');
    if (!existsSync(pkgRoot)) {
      fail('tgz 内缺少 package/ 前缀目录', '确认 tar 使用 -C staging package 打包');
    }

    const filesField = Array.isArray(pkg.files) ? pkg.files : [];
    for (const entry of filesField) {
      const target = join(pkgRoot, entry);
      if (!existsSync(target)) {
        fail(
          `打包产物缺少 package.json.files 条目：${entry}`,
          `检查 staging / files 白名单是否漏拷。解压目录：${pkgRoot}`,
        );
      }
    }

    const workspaceLib = listLibJs(ROOT).map((p) =>
      relative(join(ROOT, 'lib'), p).split(sep).join('/'),
    );
    for (const rel of workspaceLib) {
      const packed = join(pkgRoot, 'lib', rel);
      if (!existsSync(packed)) {
        fail(
          `打包产物缺少 lib 模块：lib/${rel}`,
          '确认 stagePackage 递归拷贝了整个 lib/；不要从 files 白名单里漏掉 lib',
        );
      }
    }

    const stubDir = join(pkgRoot, 'node_modules', '@deepseek-ai', 'dsh-tools');
    mkdirSync(stubDir, { recursive: true });
    writeFileSync(
      join(stubDir, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', main: 'index.js' }),
    );
    writeFileSync(
      join(stubDir, 'index.js'),
      'export function defineTool(options) { return { ...options, __stub: true }; }\n',
    );

    const entry = join(pkgRoot, 'lib', 'index.js');
    let mod;
    try {
      mod = await import(pathToFileURL(entry).href);
    } catch (err) {
      fail(
        '无法 import 打包产物的 lib/index.js',
        `用户安装后也会在这里炸。原因：${err?.message ?? err}`,
      );
    }

    if (typeof mod.name !== 'string' || mod.name.trim() === '') {
      fail('打包产物 export name 无效', 'lib/index.js 必须 export const name = 非空字符串');
    }
    if (!Array.isArray(mod.inject) || !mod.inject.includes('tools')) {
      fail(
        '打包产物 inject 缺少 tools',
        "必须 export const inject = ['tools']，否则 cordis 报 cannot get property \"tools\" without inject",
      );
    }
    if (typeof mod.apply !== 'function') {
      fail('打包产物缺少 apply 函数', 'lib/index.js 必须 export function apply(ctx, config)');
    }

    const registered = [];
    const ctx = {
      tools: {
        register(t) {
          registered.push(t);
          return () => {};
        },
      },
      effect(_fn) {},
    };
    try {
      await mod.apply(ctx, {});
    } catch (err) {
      fail(
        '打包产物 apply(ctx, {}) 抛错',
        `无服务/空配置也应能注册工具。错误：${err?.message ?? err}`,
      );
    }
    if (registered.length !== REQUIRED_TOOLS.size) {
      fail(
        `打包产物注册工具数 ${registered.length} ≠ ${REQUIRED_TOOLS.size}`,
        `检查 register-*.js 是否都打进包；实际：${registered.map((t) => t?.name).join(', ')}`,
      );
    }

    return { packedSmoke: true, toolCount: registered.length };
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

function writeManifest(version, tgzName, tgzSha, filesMeta, toolNames, tests, verify) {
  const dir = join(ROOT, 'release', version);
  mkdirSync(dir, { recursive: true });
  const specPath = join(ROOT, 'SPEC.md');
  if (!existsSync(specPath)) {
    fail('缺少 SPEC.md', 'SPEC 是 L1 基线，发布前必须存在');
  }

  const manifest = {
    name: PKG_NAME,
    version,
    builtAt: new Date().toISOString(),
    tgz: tgzName,
    sha256: tgzSha,
    files: filesMeta,
    spec: {
      path: 'SPEC.md',
      sha256: sha256File(specPath),
    },
    tests,
    toolNames,
    verify,
  };

  const out = join(dir, 'manifest.json');
  writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { manifestPath: out, manifest };
}

function pruneOldTgz(keepVersion) {
  const re = new RegExp(`^${PKG_NAME}-(\\d+\\.\\d+\\.\\d+)\\.tgz$`);
  const tgzFiles = readdirSync(ROOT)
    .filter((f) => re.test(f))
    .map((f) => {
      const version = f.match(re)[1];
      return { f, version, mtime: statSync(join(ROOT, f)).mtimeMs };
    })
    .sort((a, b) => compareSemver(b.version, a.version) || b.mtime - a.mtime);

  const keep = new Set();
  for (const item of tgzFiles) {
    if (keep.size >= 3) break;
    keep.add(item.f);
  }
  keep.add(`${PKG_NAME}-${keepVersion}.tgz`);

  for (const item of tgzFiles) {
    if (!keep.has(item.f)) {
      rmSync(join(ROOT, item.f), { force: true });
      console.log(`清理旧发布物：${item.f}`);
    }
  }
}

function compareSemver(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function printSummary({ version, tgzName, tgzBytes, filesMeta, tgzSha, toolNames, elapsedMs, verify }) {
  console.log('\n—— 发布摘要 ——');
  console.log(`版本：    ${version}`);
  console.log(`产物：    ${tgzName}（${(tgzBytes / 1024).toFixed(1)} KB，${filesMeta.length} 个文件）`);
  console.log(`sha256：  ${tgzSha.slice(0, 12)}…`);
  console.log(`工具：    ${toolNames.join(', ')}`);
  console.log(`自检耗时：${(elapsedMs / 1000).toFixed(2)} s`);
  console.log(`verify：  packedSmoke=${verify.packedSmoke}, toolCount=${verify.toolCount}`);
  console.log(`清单：    release/${version}/manifest.json`);
}

async function main() {
  console.log(`${PKG_NAME} release · root=${ROOT}`);
  console.log(`node=${NODE}`);

  const pkg = loadPackage();
  const { version, tgzName } = checkVersion(pkg);
  checkDependencies(pkg);
  console.log(`✓ [1/9] 版本 ${version}`);
  console.log(`✓ [2/9] 依赖为空`);

  checkSyntax();
  console.log(`✓ [3/9] node --check lib/*.js`);

  const self = checkSelftest();
  console.log(`✓ [4/9] 自检通过，解析到工具 ${self.toolNames.length} 个`);

  const toolNames = checkToolNames(self.toolNames);
  console.log(`✓ [5/9] 工具名集合正确（${toolNames.length}）`);

  scanLeaks();
  console.log(`✓ [6/9] 无本机路径 / 疑似密钥泄漏`);

  checkGitConsistency(version);

  const { staging, pkgDir } = stagePackage();
  let built;
  let verify;
  try {
    built = buildTgz(tgzName, pkgDir, staging);
    verify = await verifyPackedArtifact(built.tmpTgz, pkg);
    console.log(`✓ [8/9] 打包 + 产物冒烟：${tgzName}，toolCount=${verify.toolCount}`);

    copyFileSync(built.tmpTgz, join(ROOT, tgzName));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  const { manifestPath } = writeManifest(
    version,
    tgzName,
    built.tgzSha,
    built.filesMeta,
    toolNames,
    self.tests,
    verify,
  );
  console.log(`✓ [9/9] 写入 release/${version}/manifest.json`);

  pruneOldTgz(version);

  printSummary({
    version,
    tgzName,
    tgzBytes: built.tgzBytes,
    filesMeta: built.filesMeta,
    tgzSha: built.tgzSha,
    toolNames,
    elapsedMs: self.elapsedMs,
    verify,
  });
  console.log(`\n✅ 发布完成 → ${manifestPath}`);
}

main().catch((err) => {
  console.error(`\n❌ 发布脚本异常：${err?.message ?? err}`);
  console.error('   怎么修：查看上方堆栈，修掉后重跑 node tools/release.mjs');
  if (err?.stack) console.error(err.stack);
  process.exit(1);
});
