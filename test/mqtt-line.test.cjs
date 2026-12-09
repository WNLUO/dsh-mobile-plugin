// MQTT 保底线路守卫：线路形状、transport 归一、topic 派生、信封编解码（含 SSE seq）、broker 断线重连状态机。
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { BROKERS, normalizeBrokerUrl, brokersOf } = require('../lib/mqtt/provision.cjs');
const proto = require('../lib/mqtt/protocol.cjs');
const { createMqttRunner } = require('../lib/mqtt/runner.cjs');
const { providerLinesOf } = require('../lib/relay/provider-lines.cjs');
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
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      sockets.push(this);
    }
    send(data) { this.sent.push(Buffer.from(data)); }
    close() {}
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
});

test('customRoutes 归一保留 mqtt，schema 与 configOf 接纳运行时三格', () => {
  const rows = customRoutesOf([{ url: BROKERS[1], name: ' MQTT ', transport: 'mqtt' }, { url: BROKERS[1], transport: 'mqtt' }]);
  assert.deepEqual(rows, [{ url: BROKERS[1], name: 'MQTT', transport: 'mqtt' }]);
  const config = configOf({ customRoutes: rows, mqttUrl: BROKERS[0], mqttConnected: true, mqttConnectedAt: 1000 });
  assert.deepEqual(config.customRoutes, rows);
  assert.equal(config.mqttUrl, BROKERS[0]);
  assert.equal(config.mqttConnected, true);
  assert.equal(config.mqttConnectedAt, 1000);
  const parsed = RemoteControlSettingsSchema({ ...config, name: '' });
  assert.equal(parsed.customRoutes[0].transport, 'mqtt');
  assert.equal(parsed.mqttConnected, true);
  // 坏值不冒充就绪。
  assert.equal(configOf({ mqttConnected: 'yes', mqttConnectedAt: -1 }).mqttConnected, false);
  assert.equal(configOf({ mqttConnected: true, mqttConnectedAt: -1 }).mqttConnectedAt, 0);
});

test('broker 表有序、可替换，坏地址被规整掉', () => {
  assert.deepEqual(BROKERS, ['wss://broker-cn.emqx.io:8084/mqtt', 'wss://broker.emqx.io:8084/mqtt']);
  assert.equal(normalizeBrokerUrl(' wss://a.example:8084/mqtt '), 'wss://a.example:8084/mqtt');
  assert.equal(normalizeBrokerUrl('https://a.example/mqtt'), '');
  assert.deepEqual(brokersOf(['wss://a.example/mqtt', 'not a url', 'wss://a.example/mqtt']), ['wss://a.example/mqtt']);
  assert.deepEqual(brokersOf([]), BROKERS);
});

/* ---------- topic 与信封 ---------- */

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

/* ---------- 断线重连状态机 ---------- */

test('逐个 broker：第一家拒绝换第二家，连上后断线退避重来，主动停不再连', async () => {
  const { runner, timers, statuses, sockets: fake } = makeRunner();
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
