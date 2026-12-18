// 2026-12-14：mqttFallback 显式关掉保底的守卫——不建连接、不拉清单、清残留状态。
// 2026-12-12：保底线路降级为唤醒/游标通知——只收小通知、不转发本机，QoS1 近端去重、wss 强制。
// MQTT 保底线路守卫：线路形状、transport 归一、topic 派生、信封编解码（含 SSE seq）、broker 断线重连状态机。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { BROKERS, normalizeBrokerUrl, brokersOf } = require('../lib/mqtt/provision.cjs');
const proto = require('../lib/mqtt/protocol.cjs');
const {
  createMqttRunner, isWssUrl, decodeWakeup, wakeupKeyOf,
  KEEPALIVE_SEC, MAX_KEEPALIVE_SEC, MAX_NOTICE_BYTES,
} = require('../lib/mqtt/runner.cjs');
const { providerLinesOf } = require('../lib/relay/provider-lines.cjs');
const { pairingPayload } = require('../lib/relay/pairing-payload.cjs');
const { customRoutesOf, configOf, RemoteControlSettingsSchema } = require('../lib/relay/config-store.js');

const tick = () => new Promise((resolve) => setImmediate(resolve));

/* ---------- 假 WSS 与假定时器：守卫全程不连真网、不真的等退避 ---------- */

function fakeSockets() {
  const sockets = [];
  class FakeWs {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.sent = [];
      this.closed = false;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      sockets.push(this);
    }
    send(data) { this.sent.push(Buffer.from(data)); }
    close() { this.closed = true; }
    terminate() {}
    open() { if (this.onopen) this.onopen(); }
    feed(packets) { if (this.onmessage) this.onmessage({ data: Buffer.concat(packets) }); }
    /** 走完 CONNACK(0) + SUBACK(1) 握手；订阅请求是 QoS1。 */
    ready() {
      this.feed([Buffer.from([0x20, 0x02, 0x00, 0x00])]);
      this.feed([Buffer.from([0x90, 0x03, 0x00, 0x01, 0x01])]);
    }
    /** 模拟 broker 按 QoS1 投递一条通知：flags 0x32 = PUBLISH + QoS1。 */
    publishQos1(topic, payload, packetId = 7, dup = false) {
      const name = Buffer.from(topic, 'utf8');
      const head = Buffer.alloc(2);
      head.writeUInt16BE(name.length, 0);
      const id = Buffer.alloc(2);
      id.writeUInt16BE(packetId, 0);
      const body = Buffer.concat([head, name, id, payload]);
      this.feed([Buffer.concat([
        Buffer.from([dup ? 0x3a : 0x32]),
        proto.encodeRemainingLength(body.length),
        body,
      ])]);
    }
    reject() { this.feed([Buffer.from([0x20, 0x02, 0x00, 0x05])]); }
    drop() { if (this.onclose) this.onclose(); }
  }
  return { FakeWs, sockets };
}

function manualTimers() {
  const jobs = [];
  return {
    setTimer(fn, ms) { const job = { fn, ms }; jobs.push(job); return job; },
    clearTimer(job) { if (!job) return; const i = jobs.indexOf(job); if (i >= 0) jobs.splice(i, 1); },
    fireLast() { const job = jobs.pop(); if (job) job.fn(); },
    pending() { return jobs.slice(); },
  };
}

function makeRunner(extra = {}) {
  const timers = manualTimers();
  const sockets = fakeSockets();
  const statuses = [];
  const runner = createMqttRunner({
    brokers: BROKERS.slice(),
    instanceIdOf: () => 'abc123',
    WebSocketImpl: sockets.FakeWs,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => 1000,
    random: () => 0.5,
    onStatus: (st) => statuses.push(st),
    ...extra,
  });
  return { runner, timers, sockets, statuses };
}

/** CONNECT 里的 keepalive 字段（变量头：2B 协议名长 + 4B MQTT + 1B 级别 + 1B flags + 2B keepalive）。 */
function connectKeepaliveOf(sent) {
  for (const buffer of sent) {
    for (const packet of proto.parsePackets(buffer).packets) {
      if (packet.type !== 1) continue;
      const p = packet.payload;
      return p.readUInt16BE(2 + p.readUInt16BE(0) + 2);
    }
  }
  return -1;
}

/* ---------- 线路形状与归一 ---------- */

