/**
 * dsh-agent-desktop 发布脚本：校验 → 构建 → 打包产物冒烟 → 出清单。
 *
 * 用法：node tools/release.mjs
 * 任一校验失败 → 退出码 1，且不产出 manifest（tgz 也不会落到项目根）。
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { EXPECTED_TOOLS, verifyPlugin } from '../test/support.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NODE = process.execPath;
const PKG_NAME = 'dsh-agent-desktop';

const ROOT_FILES = ['package.json', 'README.md', 'LICENSE', 'cordis.patch.yml'];

/** 发布版本只允许三段无前导零的数字。 */
const STRICT_SEMVER = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/;

const PATH_LEAK = /[A-Za-z]:[\\/]+Users[\\/]+/i;
const SECRET_LEAK = /sk-[A-Za-z0-9]{16,}/;

function fail(check, how) {
  throw new Error(`校验失败：${check}\n   怎么修：${how}`);
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

/** 文件名统一为相对路径，拒绝把指向包外的链接带入发布物。 */
function listFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/');
    if (!entry.isFile()) fail(`不是普通文件：${file}`, '移除符号链接或特殊文件后重试');
    files.push(file);
  }
  return files.sort();
}

function packageFiles() {
  for (const file of ROOT_FILES) {
    if (!lstatSync(join(ROOT, file), { throwIfNoEntry: false })?.isFile()) {
      fail(`缺少发布必需文件：${file}`, '补齐后再跑 release');
    }
  }
  const libDir = join(ROOT, 'lib');
  if (!lstatSync(libDir, { throwIfNoEntry: false })?.isDirectory()) {
    fail('缺少 lib 目录', '确认实现代码在 lib/');
  }
  return [...ROOT_FILES, ...listFiles(libDir).map((file) => `lib/${file}`)].sort();
}

