// 2026-12-27：reverse.cjs 持久状态与契约 §3 启动配置五项对齐，密钥不进日志/诊断。
// 2026-12-27 需求变更：反向 Tailcat 状态与首次交接（docs/reverse-tailcat-contract.md §4）。
// 覆盖 0600 状态键、事件转接、开关关闭/吊销收尾、公钥核对与 door 门面。
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createReverseTailcat, STATE, publicOfPrivateKey } = require('../lib/tailcat/reverse.cjs');
const { createTailcatSession } = require('../lib/tailcat/session.cjs');
const { mountTailcat } = require('../lib/tailcat/wiring.cjs');
const { reverseStartupConfig } = require('../lib/tailcat/host-process.cjs');

const PRIV = `privkey:${'07'.repeat(32)}`;
const PUB = `nodekey:ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c`;
const ADDR = `tc${'a'.repeat(64)}`;
const EPOCH = 'epoch-1';
const DEVICE = 'device-1';

function harness() {
  const state = {};
  const commands = [];
  const logs = [];
  const host = {
    startReverse: cfg => commands.push({ command: 'reverseStart', ...cfg }),
    stopReverse: () => commands.push({ command: 'reverseStop' }),
    statusReverse: () => commands.push({ command: 'reverseStatus' }),
    newKeysReverse: () => commands.push({ command: 'reverseKeys' }),
  };
  const reverse = createReverseTailcat({
    readState: () => state,
    writeState: patch => { Object.assign(state, patch); return true; },
    getHost: () => host,
    log: message => logs.push(message),
  });
  return { state, commands, logs, host, reverse };
}

test('X25519 私钥能推出 nodekey 公钥，用来核对手机带回的 clientPublicKey', () => {
  assert.equal(publicOfPrivateKey(PRIV), PUB);
  assert.equal(publicOfPrivateKey('privkey:short'), '');
});

test('四格状态落 0600 saveState；reverseKeys 回执持久化私钥并备好公钥', () => {
  const { state, commands, reverse } = harness();
  assert.equal(reverse.setEnabled(true), true);
  assert.equal(state[STATE.enabled], true);
  assert.deepEqual(commands, [{ command: 'reverseKeys' }], '开开关但没密钥时先让助手生成一对');

  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  assert.equal(state[STATE.clientKey], PRIV);
  assert.equal(reverse.publicKeyOf(), PUB);
  assert.equal(reverse.status().enabled, true);
  assert.equal(reverse.status().state, 'stopped');
  assert.equal(reverse.mobileSnapshot().address, undefined, '未交接前不下发 tc… 地址');
});

test('首次交接核对公钥后发 reverseStart；心跳只回契约字段、密钥不进日志', () => {
  const { state, commands, logs, reverse } = harness();
  reverse.setEnabled(true);
  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  commands.length = 0;

  assert.equal(reverse.setHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: `nodekey:${'f'.repeat(64)}` }, DEVICE), false,
    '公钥与本机私钥不符必须拒绝，避免配错白名单');
  assert.equal(reverse.setHandoff({ address: 'http://evil', epoch: EPOCH, clientPublicKey: PUB }, DEVICE), false,
    '地址不作 tc… 严校验必须拒绝');

  assert.equal(reverse.setHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: PUB }, DEVICE), true);
  assert.equal(state[STATE.serverAddress], ADDR);
  assert.equal(state[STATE.epoch], EPOCH);
  assert.equal(state[STATE.deviceId], DEVICE);
  assert.equal(reverse.setHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: PUB }, 'device-2'), false,
    'MVP 单设备：第二台设备不得覆盖属主');
  assert.deepEqual(commands, [{ command: 'reverseStart', address: ADDR, privateKey: PRIV, epoch: EPOCH }]);

  reverse.handleEvent({
    event: 'reverseReady', state: 'connected', path: 'relay', relay: '900',
    epoch: EPOCH, sessions: 2, streams: 1, error: '',
  });
  const snap = reverse.mobileSnapshot();
  assert.deepEqual(snap, {
    enabled: true, state: 'connected', error: '', path: 'relay',
    relay: '900',
    epoch: EPOCH,
    publicKey: PUB, clientPublicKey: PUB, allowedClients: [PUB],
  });
  assert.equal(snap.address, undefined, '心跳快照绝不带手机 tc… 地址');
  assert.equal(reverse.status().publicKey, PUB, 'status 也要暴露非秘密公钥');
  assert.equal(reverse.status().clientPublicKey, PUB);
  assert.equal(reverse.status().relay, '900', 'status 要透传中继区域码供心跳与诊断显示');
  assert.match(snap.clientPublicKey, /^nodekey:[0-9a-f]{64}$/, '白名单公钥只能是 nodekey');
  assert.doesNotMatch(JSON.stringify(snap), /privkey:/, '心跳快照不含私钥');
  for (const key of snap.allowedClients) assert.doesNotMatch(key, /tc|privkey:/, '白名单公钥不得混入 tc… / 私钥');
  assert.equal(reverse.status().path, 'relay');
  for (const line of logs) {
    assert.doesNotMatch(line, /tc|privkey:/, '日志里不许出现 tc… 或私钥');
  }
});

