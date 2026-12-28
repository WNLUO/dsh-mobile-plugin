// 2026-12-28：relay.json 读/解析失败必须保留旧实例身份，不能按首次安装重建并覆盖。
'use strict';

/**
 * `loadState` 的分叉守卫（反馈 8630:24863）：
 * 1) 文件不存在才是首次安装，建默认态并落盘；
 * 2) 内容坏掉 / 读不了时原文件一字节不动，实例号从设备凭据库沿用旧号，不生成新号覆盖；
 * 3) 解析失败时坏内容另留一份 0600 备份，同一份坏内容重启多次也不重复堆。
 *
 * 数据目录在 require 前切到临时目录：`core.js` 与凭据库都在模块求值时定死路径，不隔离会
 * 碰开发机真实的 relay.json / 设备凭据（与 relay-multi-address.test.cjs 同一个理由）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-loadstate-recovery-'));
process.env.DSH_HOME = HOME;
process.env.DEVICE_CREDENTIALS_FILE = path.join(HOME, 'relay-device-credentials.json');

const core = require('../lib/relay/core.js');
const credentials = require('../dsh-mobile-credentials/lib/credentials.js');

const STATE_FILE = path.join(HOME, 'relay.json');
/** 现场那条旧实例号（反馈 8630:24863 里被覆盖掉的那个）。 */
const OLD_ID = '86aa2f2e4c1d4b6a9f0e1d2c3b4a5968';

test.after(() => { fs.rmSync(HOME, { recursive: true, force: true }); });

/** 每个用例从干净的空目录起步；凭据库的内存缓存也一起重置。 */
function reset() {
  credentials.resetForTest();
  for (const name of fs.readdirSync(HOME)) fs.rmSync(path.join(HOME, name), { recursive: true, force: true });
}

/** 接住 `console.warn`：本模块没有装配层 logger，告警只能从这里看。 */
function captureWarnings() {
  const messages = [];
  const real = console.warn;
  console.warn = (...args) => { messages.push(args.map(String).join(' ')); };
  return { messages, restore() { console.warn = real; } };
}

function corruptBackups() {
  return fs.readdirSync(HOME).filter((name) => name.startsWith('relay.json.corrupt-'));
}

test('relay.json 不存在：按首次安装建默认状态并落盘', () => {
  reset();
  assert.equal(fs.existsSync(STATE_FILE), false);
  const capture = captureWarnings();
  let state;
  try { state = core.loadState(); } finally { capture.restore(); }

  assert.equal(fs.existsSync(STATE_FILE), true, '首次安装要建 relay.json');
  const onDisk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  assert.match(state.instanceId, /^[0-9a-f]{32}$/, '首次安装生成 128 位实例号');
  assert.equal(onDisk.instanceId, state.instanceId, '首次安装的实例号必须落盘');
  assert.equal(state.lanEnabled, true);
  assert.deepEqual(state.relayUrls, []);
  assert.equal(capture.messages.length, 0, '正常首次安装不该告警');
  assert.equal(corruptBackups().length, 0, '正常首次安装不该产生坏文件备份');
});

