// 2026-12-14：onAuthorized 用守卫认下的凭据记录：换身份过渡期里挂在旧实例号下的设备也要记上
// 「最近连接」，不能再按当前号重查一遍查不到就漏记。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createGuarded } = require('../lib/mobile/guarded.js');

test('守卫在调 onAuthorized 之前已把认下的记录挂到 req.__dshRecord', async () => {
  const oldRecord = { deviceId: 'phone-1', instanceId: 'previous-instance', permissions: [] };
  let seen;
  const guarded = createGuarded({}, () => ({ ok: true, record: oldRecord }), null, {
    onAuthorized: (req) => { seen = req.__dshRecord; },
  });
  let handled = 0;
  await guarded(async () => { handled++; })({ url: '/api/mobile/v1/status', method: 'GET', headers: {} }, { writeHead() {}, end() {} });
  assert.equal(handled, 1);
  assert.equal(seen, oldRecord, '旧号下的记录原样交给 onAuthorized');
});

test('装配层的 onAuthorized 取 req.__dshRecord，不按当前实例号重查凭据库', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  const start = src.indexOf('    onAuthorized: (req) => {');
  const end = src.indexOf('\n    },', start);
  assert.ok(start >= 0 && end > start);
  const hook = src.slice(start, end);
  assert.ok(hook.includes('const record = req.__dshRecord'));
  assert.ok(!hook.includes('credentials.lookup('), '查过一遍的凭据不再按当前号重查（旧号设备会被漏掉）');
  assert.ok(hook.includes('credentials.touch(record'));
});