test('开关关闭时交接被拒绝且绝不自动打开开关', () => {
  const { state, commands, reverse } = harness();
  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  commands.length = 0;
  assert.equal(reverse.setHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: PUB }, DEVICE), false);
  assert.equal(state[STATE.enabled], undefined, '交接不能替用户打开开关');
  assert.equal(state[STATE.serverAddress], undefined);
  assert.deepEqual(commands, [], '被拒交接不得触发任何助手命令');
});

test('关闭/吊销后迟到的 reverseKeys 回执不写回密钥也不发命令', () => {
  const { state, commands, reverse } = harness();
  reverse.setEnabled(true);
  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  reverse.revoke();
  commands.length = 0;
  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  assert.equal(state[STATE.clientKey], '');
  assert.deepEqual(commands, []);
});

test('开关关闭与吊销设备都发 reverseStop 并清四格状态、内存状态复位', () => {
  const { state, commands, reverse } = harness();
  reverse.setEnabled(true);
  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  assert.equal(reverse.setHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: PUB }, DEVICE), true);
  reverse.handleEvent({
    event: 'reverseStatus', state: 'connected', path: 'relay', relay: '', epoch: EPOCH, sessions: 2, streams: 3, error: '',
  });
  commands.length = 0;

  assert.equal(reverse.setEnabled(false), true);
  assert.deepEqual(commands, [{ command: 'reverseStop' }]);
  assert.equal(state[STATE.enabled], false);
  assert.equal(state[STATE.clientKey], '');
  assert.equal(state[STATE.serverAddress], '');
  assert.equal(state[STATE.epoch], '');
  assert.equal(state[STATE.deviceId], '');
  assert.deepEqual(reverse.mobileSnapshot(), { enabled: false, state: 'stopped', error: '', path: 'unknown' });

  // 再开再吊销：同样整链收尾。
  reverse.setEnabled(true);
  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  reverse.setHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: PUB }, DEVICE);
  commands.length = 0;
  assert.equal(reverse.revoke(), true);
  assert.deepEqual(commands, [{ command: 'reverseStop' }]);
  assert.equal(state[STATE.serverAddress], '');
});

test('交接先到、密钥后到：reverseKeys 回来后自动补发 reverseStart', () => {
  const { commands, reverse } = harness();
  assert.equal(reverse.setEnabled(true), true);
  assert.equal(reverse.setHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: PUB }, DEVICE), true);
  assert.deepEqual(commands, [{ command: 'reverseKeys' }], '还没私钥时先请求生成');
  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  assert.equal(commands.at(-1).command, 'reverseStart', '密钥齐了自动补发 start');
  assert.equal(commands.at(-1).address, ADDR);
});

test('反向换钥匙：旧 serverAddress 非空时先发 reverseStop 再清 serverAddress/epoch', () => {
  const { state, commands, reverse } = harness();
  reverse.setEnabled(true);
  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  assert.equal(reverse.setHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: PUB }, DEVICE), true);
  commands.length = 0;

  const nextPriv = `privkey:${'09'.repeat(32)}`;
  const nextPub = publicOfPrivateKey(nextPriv);
  reverse.handleEvent({ event: 'reverseKeys', private: nextPriv, public: nextPub });
  assert.equal(commands[0]?.command, 'reverseStop', '换钥匙必须先停旧反向会话');
  assert.equal(state[STATE.clientKey], nextPriv);
  assert.equal(state[STATE.serverAddress], '', '旧 tc… 地址必须清掉');
  assert.equal(state[STATE.epoch], '', '旧代次必须清掉');
  assert.equal(reverse.publicKeyOf(), nextPub);
});

