// 2026-12-01：主端口权限错误（EACCES/EPERM）与占用同口径换号（Windows 系统服务 / 保留段），
// 旧断言「原样抛出」已不成立；固定端口仍保留原端口并报明，见下面的固定端口断言。
// 2026-11-29：换号不再看发现能力；补固定端口与变异断言。
// 原端口优先与配置失效无副作用保持为绑定契约。
// 端口被占用即换一个可用端口；只有用户自己勾了固定端口才保留原端口。
'use strict';
// 需求已确认：原端口优先，已监听且完成发现发布后才能保存新入口。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { canListen, freePort } = require('../lib/relay/port-allocator.cjs');
const { createLanPortPolicy } = require('../lib/relay/lan-port-policy.cjs');
const { bindLanEndpoint } = require('../lib/relay/lan-discovery.cjs');

const busy = () => Object.assign(new Error('occupied'), { code: 'EADDRINUSE' });
function fixture(error = busy(), ready = true) {
  const attempts = []; const stopped = []; const published = [];
  return { attempts, stopped, published, args: {
    requestedPort: 18787, retryDelays: [],
    discovery: { publish: async port => { published.push(port); return ready; }, stop: () => {} },
    createProxy(port) { attempts.push(port); return {
      start: async () => { if (port === 18787) throw error; },
      stop: async () => { stopped.push(port); }, port: () => port || 23456,
    }; },
  } };
}

test('自检仍区分空闲和占用，探测不改配置', async () => {
  const port = await freePort('127.0.0.1');
  assert.ok(await canListen(port, '127.0.0.1'));
  const held = net.createServer();
  await new Promise(resolve => held.listen(port, '127.0.0.1', resolve));
  try { assert.equal(await canListen(port, '127.0.0.1'), false); }
  finally { await new Promise(resolve => held.close(resolve)); }
});

test('原端口可用时只监听原端口；发现失效也保留现有入口', async () => {
  const f = fixture();
  f.args.createProxy = port => ({ start: async () => { f.attempts.push(port); }, stop: async () => {}, port: () => port });
  f.args.discovery.publish = async () => false;
  assert.equal((await bindLanEndpoint(f.args)).port, 18787);
  assert.deepEqual(f.attempts, [18787]);
});

test('端口真被占用就换号并发布实绑端口，不再看有没有已配对设备', async () => {
  const f = fixture();
  assert.equal((await bindLanEndpoint(f.args)).port, 23456);
  assert.deepEqual(f.attempts, [18787, 0]);
  assert.deepEqual(f.published, [23456]);
});

test('权限错误也当端口不可用换号；新入口发布失败就关闭', async () => {
  // 需求 2026-12-01：EACCES/EPERM 与 EADDRINUSE 同口径——系统服务 / 保留段占着主端口时
  // 换号起新入口，而不是把错误原样抛给用户；固定端口仍保留原端口并报明。
  const permission = fixture(Object.assign(new Error('denied'), { code: 'EACCES' }));
  assert.equal((await bindLanEndpoint(permission.args)).port, 23456);
  assert.deepEqual(permission.attempts, [18787, 0]);
  const noDiscovery = fixture(busy(), false);
  await assert.rejects(bindLanEndpoint(noDiscovery.args), /保留原端口/);
  assert.deepEqual(noDiscovery.stopped, [18787, 0]);
});

test('只有显式勾了固定端口，占用时才保留原端口', async () => {
  const f = fixture(busy(), true);
  f.args.lockReason = 'fixed';
  await assert.rejects(bindLanEndpoint(f.args), /已开启固定端口/);
  assert.deepEqual(f.attempts, [18787]);
});

test('变异：把占用也当成锁时，换号断言必须失败', async () => {
  const fs = require('node:fs'); const path = require('node:path'); const Module = require('node:module');
  const file = path.join(__dirname, '../lib/relay/lan-discovery.cjs');
  const source = fs.readFileSync(file, 'utf8').replace('if (lockReason) throw new Error', 'if (true) throw new Error');
  const mutated = { exports: {} };
  new Function('require', 'module', 'exports', source)(Module.createRequire(file), mutated, mutated.exports);
  const original = fixture();
  assert.equal((await bindLanEndpoint(original.args)).port, 23456);
  const blocked = fixture();
  await assert.rejects(mutated.exports.bindLanEndpoint(blocked.args), /已开启固定端口/);
});

test('失效配置不能留下监听或新地址', async () => {
  const f = fixture();
  f.args.isCurrent = () => false;
  await assert.rejects(bindLanEndpoint(f.args), /配置已更新/);
  assert.deepEqual(f.attempts, []);
  assert.deepEqual(f.published, []);
});

test('端口只在监听成功后落盘，重启继续用它，只有 LAN 鉴权才算恢复', () => {
  const state = { lanPort: 18787 }; let saves = 0;
  const policy = createLanPortPolicy({ state, saveState: () => { saves += 1; } });
  for (const mode of ['off', 'connecting', 'error']) policy.apply({ state: mode, port: 23456, requestedPort: 18787 });
  assert.equal(state.lanPort, 18787);
  policy.apply({ state: 'listening', port: 23456, requestedPort: 18787 });
  assert.equal(state.lanPort, 23456); assert.equal(saves, 1);
  policy.apply({ state: 'listening', port: 34567, requestedPort: 18787 });
  assert.equal(state.lanPort, 23456);
  assert.equal(policy.recovery().state, 'awaiting-device');
  policy.noteAuthorized({ headers: { host: '192.168.1.2:23456' } }, 'relay');
  assert.equal(policy.recovery().state, 'awaiting-device');
  policy.noteAuthorized({ headers: { host: '192.168.1.2:23456' } }, 'lan');
  assert.equal(policy.recovery().state, 'verified');
  assert.equal(createLanPortPolicy({ state, saveState: () => {} }).port(), 23456);
});