test('MQTT 连上时作为队尾 transport:mqtt 线路上报，全断即清空', () => {
  const base = { zeroNewsUrl: 'https://zn.example', frpUrl: 'host.example:7000', customRoutes: [{ url: 'https://a.example', name: '自建', transport: 'tcp' }] };
  const lines = providerLinesOf({ ...base, mqttConnected: true, mqttUrl: BROKERS[0], mqttConnectedAt: 1000 });
  assert.equal(lines[lines.length - 1].url, BROKERS[0]);
  assert.equal(lines[lines.length - 1].name, 'MQTT');
  assert.equal(lines[lines.length - 1].transport, 'mqtt');
  assert.deepEqual(lines.map(line => line.transport), ['http', 'tcp', 'tcp', 'mqtt']);
  // 掉线后三格被清，线路自然消失，其它线路照旧。
  const down = providerLinesOf({ ...base, mqttConnected: false, mqttUrl: '', mqttConnectedAt: 0 });
  assert.equal(down.length, lines.length - 1);
  assert.ok(!down.some(line => line.transport === 'mqtt'));

  // 多节点同时在线：按清单顺序各报一条，名字统一中性（用户不区分平台/国家），全部排在其它线路之后。
  const multi = providerLinesOf({
    ...base,
    mqttConnected: true, mqttUrl: BROKERS[0], mqttConnectedAt: 1000,
    mqttLines: [{ url: BROKERS[0], connectedAt: 1000 }, { url: BROKERS[1], connectedAt: 900 }],
  });
  const mqtt = multi.filter(line => line.transport === 'mqtt');
  assert.deepEqual(mqtt.map(line => line.url), [BROKERS[0], BROKERS[1]]);
  assert.deepEqual(mqtt.map(line => line.name), ['MQTT', 'MQTT']);
  assert.deepEqual(multi.slice(-2), mqtt);
  // 坏行丢掉、重复地址只留一条。
  const dirty = providerLinesOf({ mqttLines: [{ url: BROKERS[0], connectedAt: 1 }, { url: BROKERS[0], connectedAt: 2 }, { url: '' }, null] });
  assert.deepEqual(dirty.map(line => line.url), [BROKERS[0]]);
});

test('配对二维码：MQTT 不进码，wss broker 也不混进 lanUrls 的直连候选', () => {
  const state = {
    name: 'host', instanceId: 'abc123', pairingCode: '123456', pairingTicket: 'x'.repeat(43),
    relayUrl: '', lanEnabled: false, lanPort: 18787,
    zeroNewsUrl: 'https://zero.example.com',
    mqttLines: [{ url: BROKERS[0] }, { url: BROKERS[1] }],
  };
  const { payload } = pairingPayload(state, 18787);
  // 需求变更（2026-12「二维码只带配对入口」）：mqtt 要等配对后起桥，broker 只随心跳 / 总控
  // 下发，不再进配对码，所以这里过滤后必须为空。
  assert.deepEqual((payload.routes ?? []).filter((row) => row.transport === 'mqtt'), [], 'MQTT 不进配对码');
  assert.deepEqual(payload.lanUrls, ['https://zero.example.com'], '真 http 线路照旧进 lanUrls，wss broker 不进');
  assert.ok(payload.lanUrls.every((url) => !url.startsWith('wss://')), 'lanUrls 不许有 wss broker 拨号候选');
});

test('customRoutes 归一保留 mqtt，schema 与 configOf 接纳运行时三格', () => {
  const rows = customRoutesOf([{ url: BROKERS[1], name: ' MQTT ', transport: 'mqtt' }, { url: BROKERS[1], transport: 'mqtt' }]);
  assert.deepEqual(rows, [{ url: BROKERS[1], name: 'MQTT', transport: 'mqtt' }]);
  const config = configOf({
    customRoutes: rows, mqttUrl: BROKERS[0], mqttConnected: true, mqttConnectedAt: 1000,
    mqttLines: [{ url: BROKERS[0], connectedAt: 1000 }, { url: BROKERS[1] }, { url: BROKERS[1] }, { url: '' }],
  });
  assert.deepEqual(config.customRoutes, rows);
  assert.equal(config.mqttUrl, BROKERS[0]);
  assert.equal(config.mqttConnected, true);
  assert.equal(config.mqttConnectedAt, 1000);
  // 多节点清单归一：坏行丢、重复地址去重、缺时刻按 0。
  assert.deepEqual(config.mqttLines, [{ url: BROKERS[0], connectedAt: 1000 }, { url: BROKERS[1], connectedAt: 0 }]);
  const parsed = RemoteControlSettingsSchema({ ...config, name: '' });
  assert.equal(parsed.customRoutes[0].transport, 'mqtt');
  assert.equal(parsed.mqttConnected, true);
  assert.deepEqual(parsed.mqttLines, config.mqttLines);
  // 坏值不冒充就绪。
  assert.equal(configOf({ mqttConnected: 'yes', mqttConnectedAt: -1 }).mqttConnected, false);
  assert.equal(configOf({ mqttConnected: true, mqttConnectedAt: -1 }).mqttConnectedAt, 0);
});

test('mqttFallback：缺省开、显式 false 关，坏值按开且被 schema 拒', () => {
  assert.equal(configOf({}).mqttFallback, true, '老配置与缺项按开');
  assert.equal(configOf({ mqttFallback: 'no' }).mqttFallback, true, '坏值按开');
  assert.equal(configOf({ mqttFallback: false }).mqttFallback, false, '只有显式 false 算关');
  assert.equal(RemoteControlSettingsSchema({}).mqttFallback, true);
  assert.equal(RemoteControlSettingsSchema({ mqttFallback: false }).mqttFallback, false);
  assert.throws(() => RemoteControlSettingsSchema({ mqttFallback: 'no' }), '坏值不能冒充开关');
});