test('会话层把反向事件转给 reverse.cjs，并暴露同一助手句柄', () => {
  const events = [];
  const host = { start: () => {}, status: () => ({ running: true }), close: () => Promise.resolve() };
  const session = createTailcatSession({
    readState: () => ({}),
    writeState: () => true,
    localPort: 12345,
    host,
    onReverseEvent: event => events.push(event),
  });
  session.start();
  assert.equal(session.hostHandle(), host, '反向命令与正向会话共用同一个助手进程');
  session._event({ event: 'reverseReady', state: 'connected', path: 'relay', relay: '', epoch: EPOCH, sessions: 2, streams: 0, error: '' });
  assert.equal(events.length, 1);
  assert.equal(events[0].epoch, EPOCH);
});

test('助手退出/重启回调驱动反向复位与重发', () => {
  let hostOptions;
  let ready = 0;
  let exited = 0;
  const session = createTailcatSession({
    readState: () => ({ tailcatEnabled: true, tailcatAllowedClients: [] }),
    writeState: () => true,
    localPort: 12345,
    createHost: options => {
      hostOptions = options;
      return { start: () => {}, status: () => ({ running: true }), close: () => Promise.resolve() };
    },
    onHostReady: () => { ready += 1; },
    onHostExit: () => { exited += 1; },
  });
  session.start();
  assert.ok(hostOptions, '助手由会话创建');
  hostOptions.onExit();
  assert.equal(exited, 1, '助手退出要复位反向现场');
  session._event({ event: 'ready', address: '' });
  assert.equal(ready, 1, '助手就绪要重发反向会话');
});

test('wiring door 暴露反向状态 / 开关 / 首次交接 / 吊销四个入口', () => {
  const state = {};
  const mount = (label, factory) => {
    if (label === '隧道更新暂停口') factory();
    return { label, start: async () => 41000, port: () => 41000, close() {}, stop() {} };
  };
  const ctx = { effect: fn => { fn(); return () => {}; }, reflect: { provide: () => {} } };
  const door = mountTailcat({
    mount,
    warn: () => {},
    getState: () => state,
    saveState: s => { Object.assign(state, s); },
    lanEnabled: () => false,
    lanPort: () => 0,
    webPort: () => 19387,
    webHost: () => '127.0.0.1',
    hostName: () => 'test-host',
    ctx,
    name: 'test',
  });
  assert.equal(door.reverseStatus().enabled, false);
  assert.equal(door.setReverseEnabled(true), true);
  assert.equal(door.reverseStatus().enabled, true);
  assert.equal(door.setReverseHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: PUB }, DEVICE), true);
  assert.equal(state[STATE.serverAddress], ADDR);
  assert.equal(door.revokeReverse(), true);
  assert.equal(state[STATE.serverAddress], '');
  assert.equal(door.reverseStatus().enabled, false);
});

test('reverse.cjs 的 0600 持久状态喂出契约 §3 启动配置五项，关开关即收回', () => {
  const { state, logs, reverse } = harness();
  reverse.setEnabled(true);
  reverse.handleEvent({ event: 'reverseKeys', private: PRIV, public: PUB });
  assert.equal(reverse.setHandoff({ address: ADDR, epoch: EPOCH, clientPublicKey: PUB }, DEVICE), true);

  const expected = {
    reverseEnabled: true,
    reverseAddress: ADDR,
    reverseClientKey: PRIV,
    reverseRemotePort: 48941,
    reverseEpoch: EPOCH,
  };
  assert.deepEqual(reverseStartupConfig(state), expected, '0600 持久状态直接喂出五项启动配置');
  assert.deepEqual(reverseStartupConfig(reverse.status()), { reverseEnabled: false },
    'status() 是安全投影、不含私钥，材料不齐时只回 disabled，绝不下发半截配置');
  assert.doesNotMatch(JSON.stringify(reverse.mobileSnapshot()), /privkey:/, '手机快照不含私钥');
  assert.doesNotMatch(logs.join('\n'), /privkey:/, '日志不含私钥');

  reverse.setEnabled(false);
  assert.deepEqual(reverseStartupConfig(state), { reverseEnabled: false }, '关开关后不再下发反向五项');
  assert.deepEqual(reverseStartupConfig(reverse.status()), { reverseEnabled: false });
});
