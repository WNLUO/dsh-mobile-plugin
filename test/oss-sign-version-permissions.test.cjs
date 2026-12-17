// 2026-12-17：权限自检的 OSS ls 必须显式 V4 签名，新账号禁 V1 时不再 403「V1 signature is forbidden」。
// 守卫钉死 OSS check 的参数、V4 在末尾、原参数不变，且其余六条 check 不多加签名版本。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// 2026-12-17 需求变更：权限自检增加 CDT 公网流量开通状态，仍保持产品顺序。
const ALL_IDS = ['ecs', 'vpc', 'eip', 'cdt', 'oss', 'ram', 'bss'];

async function checks() {
  const { CHECKS } = await import('../lib/agent/setup-permissions.js');
  return CHECKS;
}

test('权限自检七条 check 齐全，OSS check 带 V4 签名', async () => {
  const list = await checks();
  assert.deepEqual(list.map((c) => c.id), ALL_IDS, '七条 check 齐全且顺序不变');
  const oss = list.find((c) => c.id === 'oss');
  const args = oss.args();
  assert.equal(args[0], 'oss');
  assert.equal(args[1], 'ls');
  assert.ok(args.includes('--sign-version'), '带 --sign-version');
  assert.equal(args[args.indexOf('--sign-version') + 1], 'v4', '签名版本为 v4');
});

test('OSS check 的 V4 参数追加在末尾，不改动 op 与 ls', async () => {
  const oss = (await checks()).find((c) => c.id === 'oss');
  const args = oss.args();
  assert.deepEqual(args.slice(0, -2), ['oss', 'ls'], '原参数原样保留');
  assert.deepEqual(args.slice(-2), ['--sign-version', 'v4'], 'V4 追加在末尾');
});

test('其余六条 check 不追加签名版本', async () => {
  for (const check of (await checks()).filter((c) => c.id !== 'oss')) {
    const args = check.args('cn-chengdu');
    assert.ok(!args.includes('--sign-version'), `${check.id} 不带 --sign-version`);
    assert.ok(!args.includes('v4'), `${check.id} 不带 v4`);
  }
});