test('broker 表有序、可替换，坏地址被规整掉', () => {
  assert.deepEqual(BROKERS, [
    'wss://broker-cn.emqx.io:8084/mqtt',
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
    'wss://mqtt.eclipseprojects.io:443/mqtt',
    'wss://broker.connectmq.com:8084/mqtt',
    'wss://broker.mqttx.io:8084/mqtt',
    'wss://broker.codenow.cn:8084/mqtt',
  ]);
  assert.equal(normalizeBrokerUrl(' wss://a.example:8084/mqtt '), 'wss://a.example:8084/mqtt');
  assert.equal(normalizeBrokerUrl('https://a.example/mqtt'), '');
  assert.deepEqual(brokersOf(['wss://a.example/mqtt', 'not a url', 'wss://a.example/mqtt']), ['wss://a.example/mqtt']);
  assert.deepEqual(brokersOf([]), BROKERS);
});

/* ---------- topic 与信封 ---------- */

test('未知 broker 归进同一个「其它」组，常驻连接不随清单膨胀', () => {
  const { brokerGroupsOf } = require('../lib/mqtt/provision.cjs');
  // 三个已知平台 + 五个全新地址。
  const groups = brokerGroupsOf([
    'wss://broker-cn.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
    'wss://x1.example/mqtt', 'wss://x2.example/mqtt', 'wss://x3.example/mqtt',
    'wss://x4.example/mqtt', 'wss://x5.example/mqtt',
  ]);
  // 已知三组 + 一个「其它」组 = 4，不是 3+5=8。
  assert.equal(groups.length, 4, '五个新地址只多一个组，不各自成组');
  assert.deepEqual(groups[groups.length - 1], [
    'wss://x1.example/mqtt', 'wss://x2.example/mqtt', 'wss://x3.example/mqtt',
    'wss://x4.example/mqtt', 'wss://x5.example/mqtt',
  ], '新地址全部进「其它」组当候选');
  // 全是未知地址时也是一个组。
  const allNew = brokerGroupsOf(['wss://a.example/mqtt', 'wss://b.example/mqtt']);
  assert.equal(allNew.length, 1);
  assert.deepEqual(allNew[0], ['wss://a.example/mqtt', 'wss://b.example/mqtt']);
});

test('topic 两端各自从 instanceId 派生', () => {
  assert.equal(proto.reqTopicOf('abc123'), 'dsh/abc123/mqtt/req');
  assert.equal(proto.respTopicOf('abc123'), 'dsh/abc123/mqtt/resp');
});

test('请求信封解码：v/id/method/path 缺形状即拒，正文按 base64 还原', () => {
  const good = JSON.stringify({ v: 1, id: 'u-1', method: 'POST', path: '/api/mobile/v1/sessions', headers: { authorization: 'Bearer x' }, body: Buffer.from('密文').toString('base64') });
  const parsed = proto.decodeRequest(good);
  assert.equal(parsed.id, 'u-1');
  assert.equal(parsed.headers.authorization, 'Bearer x');
  assert.equal(parsed.body.toString('utf8'), '密文');
  for (const bad of ['', '{}', JSON.stringify({ ...JSON.parse(good), v: 2 }), JSON.stringify({ ...JSON.parse(good), id: '' }), JSON.stringify({ ...JSON.parse(good), path: 'relative' })]) {
    assert.equal(proto.decodeRequest(bad), null, `坏包必须丢掉：${bad}`);
  }
});