function run(cmd, args, cwd = ROOT) {
  try {
    return execFileSync(cmd, args, { cwd, env: process.env, encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    const detail = [err.stdout, err.stderr || err.message].filter(Boolean).join('\n').trim();
    fail(`${cmd} ${args.join(' ')} 失败`, `检查命令及以下输出后重试。\n${detail}`);
  }
}

function loadPackage() {
  const pkgPath = join(ROOT, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    fail('无法读取 package.json', `确认 ${pkgPath} 是合法 JSON：${err.message}`);
  }
  if (pkg?.name !== PKG_NAME) fail('package.json.name 与发布名不一致', `应为 ${PKG_NAME}`);
  return pkg;
}

function checkVersion(pkg) {
  const { version } = pkg;
  if (typeof version !== 'string' || !STRICT_SEMVER.test(version)) {
    fail(
      `package.json.version「${version}」不是合法的 MAJOR.MINOR.PATCH`,
      '改成纯数字三段，例如 0.1.0；不要带 -rc1 / -final / -new 等后缀',
    );
  }
  const tgzName = `${PKG_NAME}-${version}.tgz`;
  return { version, tgzName };
}

function checkDependencies(pkg) {
  for (const field of ['dependencies', 'optionalDependencies']) {
    const deps = pkg[field];
    if (deps === undefined) continue;
    if (!deps || typeof deps !== 'object' || Array.isArray(deps) || Object.keys(deps).length) {
      fail(`${field} 必须为空对象或省略`, 'SPEC 要求零运行时依赖，可保留 peerDependencies');
    }
  }
}

function checkSyntax(paths) {
  const files = paths.filter((path) => /\.[cm]?js$/i.test(path));
  if (files.length === 0) {
    fail('lib/ 下没有 JavaScript 文件', '确认实现代码在 lib/');
  }
  for (const file of files) run(NODE, ['--check', file]);
}

function checkTests() {
  const started = Date.now();
  const tests = readdirSync(join(ROOT, 'test'))
    .filter((file) => file.endsWith('.test.mjs'))
    .sort()
    .map((file) => `test/${file}`);
  if (!tests.length) fail('没有找到单元测试', '确认 test/*.test.mjs 存在');
  run(NODE, ['--test', ...tests]);
  const selftest = run(NODE, ['test/selftest.mjs']);
  return {
    tests: {
      cmd: 'node --test test/*.test.mjs && node test/selftest.mjs',
      passed: true,
      cliSkipped: /\bSKIP\b/.test(selftest),
      finishedAt: new Date().toISOString(),
    },
    elapsedMs: Date.now() - started,
  };
}

function git(args) {
  return run('git', args).trimEnd();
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

/** 校验所有待发布文件，并保存当时的摘要供解包后比对。 */
function scanFiles(files) {
  const hits = [];
  const hashes = new Map();
  for (const file of files) {
    const content = readFileSync(join(ROOT, file));
    hashes.set(file, sha256(content));
    content.toString('utf8').split(/\r?\n/).forEach((line, i) => {
      if (PATH_LEAK.test(line)) hits.push(`${file}:${i + 1} [本机绝对路径]`);
      if (SECRET_LEAK.test(line)) hits.push(`${file}:${i + 1} [疑似密钥]`);
    });
  }
  if (hits.length) {
    fail(`扫描到禁止内容共 ${hits.length} 处`, `检查以下位置后重试。\n${hits.join('\n')}`);
  }
  return hashes;
}

async function buildAndVerify(staging, tgzName, hashes) {
  for (const file of hashes.keys()) {
    const dest = join(staging, 'package', file);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(ROOT, file), dest);
  }
  // 使用相对路径，避免部分 tar 实现将 Windows 盘符视为远程主机。
  run('tar', ['-czf', tgzName, 'package'], staging);
  const extractDir = join(staging, 'unpacked');
  mkdirSync(extractDir);
  run('tar', ['-xzf', tgzName, '-C', 'unpacked'], staging);

  const pkgRoot = join(extractDir, 'package');
  const packed = new Set(listFiles(extractDir));
  const files = [];
  for (const [path, expected] of hashes) {
    if (!packed.delete(`package/${path}`)) {
      fail(`打包产物缺少 package/${path}`, '检查打包目录和 tar 参数');
    }
    const content = readFileSync(join(pkgRoot, path));
    const digest = sha256(content);
    if (digest !== expected) {
      fail(`打包产物与校验时的文件内容不一致：${path}`, '检查构建期间是否有文件改动');
    }
    files.push({ path, bytes: content.length, sha256: digest });
  }
  if (packed.size) fail('打包产物包含额外文件', [...packed].join('\n'));

  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
  if (`${pkg.name}-${pkg.version}.tgz` !== tgzName) {
    fail('打包产物的名称或版本与文件名不一致', '检查构建期间 package.json 是否被修改');
  }
  const entries = Array.isArray(pkg.files)
    ? pkg.files.map((entry) => String(entry).replace(/^\.\//, '').replace(/\/$/, ''))
    : [];
  if (!entries.includes('lib') || !entries.includes('cordis.patch.yml')) {
    fail('package.json.files 缺少插件入口', '将 lib 和 cordis.patch.yml 加入发布白名单');
  }
  for (const entry of entries) {
    if (!hashes.has(entry) && !files.some(({ path }) => path.startsWith(`${entry}/`))) {
      fail(`打包产物缺少 package.json.files 条目：${entry}`, '检查发布白名单与打包文件是否一致');
    }
  }

  const { tools, sdk } = await verifyPlugin(pkgRoot);
  const verify = { packedSmoke: true, toolCount: tools.size, sdk };
  console.log(`✓ [8/9] 打包 + 产物冒烟：${pkg.name}@${pkg.version}，${tools.size} 个工具，SDK=${sdk}`);
  return { files, verify };
}

/** 在同一文件系统暂存两份产物。清单提交失败时恢复旧包。 */
function publish(staging, tmpTgz, manifest) {
  const dir = join(ROOT, 'release', manifest.version);
  mkdirSync(dir, { recursive: true });
  const manifestPath = join(dir, 'manifest.json');
  const tmpManifest = join(staging, 'manifest.json');
  writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2) + '\n');

  const tgzPath = join(ROOT, manifest.tgz);
  const backup = join(staging, 'previous.tgz');
  if (existsSync(tgzPath)) copyFileSync(tgzPath, backup);
  renameSync(tmpTgz, tgzPath);
  try {
    renameSync(tmpManifest, manifestPath);
  } catch (err) {
    if (existsSync(backup)) renameSync(backup, tgzPath);
    else rmSync(tgzPath, { force: true });
    throw err;
  }
  return manifestPath;
}

function pruneOldTgz(keepVersion) {
  const re = new RegExp(`^${PKG_NAME}-(\\d+\\.\\d+\\.\\d+)\\.tgz$`);
  const tgzFiles = readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && re.test(entry.name))
    .map(({ name }) => ({ f: name, version: name.match(re)[1] }))
    .sort((a, b) => compareSemver(b.version, a.version));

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

function printSummary({ version, tgz, files, sha256, toolNames, verify }, tgzBytes, elapsedMs) {
  console.log('\n—— 发布摘要 ——');
  console.log(`版本：    ${version}`);
  console.log(`产物：    ${tgz}（${(tgzBytes / 1024).toFixed(1)} KB，${files.length} 个文件）`);
  console.log(`sha256：  ${sha256.slice(0, 12)}…`);
  console.log(`工具：    ${toolNames.join(', ')}`);
  console.log(`测试耗时：${(elapsedMs / 1000).toFixed(2)} s`);
  console.log(`verify：  packedSmoke=${verify.packedSmoke}, toolCount=${verify.toolCount}`);
  console.log(`清单：    release/${version}/manifest.json`);
}

async function main() {
  console.log(`${PKG_NAME} release · root=${ROOT}`);
  console.log(`node=${NODE}`);

  const pkg = loadPackage();
  const { version, tgzName } = checkVersion(pkg);
  console.log(`✓ [1/9] 版本 ${version}`);
  checkDependencies(pkg);
  console.log(`✓ [2/9] 依赖为空`);

  const specPath = join(ROOT, 'SPEC.md');
  if (!existsSync(specPath)) fail('缺少 SPEC.md', '发布前必须补齐 SPEC.md');
  const spec = { path: 'SPEC.md', sha256: sha256(readFileSync(specPath)) };
  const paths = packageFiles();
  checkSyntax(paths);
  console.log('✓ [3/9] node --check 递归检查 lib 下的模块');

  const { tests, elapsedMs } = checkTests();
  console.log(`✓ [4/9] 单元测试与自检通过${tests.cliSkipped ? '（SKIP 真实 CLI）' : ''}`);

  const { sdk } = await verifyPlugin(ROOT);
  console.log(`✓ [5/9] 工具名集合正确（${EXPECTED_TOOLS.length}），SDK=${sdk}`);

  const hashes = scanFiles(paths);
  console.log('✓ [6/9] 发布文件未发现本机路径或疑似密钥');

  checkGitConsistency(version);

  const staging = mkdtempSync(join(ROOT, '.release-'));
  try {
    const { files, verify } = await buildAndVerify(staging, tgzName, hashes);
    const tmpTgz = join(staging, tgzName);
    const content = readFileSync(tmpTgz);
    const manifest = {
      name: PKG_NAME,
      version,
      builtAt: new Date().toISOString(),
      tgz: tgzName,
      sha256: sha256(content),
      files,
      spec,
      tests,
      toolNames: EXPECTED_TOOLS,
      verify,
    };

    const manifestPath = publish(staging, tmpTgz, manifest);
    console.log(`✓ [9/9] 写入 release/${version}/manifest.json`);
    pruneOldTgz(version);
    printSummary(manifest, content.length, elapsedMs);
    console.log(`\n✅ 发布完成 → ${manifestPath}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`\n❌ 发布失败：${err?.message ?? err}`);
  process.exitCode = 1;
});
