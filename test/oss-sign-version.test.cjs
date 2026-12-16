// 2026-12-17：一键搭建的 OSS 建桶/上传/删桶必须显式 V4 签名，新账号禁 V1 时不再 403 AccessDenied。
// 三处 command 都走 ossArgs 生成，守卫钉死每个 op 都带 --sign-version v4、原参数不变。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('建桶/上传/删桶三类 OSS 命令都带 V4 签名', async () => {
  const { ossArgs } = await import('../lib/agent/setup-deploy.js');
  const mb = ossArgs('mb', 'oss://bucket', '--region', 'cn-chengdu');
  const cp = ossArgs('cp', '/tmp/image.qcow2', 'oss://bucket/image.qcow2', '--region', 'cn-chengdu');
  const rm = ossArgs('rm', 'oss://bucket', '-r', '-b', '-f', '--region', 'cn-chengdu');
  for (const args of [mb, cp, rm]) {
    assert.equal(args[0], 'oss');
    assert.ok(args.includes('--sign-version'), '带 --sign-version');
    assert.equal(args[args.indexOf('--sign-version') + 1], 'v4', '签名版本为 v4');
  }
  assert.deepEqual(mb, ['oss', 'mb', 'oss://bucket', '--region', 'cn-chengdu', '--sign-version', 'v4']);
  assert.deepEqual(cp, ['oss', 'cp', '/tmp/image.qcow2', 'oss://bucket/image.qcow2', '--region', 'cn-chengdu', '--sign-version', 'v4']);
  assert.deepEqual(rm, ['oss', 'rm', 'oss://bucket', '-r', '-b', '-f', '--region', 'cn-chengdu', '--sign-version', 'v4']);
});

test('V4 参数追加在末尾，不改动原有 op 与参数顺序', async () => {
  const { ossArgs } = await import('../lib/agent/setup-deploy.js');
  const args = ossArgs('cp', 'a', 'b');
  assert.deepEqual(args.slice(0, -2), ['oss', 'cp', 'a', 'b'], '原参数原样保留');
  assert.deepEqual(args.slice(-2), ['--sign-version', 'v4'], 'V4 追加在末尾');
});