test('响应信封：普通响应一条 final，SSE 多条 seq 递增且末条 final', () => {
  const single = JSON.parse(proto.responseEnvelope({ id: 'u-1', status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":1}'), seq: 0, final: true }));
  assert.equal(single.v, 1);
  assert.equal(single.id, 'u-1');
  assert.equal(single.status, 200);
  assert.equal(single.seq, 0);
  assert.equal(single.final, true);
  assert.equal(Buffer.from(single.body, 'base64').toString(), '{"ok":1}');

  const parts = [
    JSON.parse(proto.responseEnvelope({ id: 'u-2', status: 200, headers: {}, body: Buffer.from('data:1\n\n'), seq: 0, final: false })),
    JSON.parse(proto.responseEnvelope({ id: 'u-2', status: 200, headers: {}, body: Buffer.from('data:2\n\n'), seq: 1, final: false })),
    JSON.parse(proto.responseEnvelope({ id: 'u-2', status: 200, headers: {}, body: Buffer.alloc(0), seq: 2, final: true })),
  ];
  assert.deepEqual(parts.map(part => part.seq), [0, 1, 2]);
  assert.deepEqual(parts.map(part => part.final), [false, false, true]);
  assert.ok(parts.every(part => part.id === 'u-2'));
  assert.equal(parts[2].body, '');
});

test('MQTT 报文编解码：CONNECT/SUBSCRIBE/PUBLISH 可解析，半帧留到下一帧', () => {
  const connect = proto.connectPacket('dsh-abc', 60);
  const subscribe = proto.subscribePacket(1, [proto.reqTopicOf('abc')]);
  const publish = proto.publishPacket(proto.respTopicOf('abc'), Buffer.from('hello'));
  const combined = Buffer.concat([connect, subscribe, publish]);
  const parsed = proto.parsePackets(combined);
  assert.deepEqual(parsed.packets.map(p => p.type), [1, 8, 3]);
  assert.equal(proto.publishOf(parsed.packets[2]).topic, proto.respTopicOf('abc'));
  assert.equal(proto.publishOf(parsed.packets[2]).payload.toString(), 'hello');
  const half = proto.parsePackets(combined.subarray(0, combined.length - 2));
  assert.equal(half.packets.length, 2);
  assert.equal(half.rest.length, publish.length - 2);
  assert.ok(proto.connackOk({ type: 2, payload: Buffer.from([0, 0]) }));
  assert.ok(!proto.connackOk({ type: 2, payload: Buffer.from([0, 5]) }));
  assert.ok(proto.subackOk({ type: 9, payload: Buffer.from([0, 1, 0]) }));
  assert.ok(!proto.subackOk({ type: 9, payload: Buffer.from([0, 1, 0x80]) }));
});

/* ---------- 换号重订阅：stop+start 后按新 instanceId 重算 topic ---------- */

test('换号后重新连接，SUBSCRIBE 用的是新 instanceId 的 topic（旧 topic 不再被订阅）', async () => {
  let id = 'old-id';
  const { runner, sockets } = makeRunner({ instanceIdOf: () => id });
  runner.start();
  sockets.sockets[0].open();
  sockets.sockets[0].ready();
  await tick();
  const firstSub = Buffer.concat(sockets.sockets[0].sent).toString('utf8');
  assert.ok(firstSub.includes(proto.reqTopicOf('old-id')), '旧号时订阅旧 topic');

  // 模拟换号：先 stop 再 start（rebind 的语义），instanceId 已变成新号。
  runner.stop();
  id = 'new-id';
  runner.start();
  const next = sockets.sockets[1];
  assert.ok(next, '重连开了新 socket');
  next.open();
  next.ready();
  await tick();
  const secondSub = Buffer.concat(next.sent).toString('utf8');
  assert.ok(secondSub.includes(proto.reqTopicOf('new-id')), '换号后订阅新 topic');
  assert.ok(!secondSub.includes(proto.reqTopicOf('old-id')), '新连接不再订阅旧 topic');
});

/* ---------- 断线重连状态机 ---------- */

test('逐个 broker：第一家拒绝换第二家，连上后断线退避重来，主动停不再连', async () => {
  // 这一条只验切换状态机，固定用两家，不跟生产候选表的条数绑死。
  const { runner, timers, statuses, sockets: fake } = makeRunner({ brokers: [BROKERS[0], BROKERS[1]] });
  const sockets = fake.sockets;

  runner.start();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, BROKERS[0]);
  sockets[0].open();
  sockets[0].reject(); // CONNACK 非 0 → 换下一家
  await tick();
  assert.equal(sockets.length, 2, '第一家失败必须试第二家');
  assert.equal(sockets[1].url, BROKERS[1]);
  sockets[1].open();
  sockets[1].ready();
  assert.equal(runner.status().ready, true);
  assert.equal(runner.status().brokerUrl, BROKERS[1]);
  assert.equal(runner.status().connectedAt, 1000);
  assert.equal(statuses[statuses.length - 1].ready, true);

  // 断线：立即清掉当前线路并排一次退避重连。
  sockets[1].drop();
  assert.equal(runner.status().ready, false);
  assert.equal(runner.status().brokerUrl, '');
  assert.equal(runner.status().phase, 'error');
  assert.equal(runner.status().retrying, true);
  assert.equal(statuses[statuses.length - 1].ready, false);

  timers.fireLast();
  await tick();
  assert.equal(sockets.length, 3, '退避到点后从头再试第一家');
  assert.equal(sockets[2].url, BROKERS[0]);
  sockets[2].open();
  sockets[2].ready();
  assert.equal(runner.status().ready, true);
  assert.equal(runner.status().brokerUrl, BROKERS[0]);

  // 再次断线，全部 broker 都拒绝：清空线路并继续排下一轮。
  sockets[2].drop();
  timers.fireLast();
  await tick();
  assert.equal(sockets.length, 4, '重连从头先试第一家');
  sockets[3].open();
  sockets[3].reject();
  await tick();
  assert.equal(sockets.length, 5, '第一家又失败才试第二家');
  sockets[4].open();
  sockets[4].reject();
  await tick();
  assert.equal(runner.status().ready, false);
  assert.equal(runner.status().brokerUrl, '');
  assert.equal(runner.status().retrying, true);

  // 主动停：清掉待触发的重连，之后再 firing 也不会冒出新连接。
  const before = sockets.length;
  runner.stop();
  assert.equal(runner.status().phase, 'off');
  assert.equal(timers.pending().length, 0);
  timers.fireLast();
  await tick();
  assert.equal(sockets.length, before, '停掉之后不许再连');
});

test('wss 强制：ws:// 与 tls:// 永不进连接流程，连不上只退避重试', async () => {
  assert.equal(isWssUrl('wss://a.example:8084/mqtt'), true);
  for (const bad of ['ws://a.example/mqtt', 'tls://a.example:8883', 'http://a.example/mqtt', 'mqtt://a.example']) {
    assert.equal(isWssUrl(bad), false, `非 wss 不许连：${bad}`);
  }
  const { runner, timers, sockets } = makeRunner({
    brokers: ['ws://plain.example/mqtt', 'tls://tcp.example/mqtt', 'wss://secure.example/mqtt'],
  });
  runner.start();
  assert.equal(sockets.sockets.length, 1, '只有 wss 那条被拨，明文与裸 TLS 一条都不开');
  assert.equal(sockets.sockets[0].url, 'wss://secure.example/mqtt');
  sockets.sockets[0].open();
  sockets.sockets[0].reject();
  await tick();
  assert.equal(runner.status().retrying, true, '全连不上只排退避，不占端口、不挡其它线路');
  assert.equal(sockets.sockets[1], undefined);
  timers.fireLast();
  await tick();
  assert.equal(sockets.sockets[1].url, 'wss://secure.example/mqtt', '退避后仍只重拨 wss');
  runner.stop();
});

/* ---------- 转发：SSE seq 与 id 隔离 ---------- */

test('唤醒通知：只带会话号与序号，按业务 ID 近端去重后回调一次', async () => {
  const wakeups = [];
  let upstreamCalls = 0;
  const { runner, sockets } = makeRunner({
    onWakeup: (notice) => wakeups.push(notice),
    upstream: async () => { upstreamCalls += 1; return {}; },
  });
  runner.start();
  sockets.sockets[0].open();
  sockets.sockets[0].ready();
  await tick();

  const topic = proto.reqTopicOf('abc123');
  const notice = (sessionId, seq) => Buffer.from(JSON.stringify({ v: 2, sessionId, seq }));
  sockets.sockets[0].publishQos1(topic, notice('s-1', 1), 11);
  sockets.sockets[0].publishQos1(topic, notice('s-1', 1), 12, true); // QoS1 重投，DUP 位也带上
  sockets.sockets[0].publishQos1(topic, notice('s-1', 2), 13);
  sockets.sockets[0].publishQos1(topic, notice('s-2', 1), 14);
  await tick();

  assert.deepEqual(wakeups.map(n => [n.sessionId, n.seq]), [['s-1', 1], ['s-1', 2], ['s-2', 1]]);
  assert.equal(upstreamCalls, 0, '保底线路不再把任何请求转发到本机移动 API');
  assert.equal(runner.status().notificationCount, 3);
  assert.equal(runner.status().duplicateCount, 1);
  assert.equal(runner.status().lastSessionId, 's-2');
  assert.equal(runner.status().lastSeq, 1);
  const acks = sockets.sockets[0].sent
    .flatMap(b => proto.parsePackets(b).packets)
    .filter(p => p.type === 4)
    .map(p => p.payload.readUInt16BE(0));
  assert.deepEqual(acks, [11, 12, 13, 14], '重复包也要回 PUBACK，broker 才不再重投');
});

test('换游标通知同样只回调一次：游标也算业务 ID', async () => {
  const wakeups = [];
  const { runner, sockets } = makeRunner({ onWakeup: (n) => wakeups.push(n) });
  runner.start();
  sockets.sockets[0].open();
  sockets.sockets[0].ready();
  await tick();
  const topic = proto.reqTopicOf('abc123');
  const notice = (sessionId, cursor) => Buffer.from(JSON.stringify({ v: 2, sessionId, cursor }));
  sockets.sockets[0].publishQos1(topic, notice('s-1', 'cursor:9'), 21);
  sockets.sockets[0].publishQos1(topic, notice('s-1', 'cursor:9'), 21, true);
  sockets.sockets[0].publishQos1(topic, notice('s-1', 'cursor:10'), 22);
  await tick();
  assert.deepEqual(wakeups.map(n => n.cursor), ['cursor:9', 'cursor:10']);
  assert.deepEqual(wakeupKeyOf({ sessionId: 's-1', seq: 3, cursor: '' }), 's-1|seq:3');
  assert.equal(decodeWakeup(Buffer.from(JSON.stringify({ v: 2, sessionId: 's-1', seq: 1 }))).seq, 1);
});

test('坏包一律不唤醒：完整请求、超长通知、缺会话/序号都不进回调', async () => {
  const wakeups = [];
  let upstreamCalls = 0;
  const { runner, sockets } = makeRunner({
    onWakeup: (n) => wakeups.push(n),
    upstream: async () => { upstreamCalls += 1; return {}; },
  });
  runner.start();
  sockets.sockets[0].open();
  sockets.sockets[0].ready();
  await tick();

  const topic = proto.reqTopicOf('abc123');
  const fullRequest = JSON.stringify({ v: 1, id: 'u-1', method: 'POST', path: '/api/mobile/v1/session/send', headers: { authorization: 'Bearer x' }, body: 'aGVsbG8=' });
  const noSeq = JSON.stringify({ v: 2, sessionId: 's-1' });
  const noSession = JSON.stringify({ v: 2, seq: 1 });
  const oversized = JSON.stringify({ v: 2, sessionId: 's-1', seq: 1, cursor: 'x'.repeat(MAX_NOTICE_BYTES) });
  const good = JSON.stringify({ v: 2, sessionId: 's-1', seq: 1 });
  for (const [i, payload] of [fullRequest, noSeq, noSession, oversized, good].entries()) {
    sockets.sockets[0].publishQos1(topic, Buffer.from(payload), 30 + i);
  }
  await tick();
  assert.deepEqual(wakeups.map(n => n.seq), [1], '只有合规的小通知被接受');
  assert.equal(upstreamCalls, 0, '完整请求绝不转发本机，哪怕对方还在发老包');
  assert.equal(runner.status().duplicateCount, 0);
  const published = sockets.sockets[0].sent
    .flatMap(b => proto.parsePackets(b).packets)
    .filter(p => p.type === 3);
  assert.equal(published.length, 0, '不再向手机回任何正文/响应');
});

test('保活钳在 60 秒内：注入更大的值也不许越过 NAT 空闲窗', async () => {
  const { runner, sockets } = makeRunner({ keepaliveSec: 600 });
  runner.start();
  sockets.sockets[0].open();
  await tick();
  assert.equal(runner.status().keepaliveSec, MAX_KEEPALIVE_SEC);
  assert.equal(KEEPALIVE_SEC, MAX_KEEPALIVE_SEC);
  assert.equal(connectKeepaliveOf(sockets.sockets[0].sent), 60);
  // SUBSCRIBE 请求 QoS1（载荷最后一字节是 0x01），QoS2 不参与这条线路。
  const subscribe = sockets.sockets[0].sent
    .flatMap(b => proto.parsePackets(b).packets)
    .find(p => p.type === 8);
  assert.equal(subscribe, undefined, '没握手前还不会发 SUBSCRIBE');
  sockets.sockets[0].feed([Buffer.from([0x20, 0x02, 0x00, 0x00])]); // CONNACK
  await tick();
  const subAfter = sockets.sockets[0].sent
    .flatMap(b => proto.parsePackets(b).packets)
    .find(p => p.type === 8);
  assert.ok(subAfter, 'CONNACK 后发了 SUBSCRIBE');
  assert.equal(subAfter.payload[subAfter.payload.length - 1], 0x01, '订阅 QoS1，靠近端去重吸收重复');
  runner.stop();
});

/* ---------- 装配：只保持一条活动会话 ---------- */

function mountHarness() {
  const { mountMqtt } = require('../lib/mqtt/wiring.cjs');
  const sockets = fakeSockets();
  const timers = manualTimers();
  const updates = [];
  let state = { instanceId: 'abc123', lanPort: 51887 };
  const settings = {
    update: async (patch) => { updates.push(patch); state = { ...state, ...patch }; },
  };
  const mountOptions = (extra = {}) => ({
    mount: (_name, factory) => factory(), warn: () => {}, settings, getState: () => state,
    ctx: { effect: (fn) => fn() }, name: 'test',
    WebSocketImpl: sockets.FakeWs, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    now: () => 1000, random: () => 0.5,
    brokerSources: [], // 守卫默认关掉远端拉取，保持确定性；远端刷新另有专门用例注入假源
    ...extra,
  });
  return { mountMqtt, sockets, timers, updates, getState: () => state, mountOptions };
}

test('装配按平台各起一条会话：三家在线，互不重复；清单再长常驻也只 3 条', async () => {
  const h = mountHarness();
  const facade = h.mountMqtt(h.mountOptions());
  // 内置表 8 条，但只有 3 组 → 恒 3 条常驻连接，不随清单膨胀。
  assert.equal(h.sockets.sockets.length, 3, '三个平台组各一条；组内多条只是候选');
  assert.deepEqual(h.sockets.sockets.map(s => s.url), ['wss://broker-cn.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt']);

  for (const socket of h.sockets.sockets) { socket.open(); socket.ready(); }
  await tick();

  const last = h.updates[h.updates.length - 1];
  assert.deepEqual(last.mqttLines.map(line => line.url), [
    'wss://broker-cn.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
  ]);
  assert.equal(last.mqttConnected, true);
  assert.equal(last.mqttUrl, 'wss://broker-cn.emqx.io:8084/mqtt');
  assert.equal(facade.status().connections.length, 3);
  assert.equal(facade.status().brokerUrl, 'wss://broker-cn.emqx.io:8084/mqtt');

  // 断一家只摘它自己那条，其它组不受影响。
  h.sockets.sockets[1].drop();
  await tick();
  const one = h.updates[h.updates.length - 1];
  assert.deepEqual(one.mqttLines.map(line => line.url), [
    'wss://broker-cn.emqx.io:8084/mqtt',
    'wss://test.mosquitto.org:8081/mqtt',
  ]);
  assert.equal(one.mqttConnected, true);
});

test('装配把通知回调透给接线层，状态按通知口径汇总', async () => {
  const h = mountHarness();
  const wakeups = [];
  const facade = h.mountMqtt(h.mountOptions({ onWakeup: (n) => wakeups.push(n) }));
  const first = h.sockets.sockets[0];
  first.open();
  first.ready();
  await tick();
  first.publishQos1(proto.reqTopicOf('abc123'), Buffer.from(JSON.stringify({ v: 2, sessionId: 's-1', seq: 7 })), 41);
  await tick();
  assert.deepEqual(wakeups.map(n => [n.sessionId, n.seq]), [['s-1', 7]]);
  assert.equal(facade.status().notificationCount, 1);
  assert.equal(facade.status().duplicateCount, 0);
  assert.equal(facade.status().peers.reduce((n, p) => n + p.notificationCount, 0), 1);
});

test('换号 rebind：facade.rebind 强制重连，三条会话都按新号重订阅', async () => {
  const h = mountHarness();
  const facade = h.mountMqtt(h.mountOptions());
  const first = h.sockets.sockets.slice(0, 3);
  for (const socket of first) { socket.open(); socket.ready(); }
  await tick();
  assert.ok(first.every(s => Buffer.concat(s.sent).toString('utf8').includes(proto.reqTopicOf('abc123'))));

  // 换号：state 的实例号变了，但旧连接都还在（reconcile 不会动它们）。
  await h.mountOptions().settings.update({ instanceId: 'rotated-id' });
  facade.rebind();
  const fresh = h.sockets.sockets.slice(3);
  assert.equal(fresh.length, 3, 'rebind 先停后起，三条都重建');
  assert.ok(first.every(s => s.closed === true), '旧的三个 socket 必须先关掉');
  for (const socket of fresh) { socket.open(); socket.ready(); }
  await tick();
  assert.ok(fresh.every(s => Buffer.concat(s.sent).toString('utf8').includes(proto.reqTopicOf('rotated-id'))));
  assert.ok(fresh.every(s => !Buffer.concat(s.sent).toString('utf8').includes(proto.reqTopicOf('abc123'))));
});

test('远端清单：装配后拉到新表就停旧起新，按新 broker 重连', async () => {
  const h = mountHarness();
  const remote = JSON.stringify({ schema: 1, brokers: ['wss://cn.emqx.example/mqtt', 'wss://shiftr.example/mqtt'] });
  const facade = h.mountMqtt(h.mountOptions({
    brokerSources: ['https://x.example/list.json'],
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => remote }),
  }));
  // 内置表先起 3 条（装配即在、不被拉取阻塞）。
  assert.equal(h.sockets.sockets.length, 3);
  await tick(); await tick(); await tick();
  const fresh = h.sockets.sockets.slice(3);
  // 远端两张未知平台地址现在同归「其它」组：只建 1 条连接（第一条为候选），不各自成组。
  assert.deepEqual(fresh.map(s => s.url), ['wss://cn.emqx.example/mqtt']);
  assert.deepEqual(facade.status().brokers, ['wss://cn.emqx.example/mqtt', 'wss://shiftr.example/mqtt']);
  // 新连接能正常握手并订阅（旧连接在 connect 中被 generation 作废，不会转发重复请求）。
  for (const socket of fresh) { socket.open(); socket.ready(); }
  await tick();
  assert.ok(fresh.every(s => Buffer.concat(s.sent).toString('utf8').includes(proto.reqTopicOf('abc123'))));
});

