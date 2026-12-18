// 2026-12-19：反馈 5117 —— 一键搭建第 5 步 scp 上传 21MB frps 超 60 秒被杀后，界面只剩 known_hosts 警告。
// 钉住三件事：上传预算放宽到 5 分钟、超时说人话、任何失败都不拿 known_hosts 警告当原因。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TEMP_DIRS = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of TEMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉不影响别处 */ }
  }
});

const HOME = tempDir('dsh-scp-timeout-');
const PREVIOUS_HOME = process.env.DSH_HOME;
process.env.DSH_HOME = HOME;
test.after(() => {
  if (PREVIOUS_HOME === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = PREVIOUS_HOME;
});

function compile(relative, transform) {
  const filename = path.join(ROOT, relative);
  const source = fs.readFileSync(filename, 'utf8');
  const changed = transform(source);
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod._compile(changed, filename);
  return { changed, exports: mod.exports };
}

/** 模块加载时就把 execFile 抄进局部常量，所以要在加载前挂假体，加载后立刻还原；顺手记下 timeout。 */
function loadWithFakeExec(exportNames, { transform = (src) => src, onExec } = {}) {
  const calls = [];
  const original = childProcess.execFile;
  childProcess.execFile = (bin, args, opts, cb) => {
    calls.push({ bin, args, opts });
    if (onExec && onExec(bin, args, cb)) return;
    cb(null, 'alpine', '');
  };
  try {
    const extra = exportNames.map((name) => `module.exports.${name} = ${name};`).join('\n');
    const compiled = compile('lib/agent/setup-deploy-server.js', (src) => `${transform(src)}\n${extra}\n`);
    return { ...compiled, calls };
  } finally {
    childProcess.execFile = original;
  }
}

const IP = '192.0.2.10';
const KNOWN_HOSTS_WARNING = `Warning: Permanently added '${IP}' (ED25519) to the list of known hosts.`;
const isScp = (bin) => /(^|[/\\])scp(\.exe)?$/.test(bin);
const isSsh = (bin) => /(^|[/\\])ssh(\.exe)?$/.test(bin);

/** 复现现场：慢上行传不完，execFile 按 timeout 杀掉 scp，stderr 里只有那条警告。 */
const SCP_TIMEOUT = (bin, _args, cb) => {
  if (!isScp(bin)) return false;
  const error = new Error('Command failed: scp -i key frps frps.toml alpine@192.0.2.10:/tmp/dsh-frp/');
  error.killed = true;
  error.signal = 'SIGTERM';
  cb(error, '', `${KNOWN_HOSTS_WARNING}\r\n`);
  return true;
};

/** 超时后在 catch 里拿到的错误必须是给人看的那句，并且不包含内部标志。 */
async function assertUploadTimeout(loaded) {
  const error = await loaded.exports.scp(IP, ['frps']).then(
    () => { throw new Error('scp 超时应当失败'); },
    (err) => err,
  );
  assert.match(error.message, /上传安装包超时/, '超时要明确说是上传超时');
  assert.match(error.message, /5 分钟/, '文案里要写清预算，用户知道慢在哪');
  assert.match(error.message, /重试/, '要给出下一步动作');
  assert.doesNotMatch(error.message, /Permanently added|known hosts/, 'known_hosts 警告不能当失败原因');
  assert.equal(error.timedOut, undefined, '内部超时标志不要出现在给用户的错误里');
  return error;
}

test('scp 上传超时时报「上传安装包超时」，不再只显示 known_hosts 警告', async () => {
  await assertUploadTimeout(loadWithFakeExec(['scp'], { onExec: SCP_TIMEOUT }));
});

test('scp 上传预算从 60 秒放宽到 5 分钟：21MB 慢上行不会被一次判死', async () => {
  const loaded = loadWithFakeExec(['scp']);
  await loaded.exports.scp(IP, ['frps']);
  const { opts } = loaded.calls.find((call) => isScp(call.bin));
  assert.ok(Number(opts?.timeout) >= 5 * 60_000, '上传超时预算至少 5 分钟，60 秒传不完 21MB');
});

test('scp 真错误不被警告盖掉：stderr 里警告 + 磁盘满，报磁盘满', async () => {
  const loaded = loadWithFakeExec(['scp'], {
    onExec: (bin, _args, cb) => {
      if (!isScp(bin)) return false;
      const error = new Error('Command failed: scp -i key frps alpine@192.0.2.10:/tmp/dsh-frp/');
      error.code = 1;
      cb(error, '', `${KNOWN_HOSTS_WARNING}\nscp: /tmp/dsh-frp/: No space left on device\n`);
      return true;
    },
  });
  const error = await loaded.exports.scp(IP, ['frps']).then(() => null, (err) => err);
  assert.ok(error);
  assert.match(error.message, /No space left on device/, '真实原因要留着');
  assert.doesNotMatch(error.message, /Permanently added|known hosts/, '警告只是噪音');
});

const SSH_WARNING_ONLY = (bin, _args, cb) => {
  if (!isSsh(bin)) return false;
  const error = new Error('Command failed: ssh -i key alpine@192.0.2.10 doas -n sh /tmp/dsh-frp/install.sh\nexit status 1');
  error.code = 1;
  cb(error, '', `${KNOWN_HOSTS_WARNING}\n`);
  return true;
};

async function assertSshWarningNotReason(loaded) {
  const error = await loaded.exports.ssh(IP, 'doas -n sh /tmp/dsh-frp/install.sh').then(() => null, (err) => err);
  assert.ok(error);
  assert.doesNotMatch(error.message, /Permanently added|known hosts/, '已知主机警告不是失败原因');
  assert.match(error.message, /Command failed|exit status/, '没有正文时退回原始命令错误，至少不含误导');
}

test('ssh 失败时 stderr 只剩警告，也不把警告当失败原因', async () => {
  await assertSshWarningNotReason(loadWithFakeExec(['ssh'], { onExec: SSH_WARNING_ONLY }));
});

const REVERT_60S = (src) => {
  const needle = 'const SCP_TIMEOUT = 5 * 60_000;';
  assert.ok(src.includes(needle), '变异点必须命中当前实现');
  return src.replace(needle, 'const SCP_TIMEOUT = 60_000;');
};

test('变异 A：上传预算改回 60 秒，预算守卫必须红', async () => {
  const loaded = loadWithFakeExec(['scp'], { transform: REVERT_60S });
  await loaded.exports.scp(IP, ['frps']);
  const { opts } = loaded.calls.find((call) => isScp(call.bin));
  assert.throws(
    () => assert.ok(Number(opts?.timeout) >= 5 * 60_000, '上传超时预算至少 5 分钟，60 秒传不完 21MB'),
    /至少 5 分钟/,
  );
});

const DROP_TIMEOUT_BRANCH = (src) => {
  const needle = `    if (error.timedOut) {
      throw new Error(\`上传安装包超时：\${SCP_TIMEOUT / 60_000} 分钟内没传完（frps 约 21MB，多是自己这边上行比较慢），换到网速好一些的网络后重试这一步；重试会整份重传。\`);
    }
`;
  assert.ok(src.includes(needle), '变异点必须命中当前实现');
  return src.replace(needle, '');
};

test('变异 B：去掉超时识别，只剩「命令超时」，人话守卫必须红', async () => {
  const loaded = loadWithFakeExec(['scp'], { transform: DROP_TIMEOUT_BRANCH, onExec: SCP_TIMEOUT });
  await assert.rejects(assertUploadTimeout(loaded), /超时要明确说是上传超时|上传安装包超时/);
});

const KEEP_WARNING = (src) => {
  const needle = 'const detail = withoutKnownHostsWarning(stderr);';
  assert.ok(src.includes(needle), '变异点必须命中当前实现');
  return src.replace(needle, "const detail = String(stderr || '').trim();");
};

test('变异 C：不过滤 known_hosts 警告，警告又被当失败原因，守卫必须红', async () => {
  const loaded = loadWithFakeExec(['ssh'], { transform: KEEP_WARNING, onExec: SSH_WARNING_ONLY });
  await assert.rejects(assertSshWarningNotReason(loaded), /已知主机警告不是失败原因/);
});
