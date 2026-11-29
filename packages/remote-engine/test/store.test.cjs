// 用途：绑定仓库的增删改查、并发写串行、重新加载与损坏文件处理。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRemoteStore } = require('../store.cjs');

function storeFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-engine-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'remote-computers.json');
}

test('空库读取为空，绑定可增删改查', async (t) => {
  const store = createRemoteStore({ file: storeFile(t) });
  assert.deepEqual(await store.list(), []);
  assert.equal(await store.get('pc-1'), null);

  const binding = { id: 'pc-1', instanceId: 'inst-1', name: '电脑A', routes: [{ url: 'http://127.0.0.1:1', channel: 'lan' }] };
  await store.put(binding);
  assert.deepEqual(await store.get('pc-1'), binding);

  const updated = await store.update('pc-1', () => ({ name: '电脑B' }));
  assert.equal(updated.name, '电脑B');
  assert.equal((await store.get('pc-1')).name, '电脑B');
  assert.equal((await store.list()).length, 1);

  await store.delete('pc-1');
  assert.equal(await store.get('pc-1'), null);
  assert.deepEqual(await store.list(), []);
});

test('重新打开文件仍读得到绑定', async (t) => {
  const file = storeFile(t);
  await createRemoteStore({ file }).put({ instanceId: 'inst-2', name: '电脑B' });
  const reloaded = createRemoteStore({ file });
  assert.equal((await reloaded.get('inst-2')).name, '电脑B');
  assert.equal((await reloaded.list()).length, 1);
});

test('并发写入不互相覆盖', async (t) => {
  const store = createRemoteStore({ file: storeFile(t) });
  await Promise.all(Array.from({ length: 10 }, (_, index) => store.put({ id: `pc-${index}`, instanceId: `inst-${index}` })));
  assert.equal((await store.list()).length, 10);
});

test('损坏文件报错，缺失文件按空库处理', async (t) => {
  const file = storeFile(t);
  fs.writeFileSync(file, '{ not json', 'utf8');
  await assert.rejects(createRemoteStore({ file }).list(), { code: 'remote-store-corrupt' });
  const missing = path.join(path.dirname(file), 'missing.json');
  assert.deepEqual(await createRemoteStore({ file: missing }).list(), []);
});