test('远端清单定时是循环的：触发一次后会再排下一次', async () => {
  const h = mountHarness();
  h.mountMqtt(h.mountOptions({
    brokerSources: ['https://x.example/list.json'],
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ schema: 1, brokers: require('../lib/mqtt/provision.cjs').BROKERS }) }),
  }));
  await tick(); await tick();
  // 装配后应有一个待触发的刷新定时器（6h）。
  const before = h.timers.pending().filter(j => j.ms > 100000);
  assert.ok(before.length >= 1, '装配后排了刷新定时器');
  // 触发它：回调里应再排一次，而不是到此为止。
  h.timers.fireLast();
  await tick(); await tick();
  const after = h.timers.pending().filter(j => j.ms > 100000);
  assert.ok(after.length >= 1, '定时器触发后又排了下一次，循环刷新不是一次性');
});

test('远端清单：内容没变/拉失败都不重建连接', async () => {
  const h1 = mountHarness();
  const builtin = JSON.stringify({ schema: 1, brokers: require('../lib/mqtt/provision.cjs').BROKERS });
  h1.mountMqtt(h1.mountOptions({
    brokerSources: ['https://x.example/list.json'],
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => builtin }),
  }));
  await tick(); await tick();
  assert.equal(h1.sockets.sockets.length, 3, '内容没变不重建');

  // 拉失败：保留内置表，连接不动。
  const h2 = mountHarness();
  h2.mountMqtt(h2.mountOptions({
    brokerSources: ['https://x.example/list.json'],
    fetchImpl: async () => ({ ok: false, status: 500 }),
  }));
  await tick(); await tick();
  assert.equal(h2.sockets.sockets.length, 3, '拉失败不重建');
  assert.ok(h2.sockets.sockets[0].url.includes('broker-cn.emqx.io'), '仍用内置表的第一个 broker');
});

