// 2026-12-09：配对二维码保留 mqtt 档，wss broker 不再混进 lanUrls 的直连候选。
// MQTT 保底线路守卫：线路形状、transport 归一、topic 派生、信封编解码（含 SSE seq）、broker 断线重连状态机。
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { BROKERS, normalizeBrokerUrl, brokersOf } = require('../lib/mqtt/provision.cjs');
const proto = require('../lib/mqtt/protocol.cjs');
const { createMqttRunner, MAX_BODY_BYTES } = require('../lib/mqtt/runner.cjs');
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
    /** 走完 CONNACK(0) + SUBACK(0x00) 握手。 */
    ready() {
      this.feed([Buffer.from([0x20, 0x02, 0x00, 0x00])]);
      this.feed([Buffer.from([0x90, 0x03, 0x00, 0x01, 0x00])]);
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
    portOf: () => 51887,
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

test('配对二维码：MQTT 只留在 routes，wss broker 不混进 lanUrls 的直连候选', () => {
  const state = {
    name: 'host', instanceId: 'abc123', pairingCode: '123456', pairingTicket: 'x'.repeat(43),
    relayUrl: '', lanEnabled: false, lanPort: 18787,
    zeroNewsUrl: 'https://zero.example.com',
    mqttLines: [{ url: BROKERS[0] }, { url: BROKERS[1] }],
  };
  const { payload } = pairingPayload(state, 18787);
  assert.deepEqual(payload.routes.filter((row) => row.transport === 'mqtt').map((row) => row.url),
    [BROKERS[0], BROKERS[1]], '两条 broker 原样留在 routes');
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

test('换号瞬间在途请求的回包仍发到建连时的 topic（不按新号现算）', async () => {
  let id = 'old-id';
  // 请求进来后、upstream 返回前换号（instanceId 变成新号，但连接还没 rebind、generation 没变）。
  let release;
  const gate = new Promise((r) => { release = r; });
  const upstream = async () => { await gate; return { status: 200, headers: {}, body: Buffer.from('ok') }; };
  const h = makeRunner({ instanceIdOf: () => id, upstream });
  h.runner.start();
  h.sockets.sockets[0].open();
  h.sockets.sockets[0].ready();
  await tick();

  const req = JSON.stringify({ v: 1, id: 'inflight', method: 'GET', path: '/x', headers: {}, body: '' });
  h.sockets.sockets[0].feed([proto.publishPacket(proto.reqTopicOf('old-id'), Buffer.from(req))]);
  await tick();
  id = 'new-id'; // 换号发生
  release();
  await tick();

  const publishes = h.sockets.sockets[0].sent
    .map(b => proto.parsePackets(b).packets[0])
    .filter(p => p && p.type === 3)
    .map(p => proto.publishOf(p));
  const reply = publishes.find(p => {
    try { return JSON.parse(p.payload.toString()).id === 'inflight'; } catch { return false; }
  });
  assert.ok(reply, '在途请求有回包');
  assert.equal(reply.topic, proto.respTopicOf('old-id'), '回包发到建连时的旧 topic，手机还在此监听');
  assert.notEqual(reply.topic, proto.respTopicOf('new-id'), '不是换成新号后现算的 topic');
});

/* ---------- 转发：SSE seq 与 id 隔离 ---------- */

test('请求转发：SSE 按增量分片 seq 递增，多个请求按 id 分开不串', async () => {
  const seen = [];
  const upstream = async (opts) => {
    seen.push(opts);
    if (opts.path === '/sse') {
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        stream: (async function* () {
          yield Buffer.from('data:1\n\n');
          yield Buffer.from('data:2\n\n');
        })(),
      };
    }
    return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
  };
  const { runner, sockets } = makeRunner({ upstream });
  runner.start();
  sockets.sockets[0].open();
  sockets.sockets[0].ready();

  const reqTopic = proto.reqTopicOf('abc123');
  const sse = JSON.stringify({ v: 1, id: 'A', method: 'GET', path: '/sse', headers: { cookie: 'session=test' }, body: '' });
  const plain = JSON.stringify({ v: 1, id: 'B', method: 'POST', path: '/plain', headers: { authorization: 'Bearer y' }, body: Buffer.from('hi').toString('base64') });
  sockets.sockets[0].feed([proto.publishPacket(reqTopic, Buffer.from(sse)), proto.publishPacket(reqTopic, Buffer.from(plain))]);
  await tick();

  const responses = sockets.sockets[0].sent
    .map(buffer => proto.parsePackets(buffer).packets[0])
    .filter(packet => packet && packet.type === 3)
    .map(packet => proto.publishOf(packet))
    .map(pub => ({ topic: pub.topic, message: JSON.parse(pub.payload.toString('utf8')) }));
  assert.ok(responses.every(row => row.topic === proto.respTopicOf('abc123')));

  const a = responses.filter(row => row.message.id === 'A').map(row => row.message);
  const b = responses.filter(row => row.message.id === 'B').map(row => row.message);
  assert.deepEqual(a.map(message => message.seq), [0, 1, 2]);
  assert.deepEqual(a.map(message => message.final), [false, false, true]);
  assert.equal(a[2].body, '');
  assert.equal(b.length, 1);
  assert.equal(b[0].seq, 0);
  assert.equal(b[0].final, true);
  assert.equal(Buffer.from(b[0].body, 'base64').toString(), '{"ok":true}');
  // 头照原样透传，鉴权头没丢；两个请求的头没有互相串。
  const byPath = Object.fromEntries(seen.map(opts => [opts.path, opts.headers]));
  assert.equal(byPath['/sse'].cookie, 'session=test');
  assert.equal(byPath['/plain'].authorization, 'Bearer y');
  assert.equal(byPath['/sse'].authorization, undefined);
});

test('超限正文：请求与响应都回 413，不把大包丢给 broker', async () => {
  const big = Buffer.alloc(MAX_BODY_BYTES + 1, 0x61);
  const upstream = async (opts) => opts.path === '/big'
    ? { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: big }
    : { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
  const { runner, sockets } = makeRunner({ upstream });
  runner.start();
  sockets.sockets[0].open();
  sockets.sockets[0].ready();

  const reqTopic = proto.reqTopicOf('abc123');
  const small = JSON.stringify({ v: 1, id: 'ok', method: 'GET', path: '/small', headers: {}, body: '' });
  const bigReq = JSON.stringify({ v: 1, id: 'bigreq', method: 'POST', path: '/small', headers: {}, body: big.toString('base64') });
  const bigResp = JSON.stringify({ v: 1, id: 'bigresp', method: 'GET', path: '/big', headers: {}, body: '' });
  sockets.sockets[0].feed([
    proto.publishPacket(reqTopic, Buffer.from(small)),
    proto.publishPacket(reqTopic, Buffer.from(bigReq)),
    proto.publishPacket(reqTopic, Buffer.from(bigResp)),
  ]);
  await tick();

  const messages = sockets.sockets[0].sent
    .map(buffer => proto.parsePackets(buffer).packets[0])
    .filter(packet => packet && packet.type === 3)
    .map(packet => proto.publishOf(packet))
    .map(pub => JSON.parse(pub.payload.toString('utf8')));
  const byId = Object.fromEntries(messages.map(message => [message.id, message]));
  assert.equal(byId.ok.status, 200);
  assert.equal(byId.bigreq.status, 413);
  assert.equal(byId.bigresp.status, 413);
  assert.equal(byId.bigreq.final, true);
  assert.equal(byId.bigresp.final, true);
  // 413 的正文是小段纯文本，体积远小于上限。
  assert.ok(Buffer.from(byId.bigresp.body, 'base64').length < 200);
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

test('SSE 途中断线：在途循环立刻退出，上游被收掉', async () => {
  let produced = 0;
  let closed = false;
  let release = () => {};
  const gate = () => new Promise((resolve) => { release = resolve; });
  const upstream = async () => ({
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    stream: (async function* () {
      try {
        for (;;) {
          produced += 1;
          yield Buffer.from(`data:${produced}\n\n`);
          await gate();
        }
      } finally { closed = true; }
    })(),
  });
  const { runner, sockets } = makeRunner({ upstream });
  runner.start();
  sockets.sockets[0].open();
  sockets.sockets[0].ready();

  const request = JSON.stringify({ v: 1, id: 'S', method: 'GET', path: '/sse', headers: {}, body: '' });
  sockets.sockets[0].feed([proto.publishPacket(proto.reqTopicOf('abc123'), Buffer.from(request))]);
  await tick();
  assert.ok(produced >= 1, '先正常吐了一片');

  sockets.sockets[0].drop();
  release();
  await tick();
  assert.equal(closed, true, '断线后在途 SSE 必须立刻退出并收掉上游');
  const after = produced;
  release();
  await tick();
  assert.equal(produced, after, '退出后不再继续读上游');
});