test('relay.json 内容损坏：原文件不动、坏内容备份、实例号沿用凭据库旧号', () => {
  reset();
  const oldCredential = credentials.issue(OLD_ID, { deviceId: 'phone-1', name: '旧手机' }, '').credential;
  // 升级期被截断的现场形状：JSON 没收尾，`JSON.parse` 直接抛。
  const broken = `{"instanceId":"${OLD_ID}", "lanSecret": "keep-secret", "historyKey":`;
  fs.writeFileSync(STATE_FILE, broken, { mode: 0o600 });
  const before = fs.readFileSync(STATE_FILE);

  const capture = captureWarnings();
  let state;
  try { state = core.loadState(); } finally { capture.restore(); }

  assert.equal(state.instanceId, OLD_ID, '必须沿用旧号，不能生成新号');
  assert.deepEqual(fs.readFileSync(STATE_FILE), before, '原文件一字节不动，不按首次安装覆盖');
  assert.ok(credentials.lookup(oldCredential, OLD_ID), '旧凭据仍挂在旧号下');
  assert.equal(credentials.listDevices(OLD_ID).length, 1, '设备清单仍看得到旧设备');

  const backups = corruptBackups();
  assert.equal(backups.length, 1, '坏内容要留一份备份');
  const backup = path.join(HOME, backups[0]);
  assert.equal(fs.readFileSync(backup, 'utf8'), broken, '备份是坏内容原文');
  assert.equal(fs.statSync(backup).mode & 0o777, 0o600, '备份含密钥材料，权限必须 0600');
  assert.ok(capture.messages.some((line) => /relay\.json 解析失败/.test(line)), '要留下日志');
  assert.ok(capture.messages.some((line) => line.includes(OLD_ID)), '日志要说明沿用了哪个号');

  // 同一份坏内容再启动一次：只沿用旧号，不重复堆备份、也不覆盖原文件。
  const again = captureWarnings();
  let second;
  try { second = core.loadState(); } finally { again.restore(); }
  assert.equal(second.instanceId, OLD_ID);
  assert.equal(corruptBackups().length, 1, '同一份坏内容只备份一次');
  assert.deepEqual(fs.readFileSync(STATE_FILE), before);
});

test('relay.json 读失败（EPERM）：不覆盖原文件，实例号沿用凭据库旧号', () => {
  reset();
  const credential = credentials.issue(OLD_ID, { deviceId: 'phone-2' }, '').credential;
  // 升级期杀软 / 同步盘锁住文件：内容完好，只是这一刻读不了。
  fs.writeFileSync(STATE_FILE, JSON.stringify({
    ...core.defaultState(),
    instanceId: OLD_ID,
    lanSecret: 'keep-me',
    relayUrl: 'https://relay.test',
    relayUrls: ['https://relay.test'],
  }, null, 2), { mode: 0o600 });
  const before = fs.readFileSync(STATE_FILE);

  const realRead = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) {
    if (file === STATE_FILE) {
      const error = new Error(`EPERM: operation not permitted, open '${STATE_FILE}'`);
      error.code = 'EPERM';
      throw error;
    }
    return realRead.call(fs, file, ...rest);
  };
  const capture = captureWarnings();
  let state;
  try { state = core.loadState(); } finally { capture.restore(); fs.readFileSync = realRead; }

  assert.equal(state.instanceId, OLD_ID, '读失败也要沿用旧号');
  assert.deepEqual(fs.readFileSync(STATE_FILE), before, '读失败不能覆盖原文件');
  assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).lanSecret, 'keep-me', '旧配置原样留在盘上');
  assert.ok(credentials.lookup(credential, OLD_ID), '旧凭据没被换号甩下');
  assert.equal(corruptBackups().length, 0, '读不到内容就不该假装备份');
  assert.ok(capture.messages.some((line) => /relay\.json 读取失败/.test(line) && line.includes('EPERM')), '日志要带错误码');
  assert.ok(capture.messages.some((line) => line.includes(OLD_ID)), '日志要说明沿用的旧号');
});

test('凭据库也没有记录：仍不覆盖原文件，日志明说没找回旧号', () => {
  reset();
  const broken = 'not json at all';
  fs.writeFileSync(STATE_FILE, broken, { mode: 0o600 });
  const before = fs.readFileSync(STATE_FILE);

  const capture = captureWarnings();
  let state;
  try { state = core.loadState(); } finally { capture.restore(); }

  assert.match(state.instanceId, /^[0-9a-f]{32}$/);
  assert.notEqual(state.instanceId, OLD_ID);
  assert.deepEqual(fs.readFileSync(STATE_FILE), before, '找不回身份时更不能覆盖原文件');
  assert.equal(corruptBackups().length, 1, '坏内容仍要留底，供人工恢复');
  assert.ok(capture.messages.some((line) => /未能从凭据库找回旧实例号/.test(line)), '日志要说清没找回');
});