test('重新装载先停上一代，不留重复订阅', async () => {
  const h = mountHarness();
  h.mountMqtt(h.mountOptions());
  const first = h.sockets.sockets.slice(0, 3);
  for (const socket of first) { socket.open(); socket.ready(); }
  assert.ok(first.every(s => s.closed === false));

  h.mountMqtt(h.mountOptions());
  assert.ok(first.every(s => s.closed === true), '上一代的会话必须先停掉，否则一条请求会被转两遍');
  assert.equal(h.sockets.sockets.length, 6);
});

test('显式关掉保底：不建连接、不拉清单，门面报 off', async () => {
  const h = mountHarness();
  let fetched = false;
  const facade = h.mountMqtt(h.mountOptions({
    enabled: false,
    brokerSources: ['https://x.example/list.json'],
    fetchImpl: async () => { fetched = true; return { ok: false, status: 500 }; },
  }));
  await tick(); await tick();
  assert.equal(h.sockets.sockets.length, 0, '一条 broker 连接都不建');
  assert.equal(fetched, false, '远端清单一次都不拉');
  assert.equal(facade.status().phase, 'off');
  assert.equal(facade.status().ready, false);
  assert.equal(facade.status().brokerUrl, '');
  assert.equal(h.timers.pending().length, 0, '不排任何刷新定时器');
});

