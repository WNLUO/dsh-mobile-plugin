#!/usr/bin/env node
/**
 * 插件测试总入口：文件级并发跑 node --test，失败后只重跑挂掉的那几个。
 *
 * 为什么不再直接写 `node --test --test-concurrency=1 ...`：
 *   - 397 个测试文件逐个进程排队，多核机器上大部分核闲着；
 *   - CI 上假时钟/定时器类用例在全量并发下偶发失败，所以本地默认并发 4，CI 仍默认 1；
 *     本地连续跑稳了或把那些用例修稳，再把 CI 的 DSH_TEST_CONCURRENCY 抬上去。
 *
 * 用法：
 *   node scripts/run-tests.mjs              # 全部测试（并发数看 DSH_TEST_CONCURRENCY，本地默认 4）
 *   node scripts/run-tests.mjs --failed     # 只重跑上次挂掉的测试文件 / e2e / facade
 *   node scripts/run-tests.mjs test/a.test.cjs  # 只跑指定文件
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const TEST_DIR = path.join(PLUGIN, 'test');
const STATE_FILE = path.join(PLUGIN, 'node_modules', '.cache', 'dsh-plugin-test-failed.json');
const E2E = path.join('test', 'lan-direct-e2e.cjs');
const FACADE = path.join('test', 'sidecar-facade.cjs');

const argv = process.argv.slice(2);
const failedOnly = argv.includes('--failed');
const explicit = argv.filter((arg) => !arg.startsWith('-'));

function concurrency() {
  const raw = Number(process.env.DSH_TEST_CONCURRENCY);
  if (Number.isInteger(raw) && raw > 0) return raw;
  if (process.env.CI) return 1;
  return Math.max(1, Math.min(4, os.availableParallelism()));
}

function allTestFiles() {
  return fs
    .readdirSync(TEST_DIR)
    .filter((name) => name.endsWith('.test.cjs'))
    .sort()
    .map((name) => path.join('test', name));
}

function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      files: Array.isArray(state.files) ? state.files : [],
      all: state.all === true,
      e2e: state.e2e === true,
      facade: state.facade === true,
    };
  } catch {
    return null;
  }
}

function writeState(state) {
  const empty = state.files.length === 0 && !state.all && !state.e2e && !state.facade;
  if (empty) {
    fs.rmSync(STATE_FILE, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

/** 从 TAP 的失败 location 里取出真正挂在 test/ 下的测试文件。 */
function failedFilesFromTap(tapFile) {
  let text = '';
  try {
    text = fs.readFileSync(tapFile, 'utf8');
  } catch {
    return [];
  }
  const failed = new Set();
  for (const match of text.matchAll(/location: '([^']+):\d+:\d+'/g)) {
    const abs = path.resolve(PLUGIN, match[1]);
    const rel = path.relative(TEST_DIR, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (rel.endsWith('.test.cjs')) failed.add(path.join('test', rel));
  }
  return [...failed].sort();
}

function runNodeTest(files) {
  const tapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-test-tap-'));
  const tapFile = path.join(tapDir, 'tap.txt');
  try {
    const result = spawnSync(
      process.execPath,
      [
        '--test',
        `--test-concurrency=${concurrency()}`,
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=tap',
        `--test-reporter-destination=${tapFile}`,
        ...files,
      ],
      { cwd: PLUGIN, stdio: 'inherit' },
    );
    if (result.status === 0) return { ok: true, failedFiles: [] };
    const failedFiles = failedFilesFromTap(tapFile);
    process.stderr.write('\n只重跑失败文件：npm test -- --failed\n');
    if (failedFiles.length) process.stderr.write(`失败文件：${failedFiles.join(' ')}\n`);
    return { ok: false, failedFiles, all: failedFiles.length === 0 };
  } finally {
    fs.rmSync(tapDir, { recursive: true, force: true });
  }
}

function runScript(rel) {
  const result = spawnSync(process.execPath, [rel], { cwd: PLUGIN, stdio: 'inherit' });
  if (result.status === 0) return true;
  process.stderr.write(`\n只重跑这一步：node ${rel}\n`);
  return false;
}

function main() {
  const previous = failedOnly ? readState() : null;
  const state = previous ?? { files: [], all: false, e2e: false, facade: false };

  if (failedOnly && !previous) {
    process.stdout.write('上次没有失败的测试记录，不用重跑。\n');
    return 0;
  }

  let files;
  if (explicit.length) {
    files = explicit.map((file) => path.relative(PLUGIN, path.resolve(process.cwd(), file)));
  } else if (failedOnly && state.all) {
    files = allTestFiles();
  } else if (failedOnly) {
    files = state.files.filter((file) => fs.existsSync(path.join(PLUGIN, file)));
  }
  else files = allTestFiles();

  if (explicit.length === 0 && files.length === 0 && failedOnly) {
    // 测试文件上次已经过了，只剩 e2e / facade 没补跑。
  } else if (files.length) {
    const result = runNodeTest(files);
    state.files = result.failedFiles;
    state.all = result.all === true;
    if (!result.ok) {
      writeState(state);
      return 1;
    }
  }

  if (explicit.length) {
    writeState({ files: [], all: false, e2e: false, facade: false });
    return 0;
  }

  const shouldRunE2e = failedOnly ? Boolean(previous.e2e) : true;
  if (shouldRunE2e) {
    state.e2e = false;
    state.facade = false;
    if (!runScript(E2E)) {
      state.e2e = true;
      writeState(state);
      return 1;
    }
  }

  const shouldRunFacade = failedOnly ? Boolean(previous.facade) : true;
  if (shouldRunFacade) {
    state.facade = false;
    if (!runScript(FACADE)) {
      state.facade = true;
      writeState(state);
      return 1;
    }
  }

  writeState({ files: [], all: false, e2e: false, facade: false });
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
}
