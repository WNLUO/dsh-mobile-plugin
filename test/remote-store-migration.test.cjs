'use strict';
// 2026-12-17：写入侧已停止往宿主凭据写远程电脑绑定，读取/迁移分支删除；旧记录不再进本地库。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createRemoteStore } = require('../lib/remote/store.cjs');
const { mountRemoteComputers } = require('../lib/remote/runtime.cjs');

function fileOf(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-migration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'remote-computers.json');
}

function legacyKey(id) {
  return 'dsh-mobile-plugin/remote-computer-' + Buffer.from(id, 'utf8').toString('hex');
}

function grant(id, binding = {}) {
  return {
    kind: 'grant',
    payload: { version: 1, binding: { id, instanceId: 'instance-' + id, name: '旧电脑', tunnelKeys: { p2pPrivateKey: 'private' }, ...binding } },
  };
}

/** 照旧宿主凭据 seam 的形状造假体，记录读取次数，确认迁移入口不再碰它。 */
function legacyProvider(records = {}) {
  const calls = { list: 0, read: 0 };
  return {
    records,
    calls,
    async listRecords() { calls.list += 1; return Object.keys(records).map(key => ({ key, kind: records[key].kind })); },
    async readRecord(key) { calls.read += 1; return records[key]; },
  };
}

test('旧宿主凭据里的电脑绑定不再迁移：本地库为空，凭据接口没被读', async (t) => {
  const credentials = legacyProvider({
    [legacyKey('hostA')]: grant('hostA'),
    [legacyKey('hostB')]: grant('hostB'),
    'other-plugin/api-key': { kind: 'api-key', payload: { value: 'secret' } },
  });
  const store = createRemoteStore({ file: fileOf(t), legacyCredentials: credentials });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(credentials.calls, { list: 0, read: 0 });
  assert.equal(credentials.records[legacyKey('hostA')].kind, 'grant');
  assert.equal(credentials.records['other-plugin/api-key'].kind, 'api-key');
});

test('旧凭据接口报错也不影响本地库读写', async (t) => {
  const credentials = {
    async listRecords() { throw new Error('credentials unavailable'); },
    async readRecord() { throw new Error('credentials unavailable'); },
  };
  const store = createRemoteStore({ file: fileOf(t), legacyCredentials: credentials });
  assert.deepEqual(await store.list(), []);
  await store.put({ id: 'hostA', instanceId: 'instance-hostA' });
  assert.equal((await store.get('hostA')).instanceId, 'instance-hostA');
});

test('运行时挂载不从宿主凭据补绑定，管理清单只看到本地库', async (t) => {
  const previous = process.env.DSH_MOBILE_REMOTE_STORE;
  process.env.DSH_MOBILE_REMOTE_STORE = fileOf(t);
  try {
    const credentials = legacyProvider({ [legacyKey('hostRT')]: grant('hostRT') });
    let credentialReads = 0;
    const effects = [];
    const routes = new Map();
    const ctx = {
      webServer: { port: 34567, host: '127.0.0.1' },
      get(name) { if (name === 'credentials') credentialReads += 1; return null; },
      effect(fn) { effects.push(fn()); },
    };
    mountRemoteComputers({
      ctx,
      state: { instanceId: 'A', name: 'A', enabled: true, relayUrl: 'https://relay.test', relayUrls: ['https://relay.test'], lanEnabled: false },
      credentials: { listRemoteComputers: () => [], revokeDevice: () => 0 },
      registerRoute: row => routes.set(row.path, row.handler),
      lanPortInUse: () => 0,
    });
    const req = new EventEmitter();
    Object.assign(req, { method: 'GET', url: '/api/relay/remote-computers', socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:34567', origin: 'http://127.0.0.1:34567' } });
    req.setEncoding = () => {};
    const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(raw) { this.body = JSON.parse(raw); } };
    await routes.get('/api/relay/remote-computers')(req, res);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.devices, []);
    assert.deepEqual(res.body.authorizedComputers, []);
    assert.equal(credentialReads, 0);
    assert.deepEqual(credentials.calls, { list: 0, read: 0 });
    for (const close of effects) await close();
  } finally {
    if (previous === undefined) delete process.env.DSH_MOBILE_REMOTE_STORE;
    else process.env.DSH_MOBILE_REMOTE_STORE = previous;
  }
});