test('显式关掉保底：停上一代、清掉残留的线路状态', async () => {
  const h = mountHarness();
  // 上一代连着，relay.json 里留了线路状态。
  h.mountMqtt(h.mountOptions());
  const first = h.sockets.sockets.slice(0, 3);
  for (const socket of first) { socket.open(); socket.ready(); }
  await tick();
  assert.ok(first.every((s) => s.closed === false));

  const facade = h.mountMqtt(h.mountOptions({ enabled: false }));
  assert.ok(first.every((s) => s.closed === true), '上一代的连接必须先停掉');
  const cleared = h.updates[h.updates.length - 1];
  assert.equal(cleared.mqttConnected, false);
  assert.equal(cleared.mqttUrl, '');
  assert.equal(cleared.mqttConnectedAt, 0);
  assert.deepEqual(cleared.mqttLines, [], '残留线路清空，手机不再收到拨不通的候选');
  assert.equal(facade.status().phase, 'off', '门面切到 off，不再报上一代的就绪状态');
});

test('断线后不再回调：在途重投被 generation 作废，近端去重集合不溢出', async () => {
  const wakeups = [];
  const { runner, sockets, timers } = makeRunner({ onWakeup: (n) => wakeups.push(n) });
  runner.start();
  sockets.sockets[0].open();
  sockets.sockets[0].ready();
  await tick();
  const topic = proto.reqTopicOf('abc123');
  const notice = (seq) => Buffer.from(JSON.stringify({ v: 2, sessionId: 's', seq }));
  for (let i = 1; i <= 600; i += 1) sockets.sockets[0].publishQos1(topic, notice(i), i);
  await tick();
  assert.equal(wakeups.length, 600, '去重集合有上限后仍逐条收新序号，不因上限卡死');
  const before = wakeups.length;
  sockets.sockets[0].drop();
  await tick();
  sockets.sockets[0].publishQos1(topic, notice(601), 601);
  await tick();
  assert.equal(wakeups.length, before, '断线后旧代投递不再回调');
  timers.fireLast();
  await tick();
  assert.equal(sockets.sockets.length >= 2, true);
  runner.stop();
});

test('装配层把 MQTT 唤醒接到镜像补推：有会话号定点推，没有则走合流全量', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  assert.match(source, /onMqttWakeup/);
  assert.match(source, /mountMqtt\(\{[\s\S]{0,400}?onWakeup: onMqttWakeup/);
  assert.match(source, /enabled: settings\.get\(\)\.mqttFallback !== false/);
  assert.match(source, /mirror\.pushMirror\(\[sessionId\]\)/);
  assert.match(source, /mirror\.pushMirror\(\)/);
  assert.doesNotMatch(source, /onWakeup:\s*\(\)\s*=>\s*\{\}/);
});
