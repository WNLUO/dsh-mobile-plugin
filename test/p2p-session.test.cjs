// 2026-11-30：需求变为不接外部组件老形状，助手事件缺 peerKey 一律丢弃，断言同步改。
// 装配缺少端口时结束等待并报告实际不可用原因。
// 需求已确认：P2P 入口始终独立于局域网监听。
// 2026-12-28：后台助手下载完成要通知仍缺助手的会话重新识别并拉起（status 仍不重探）。
'use strict';

// 点对点隧道（P2P）宿主会话的守卫：身份交换、拉起、状态、收尾。
//
// 这一层守的是「插件怎么跟助手说话」，不打真网络：助手是假的，回什么由用例决定。
// 真打洞那段在 Go 的 `p2p` 包里测。

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createP2PSession, STATE, P2P_PORT } = require('../lib/p2p/session.cjs');
const { mountP2P } = require('../lib/p2p/wiring.cjs');
const {
  ASSETS, CHECKSUMS_NAME, MANIFEST_NAME, RELEASE_TAG, TAILCAT_VERSION,
  cachedBinary, ensureTailcatHelper,
} = require('../lib/tailcat/provision.cjs');

/** 一个假助手：把写进来的命令记下来，事件由用例自己喂。 */
function fakeHost() {
  const written = [];
  return {
    written,
    start() {},
    close: async () => {},
    startP2P(options) { written.push({ command: 'p2pStart', ...options }); },
    statusP2P() { written.push({ command: 'p2pStatus' }); },
    stopP2P(peerKey) { written.push({ command: 'p2pStop', peerKey }); },
    newKeysP2P() { written.push({ command: 'p2pKeys' }); },
    status: () => ({ available: true, running: true, ready: true }),
  };
}

function makeSession(state = {}, host = fakeHost()) {
  // 这些用例验「开着时」的行为，辅助函数显式置 true 保证与旧用例一致；
  // 默认开（没写过这一格）另有用例钉住。要测关闭的用例自己传 false 覆盖。
  const saved = { [STATE.enabled]: true, ...state };
  const session = createP2PSession({
    readState: () => saved,
    writeState: (patch) => { Object.assign(saved, patch); },
    localPort: 18787,
    host,
    log: () => {},
  });
  return { session, host, saved };
}

test('没配密钥时不给身份：回 no-identity，并顺手催一次生成', () => {
  const { session, host } = makeSession();
  const reply = session.exchange('peer');
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'no-identity');
  // 催一次是刻意的：下一次开码就能给出来，否则要等用户再点一次。
  assert.ok(host.written.some((item) => item.command === 'p2pKeys'));
});

test('配好密钥后交换：公钥照给，手机那把存下来', () => {
  const { session, saved } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  const reply = session.exchange('phone-public-key');
  assert.equal(reply.ok, true);
  assert.equal(reply.publicKey, 'pub');
  assert.equal(reply.port, P2P_PORT);
  assert.equal(saved[STATE.peerKey], 'phone-public-key');
});

test('助手报上来的密钥对要落进配置（私钥进存储，公钥可以给出去）', () => {
  const { session, saved } = makeSession();
  session._event({ event: 'p2pKeys', private: 'new-priv', public: 'new-pub', port: P2P_PORT });
  assert.equal(saved[STATE.privateKey], 'new-priv');
  assert.equal(saved[STATE.publicKey], 'new-pub');
});

test('拉起隧道：按手机报上来的公钥与候选发命令', async () => {
  const { session, host } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  const pending = session.open({
    // 手机报上来的 `peerKey` 里装的是**电脑自己的公钥**（它拿它认「对面是那台电脑」），
    // 不是对端公钥 —— 早先这一格被直接当成了 WireGuard 对端，电脑于是跟自己握手。
    peerKey: 'computer-self-public-key',
    phonePublicKey: 'phone-public-key',
    candidates: ['203.0.113.1:5000'], localCandidates: ['10.0.0.2:5000'],
  });
  // 助手回一句「起来了」（新版事件带手机公钥，缺了进程层就丢）。
  session._event({ event: 'p2pReady', peerKey: 'phone-public-key', url: 'http://10.99.0.1:48950' });
  const reply = await pending;

  assert.equal(reply.ok, true);
  assert.equal(reply.url, 'http://10.99.0.1:48950');
  const start = host.written.find((item) => item.command === 'p2pStart');
  assert.ok(start, '应当发过 p2pStart');
  assert.equal(start.privateKey, 'priv');
  assert.equal(start.peerKey, 'phone-public-key', '对端必须是手机那把，不是手机报回来的电脑公钥');
  assert.deepEqual(start.peerPublic, ['203.0.113.1:5000']);
  assert.deepEqual(start.peerLocal, ['10.0.0.2:5000']);
  // 两个端口各司其职：listen 是手机在隧道里拨的（固定值），target 是本机插件在听的那个
  // （这次没给，按 0 发 —— 助手会自己判非法，因为电脑侧没有落点就无处转发）。
  assert.equal(start.listenPort, P2P_PORT);
  assert.equal(start.targetPort, 0);
});

test('第二台手机来会合也给它起一条，不再回 busy（一台电脑同时服务多台）', async () => {
  // **决策变了**：这里早先钉的是「第二台手机必须拿到 busy、绝不去抢」。
  // 那个结论成立的前提是「一条隧道只服务一个对端」—— 现在助手侧按手机公钥维护一张隧道表
  // （每条隧道各有独立的用户态网络栈，同一个隧道内端口在各自栈里互不冲突），两台可以并存。
  // 继续回 busy 只会把第二台永远挡在门外，而手机侧已经能把它解释成「另一台占着」，
  // 用户看到的就是「明明没别人在用却说被占用」。
  //
  // 抢这个动作仍然是错的：判据（同一把公钥 + 同一份候选）让每台只碰**自己那一条**，
  // 所以不存在 A 起来 → B 把 A 踢掉 → A 再把 B 踢掉那个死循环；两条并存即可。
  const { session, host } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  const first = session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.1:5000'] });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://10.99.0.1:48950' });
  await first;

  const second = session.open({ phonePublicKey: 'phone-b', candidates: ['203.0.113.2:5000'] });
  session._event({ event: 'p2pReady', peerKey: 'phone-b', url: 'http://10.99.0.2:48950' });
  const reply = await second;

  assert.equal(reply.ok, true, '第二台手机要照常拿到它那条的现状');
  assert.equal(reply.url, 'http://10.99.0.2:48950', '回给它的必须是它自己那条');
  const starts = host.written.filter((item) => item.command === 'p2pStart');
  assert.equal(starts.length, 2, '两台手机各一条隧道');
  assert.equal(starts[0].peerKey, 'phone-a');
  assert.equal(starts[1].peerKey, 'phone-b');
  assert.ok(!host.written.some((item) => item.command === 'p2pStop'), '不许把第一台那条收掉');
});

test('一对多：两台同时会合时，一台的回执不许拿去回另一台', async () => {
  // 等待者早先是「谁在等就全叫醒」——单条隧道时没问题，多台时就成了串台：A 那条
  // `p2pReady` 会把 B 的会合也唤醒，B 拿到的是 A 的地址，然后往一个自己够不到的 URL 上走，
  // 现象是「两台都报会合成功，只有一台真的能用」。所以等待者按公钥认领。
  const { session } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const a = session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.1:5000'] });
  const b = session.open({ phonePublicKey: 'phone-b', candidates: ['203.0.113.2:5000'] });

  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://a', candidates: [] });
  const replyA = await a;
  assert.equal(replyA.url, 'http://a', 'A 拿到的必须是 A 那条');

  // B 此刻还没收到自己的回执：给它一个极短的时间片，确认它确实没被 A 那条唤醒。
  const early = await Promise.race([b.then(() => 'settled'), new Promise((r) => setTimeout(() => r('pending'), 100))]);
  assert.equal(early, 'pending', 'B 不许被 A 的回执唤醒');

  session._event({ event: 'p2pReady', peerKey: 'phone-b', url: 'http://b', candidates: [] });
  const replyB = await b;
  assert.equal(replyB.url, 'http://b', 'B 拿到的必须是 B 那条');
});

test('发起落空的那一台还能再发起，不许永久卡成「正在起」', async () => {
  // `dialing` 是给「命令发出去了、还没回」留的位。发起落空（助手报错，或等回执超时）
  // 必须把它清掉 —— 不清的话这一格永远是「正在发起」，下一轮同候选的会合会被判成
  // 「已经在起，复用」，这台就再也不会重新发起（看起来像隧道卡住了，怎么等都不动）。
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const first = session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.1:5000'] });
  // 助手没答、直接报错：这一轮发起落空（真超时那一支走的是同一处清位，用例不真等 10 秒）。
  session._event({ event: 'error', code: 'p2p-timeout' });
  const reply = await first;
  assert.equal(reply.ok, false, '没打通就如实说没打通');

  // 再一模一样地来一次：必须重新发一条 p2pStart，而不是复用那条从没起来的。
  const again = session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.1:5000'] });
  // 失败命令仍可能迟到；先收停止边界，再发送下一次启动。
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://late', candidates: [] });
  session._event({ event: 'p2pStopped', peerKey: 'phone-a' });
  await Promise.resolve();
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://a', candidates: [] });
  await again;
  const starts = host.written.filter((item) => item.command === 'p2pStart');
  assert.equal(starts.length, 2, '超时之后必须能重新发起');
});

test('一对多：事件按 peerKey 落到各自那一格，互不覆盖', async () => {
  // 这是多台之后最容易出的错：所有事件都写进「全局唯一那一份」，于是第二台的
  // `p2pStatus` 把第一台的状态盖掉。面板于是只能看到最后说话的那台，另一台看起来「没了」。
  const { session } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://a', candidates: ['1.1.1.1:1'] });
  session._event({ event: 'p2pReady', peerKey: 'phone-b', url: 'http://b', candidates: ['2.2.2.2:2'] });
  session._event({ event: 'p2pStatus', peerKey: 'phone-a', running: true, url: 'http://a', path: 'direct', active: true, detail: '' });

  const status = session.status();
  assert.equal(status.path, 'direct', '最近活跃那条（phone-a）走的是老字段');
  const roster = new Map(status.peers.map((item) => [item.peerKey, item]));
  assert.equal(roster.get('phone-a').path, 'direct');
  assert.equal(roster.get('phone-a').active, true);
  assert.equal(roster.get('phone-b').path, 'unknown', 'phone-b 没报过 path，不该被 phone-a 那份覆盖');
  assert.equal(roster.get('phone-b').url, 'http://b');
});

test('需求变为不接外部组件老形状：缺 peerKey 的事件丢弃，不退回最近会合那台', async () => {
  const { session, saved } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const pending = session.open({ phonePublicKey: 'phone-a', candidates: [] });
  // 老助手形状：事件不带公钥。新要求是直接丢，不猜最近那台、也不落匿名槽。
  session._event({ event: 'p2pReady', url: 'http://x', candidates: [] });
  let settled = false;
  pending.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, '缺 peerKey 的 p2pReady 不能唤醒会合');
  session._event({ event: 'p2pStatus', running: true, url: 'http://x', path: 'direct', active: true, detail: '' });
  assert.equal(session.status().ready, false, '缺 peerKey 的状态不能落到最近会合那台');
  assert.equal(session.status().peers.some((item) => !item.peerKey), false, '不落匿名槽');
  // 带公钥的同一条事件才被认领。
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://x', candidates: [] });
  assert.equal((await pending).url, 'http://x');
  assert.equal(saved[STATE.peerKey], 'phone-a');
});

test('需求变为不接外部组件老形状：缺 peerKey 的收尾不再按「全停了」清掉所有台', () => {
  const { session } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://a', candidates: [] });
  session._event({ event: 'p2pReady', peerKey: 'phone-b', url: 'http://b', candidates: [] });
  session._event({ event: 'p2pStopped' }); // 老助手「全停了」形状：丢。
  assert.deepEqual(session.status().peers.map((item) => item.peerKey), ['phone-b', 'phone-a'], '缺标识的收尾不能清掉任何一台');
  session._event({ event: 'p2pStopped', peerKey: 'phone-a' });
  assert.deepEqual(session.status().peers.map((item) => item.peerKey), ['phone-b'], '带公钥只收掉那一台');
});

test('被复用判据挡下的那一台不许改盘上的对端公钥（落盘在复用判定之后）', async () => {
  // 落盘顺序那条坑换了形状还在：早先是「先把手机公钥落盘成 p2pPeerKey，再判 busy」，
  // 于是一台被拒的手机也把盘上那份改了。busy 已经没了，但**顺序本身**仍然要保住 ——
  // 会话一旦把「这次该用谁」先写出去，任何一道门之内的判断都会顺手污染盘上唯一的对端格。
  // 现在盘上只有一格，多台时它记的是「最后真正重开过隧道的那台」，重启后的兜底只对它有效；
  // 其余几台等下一轮会合（60 秒）自动补齐 —— 这是这一版接受的退化，写在这里免得下次当成回归。
  const patches = [];
  const saved = { [STATE.enabled]: true, [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' };
  const host = fakeHost();
  const session = createP2PSession({
    readState: () => saved,
    writeState: (patch) => { patches.push(patch); Object.assign(saved, patch); },
    localPort: 18787,
    host,
    log: () => {},
  });

  const first = session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.1:5000'] });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://10.99.0.1:48950' });
  await first;
  assert.equal(saved[STATE.peerKey], 'phone-a');
  const afterFirst = patches.length;

  // 同一台、同一份候选：走到复用那一支直接返回，一个字节都不该往盘上写。
  await session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.1:5000'] });
  assert.equal(patches.length, afterFirst, '复用这一支不许碰盘');

  // 另一台：它本来就该有自己的那条，落盘改成它是正当的（不是「被拒的那台也写进去」）。
  const second = session.open({ phonePublicKey: 'phone-b', candidates: ['203.0.113.2:5000'] });
  session._event({ event: 'p2pReady', peerKey: 'phone-b', url: 'http://10.99.0.2:48950' });
  await second;
  assert.equal(saved[STATE.peerKey], 'phone-b');
});

test('同一台手机、候选一模一样再来一次不重开（别每分钟踢掉已经打通的洞）', async () => {
  // 判据是「同一把手机公钥 + 同一个候选集合」（决策见 lib/p2p/session.cjs 的 open）。
  // 早先这条只判公钥，连候选变了也复用 —— 那一条是错的，理由见下面「候选变了要重开」。
  // 候选**顺序不同、内容相同**不算变：手机每轮报上来的先后本来就不稳定，按顺序比就是
  // 每轮重开一次，用户感受到的是「网一分钟断一次」。
  const { session, host } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  const first = session.open({
    phonePublicKey: 'phone-a',
    candidates: ['203.0.113.1:5000', '203.0.113.2:5001'],
    localCandidates: ['10.0.0.2:5000'],
  });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://10.99.0.1:48950' });
  await first;

  const again = await session.open({
    phonePublicKey: 'phone-a',
    candidates: ['203.0.113.2:5001', '203.0.113.1:5000'],
    localCandidates: ['10.0.0.2:5000'],
  });
  assert.equal(again.ok, true, '同一份候选要照常回现状');

  const starts = host.written.filter((item) => item.command === 'p2pStart');
  assert.equal(starts.length, 1, '同一把手机公钥 + 同一份候选不该重开');
  assert.ok(!host.written.some((item) => item.command === 'p2pStop'));
});

test('候选真的变了要重开（只听不打起来的隧道拿不到新候选，公网永远往空气里打）', async () => {
  // 电脑第一次常常是在手机还没报出候选时以「只听不打」起来的。之后手机把真实候选报上来，
  // 若判据只看公钥，电脑就一直复用一个没有任何对端地址的隧道 —— 永远不往手机打。
  // 局域网还能通，只因为手机摸得到电脑的内网地址、先从那边打过来了；一到公网就只剩「等待」。
  // 这是这条通道公网打不通的头号原因，所以候选必须进判据。
  const { session, host } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  const first = session.open({ phonePublicKey: 'phone-a', candidates: [] });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://10.99.0.1:48950' });
  await first;

  const second = session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.9:6000'] });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://10.99.0.1:48951', candidates: [] });
  await second;

  const starts = host.written.filter((item) => item.command === 'p2pStart');
  assert.equal(starts.length, 2, '候选从空变成有地址，必须按新候选重开一次');
  assert.deepEqual(starts[1].peerPublic, ['203.0.113.9:6000'], '重开那一发必须带上新候选');
});

test('空隧道表：助手报「一条隧道都没有」时整张表收回，别继续报上一代的直连', async () => {
  const { session } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  session.start();
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://a', candidates: ['203.0.113.1:5000'] });
  session._event({ event: 'p2pStatus', peerKey: 'a', running: true, url: 'http://a', path: 'direct', active: true, detail: '', candidates: [] });
  assert.equal(session.status().path, 'direct');
  assert.equal(session.status().active, true);

  // 助手崩溃重拉：新进程里一条隧道都没有，只能发这条没有 peerKey 的空表状态。
  // 不收回这张表，面板与会合会一直拿着上一代的「直连·已打通」当真的。
  const polling = session.refresh();
  session._event({ event: 'p2pStatus', running: false, url: '', path: 'unknown', active: false, detail: '', candidates: [] });
  const reply = await polling;
  assert.equal(reply.running, false, '轮询那一发要当场拿到「没有隧道」，不能等满超时');
  const status = session.status();
  assert.deepEqual(status.peers, [], '整张表收掉');
  assert.equal(status.ready, false);
  assert.equal(status.path, 'unknown', '不许继续报「直连·已打通」');
  assert.equal(status.active, false);
  await session.stop();
});

test('已打通的直连不拆隧道，但本轮新候选要交给助手原地更新', async () => {
  // IPv6 临时地址轮换、某轮 STUN 只回来一部分，都会让候选集合变；那不该把已经打通的洞拆了
  // 重打。但候选也不能就地丢掉：不交给助手，电脑就一直往上一轮那几个地址打，洞只是「看起来
  // 还通」。助手对同一把手机公钥 + path=direct 的 p2pStart 走的是 UpdateCandidates —— 不换
  // socket、不发停止，只换会合目标，然后照常回一条 p2pReady。
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const first = session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.1:5000'] });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://10.99.0.1:48950', candidates: [] });
  await first;
  session._event({ event: 'p2pStatus', peerKey: 'phone-a', running: true, url: 'http://10.99.0.1:48950', path: 'direct', active: true, detail: '', candidates: [] });

  const again = session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.9:6000'] });
  let settled = false;
  again.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, '候选更新要等助手回执，不能拿旧现状先打发掉');
  assert.equal(session.status().path, 'direct', '等回执期间隧道仍然通着，不能改口成没在跑');
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://10.99.0.1:48950', candidates: [] });
  const reply = await again;

  assert.equal(reply.ok, true);
  const starts = host.written.filter((item) => item.command === 'p2pStart');
  assert.equal(starts.length, 2, '新候选要发一次 p2pStart 交给助手原地更新');
  assert.deepEqual(starts[1].peerPublic, ['203.0.113.9:6000'], '交给助手的必须是这一轮的候选');
  assert.equal(host.written.some((item) => item.command === 'p2pStop'), false, '不许 stop+start 拆掉已打通的直连');
  assert.equal(session.status().path, 'direct', '更新完还是那条直连');

  // 「在跑的就是这一份」要跟着更新：同一份新候选再来一次不该再打扰助手（60 秒心跳不是长轮询）。
  const third = await session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.9:6000'] });
  assert.equal(third.path, 'direct');
  assert.equal(host.written.filter((item) => item.command === 'p2pStart').length, 2, '候选没变就复用，不再发 p2pStart');
  await session.stop();
});

test('状态如实反映「通没通」：打不通时 active 必须是假', async () => {
  const { session } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  session._event({ event: 'p2pStatus', peerKey: 'phone-a', running: true, url: 'http://x', path: 'failed', active: false, detail: '{"error":"nat-blocked"}' });
  const status = session.status();
  assert.equal(status.ready, true);
  assert.equal(status.path, 'failed');
  assert.equal(status.active, false, '打不通时绝不能报成可用');
});

test('打通了 active 才是真', async () => {
  const { session } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  session._event({ event: 'p2pStatus', peerKey: 'phone-a', running: true, url: 'http://x', path: 'direct', active: true, detail: '' });
  const status = session.status();
  assert.equal(status.path, 'direct');
  assert.equal(status.active, true);
});

test('助手报错要落到状态里，别吞掉', () => {
  const { session } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  session._event({ event: 'error', code: 'nat-blocked' });
  assert.equal(session.status().error, 'nat-blocked');
});

test('停掉之后状态回到「没在跑」', async () => {
  const { session } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  session._event({ event: 'p2pStatus', peerKey: 'phone-a', running: true, url: 'http://x', path: 'direct', active: true, detail: '' });
  await session.stop();
  const status = session.status();
  assert.equal(status.ready, false);
  assert.equal(status.active, false);
  assert.equal(status.url, '');
});

test('没找到助手时状态是 available:false + helper-missing，而不是抛错', () => {
  const saved = {};
  const session = createP2PSession({
    readState: () => saved,
    writeState: (patch) => Object.assign(saved, patch),
    localPort: 18787,
    resolveBinary: () => null,
    log: () => {},
  });
  const status = session.status();
  assert.equal(status.available, false);
  assert.equal(status.error, 'helper-missing');
  // 拉起时也不该抛：调用方按「这次没有这条通道」处理。
  assert.equal(session.start(), null);
});

test('后台助手下载完成：先保持 helper-missing，落盘后自动重探并拉起', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p2p-session-wake-'));
  try {
    const platform = 'linux-x64';
    const asset = ASSETS[platform];
    const bytes = Buffer.from(`fake-dsh-tailcat-host-${TAILCAT_VERSION}-${platform}`);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const manifest = {
      version: TAILCAT_VERSION,
      tag: RELEASE_TAG,
      assets: { [platform]: { asset: asset.file, sha256, size: bytes.length } },
    };
    const sums = `${sha256}  ${asset.file}\n`;
    const response = body => ({ ok: true, status: 200, text: async () => body });
    const fetchImpl = async url => {
      if (url.endsWith(`/${MANIFEST_NAME}`)) return response(JSON.stringify(manifest));
      if (url.endsWith(`/${CHECKSUMS_NAME}`)) return response(sums);
      if (url.endsWith(`/${asset.file}`)) {
        return { ok: true, status: 200, headers: { get: () => String(bytes.length) }, body: ReadableStream.from([bytes]) };
      }
      return { ok: false, status: 404 };
    };
    const host = fakeHost();
    let starts = 0;
    const startHost = host.start;
    host.start = () => { starts += 1; startHost(); };
    const saved = { [STATE.enabled]: true };
    const session = createP2PSession({
      readState: () => saved,
      writeState: (patch) => { Object.assign(saved, patch); },
      localPort: 18787,
      host,
      log: () => {},
      resolveBinary: () => cachedBinary({ home, platformId: platform }),
    });
    assert.equal(session.start(), null);
    assert.equal(session.status().error, 'helper-missing');
    assert.equal(starts, 0);

    const result = await ensureTailcatHelper({ home, platformId: platform, baseUrl: 'https://example.test/wake', fetchImpl });
    assert.equal(result.ok, true, result.message || '');
    assert.equal(session.status().available, true, '下载完成通知到达后要重新识别助手');
    assert.equal(session.status().error, '', '找到助手后不能留着旧结论');
    assert.equal(starts, 1, '无需会合或重启，通知后应直接拉起助手');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('关掉开关就不起助手（setEnabled 之后 start 直接回 null）', () => {
  const saved = { [STATE.enabled]: false };
  const session = createP2PSession({
    readState: () => saved,
    writeState: (patch) => Object.assign(saved, patch),
    localPort: 18787,
    resolveBinary: () => '/nonexistent/p2p-host',
    log: () => {},
  });
  assert.equal(session.start(), null);
});

test('挂载层：没端口时不建会话，门面等待结束后报告具体原因', async () => {
  let effectFn = null;
  const door = mountP2P({
    mount: (_label, fn) => { effectFn = fn; return fn(); },
    warn: () => {},
    state: {},
    saveState: () => {},
    localPort: () => 0,
    ctx: { effect: (fn) => fn() },
    name: 'test',
  });
  assert.equal(door.status().error, 'starting');
  assert.equal(door.exchange('x').ok, false);
  assert.equal(await door.open({}), null);
  assert.equal(await door.refresh(), null);
  await new Promise(setImmediate);
  assert.equal(door.status().error, 'local-port-unavailable');
  assert.equal(door.status().ready, false);
  assert.equal(door.exchange('x').error, 'local-port-unavailable');
});

test('挂载层：有端口就建会话，状态门面接得上', () => {
  const door = mountP2P({
    mount: (_label, fn) => fn(),
    warn: () => {},
    state: { [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' },
    saveState: () => {},
    localPort: () => 18787,
    ctx: { effect: (fn) => fn() },
    name: 'test',
    // 钉住「本机没装助手」：不钉的话，开发机上刚好编好了助手，这条用例就会去拉一个
    // 真的子进程，结果取决于这台机器，而不是这段代码。
    resolveBinary: () => null,
  });
  // 会话是异步建好的（Promise.resolve().then），让出一拍。
  return Promise.resolve().then(() => {
    const status = door.status();
    assert.equal(typeof status.available, 'boolean');
    assert.equal(status.available, false, '本机没装助手时就是不可用，这是正常结局');
  });
});

test('挂载层：门面必须带出 P2P 端口常量（会合回包要用，缺了手机就判「这次没有」）', () => {
  const door = mountP2P({
    mount: (_label, fn) => fn(),
    warn: () => {},
    state: {},
    saveState: () => {},
    localPort: () => 0,
    ctx: { effect: (fn) => fn() },
    name: 'test',
  });
  // 这一条是用真实装配出来的门面跑的：早先守卫自己喂了一份带常量的假门面，
  // 于是「真实门面根本没有这个字段」一路绿到了真机上。
  assert.equal(door.constants && door.constants.P2P_PORT, P2P_PORT);
});

// ── 会合那一环：没有它两端都不知道往哪打洞，这条通道一次都连不上 ────────────────

const { createP2PRendezvousHandler, normalizeCandidates } = require('../lib/p2p/rendezvous.cjs');

/**
 * 一个够用的假 req / res。
 *
 * `res` 要真的接住 `writeHead` / `end`：`sendJson` 就是那么写出去的，不去接就等于
 * 「什么都没发」，断言的失败会伪装成「这个 handler 没回包」。
 */
function fakeHttp(body) {
  // 直接给 `body`：`readJsonBody` 见到它就不再走流那一路（省得在这里模拟一个 stream）。
  const req = { headers: {}, body };
  const res = { req
, statusCode: 0, body: null };
  res.writeHead = (status) => { res.statusCode = status; };
  res.end = (chunk) => { res.body = typeof chunk === 'string' ? chunk : Buffer.from(chunk || '').toString('utf8'); };
  return { req, res };
}

test('会合：电脑把自己那份候选回给手机（打洞的起点）', async () => {
  const opened = [];
  const handler = createP2PRendezvousHandler({
    p2p: {
      constants: { P2P_PORT },
      open: async (options) => {
        opened.push(options);
        return { ok: true, url: 'http://10.99.0.1:48950', candidates: ['198.51.100.7:51820'] };
      },
    },
    lanPortInUse: () => 18787,
  });
  const { req, res } = fakeHttp({
    peerKey: 'peer', candidates: ['203.0.113.1:5000'], localCandidates: ['10.0.0.2:5000'],
  });
  // sendJson 直接写到 res 上；这里拦一层看它交了什么。
  const captured = await captureJson(() => handler(null, req, res), res);
  assert.equal(captured.ok, true);
  assert.equal(captured.available, true);
  assert.deepEqual(captured.candidates, ['198.51.100.7:51820'], '电脑必须把自己的候选回去');
  assert.equal(captured.port, P2P_PORT);
  // 手机那份候选与落点端口都传下去了。
  assert.deepEqual(opened[0].candidates, ['203.0.113.1:5000']);
  assert.deepEqual(opened[0].localCandidates, ['10.0.0.2:5000']);
  assert.equal(opened[0].targetPort, 18787);
});

test('会合：手机的公钥要一层层交到会话，并落盘（电脑拿它配对端）', async () => {
  const phoneKey = 'uQ8Z9nq1k7Yb3r5T2mW4xV6cL0aE8hJ1sDfG3kMn5pQ=';
  const opened = [];
  const handler = createP2PRendezvousHandler({
    p2p: {
      constants: { P2P_PORT },
      open: async (options) => {
        opened.push(options);
        return { ok: true, candidates: ['198.51.100.7:51820'] };
      },
    },
    lanPortInUse: () => 18787,
  });
  const { req, res } = fakeHttp({ peerKey: 'computer-self-public-key', phonePublicKey: phoneKey, candidates: [] });
  await captureJson(() => handler(null, req, res), res);
  assert.equal(opened[0].phonePublicKey, phoneKey, '手机公钥要原样交给会话');
  // 手机发回来的 `peerKey` 是**电脑自己的**公钥，绝不能当对端传下去（那一格只配当「对面是谁」的确认）。
  assert.equal(opened[0].peerKey, undefined, '电脑公钥不许被当成对端公钥交给会话');

  // 会话那一头：拿到了就存下来，并且之后拉起隧道用的是它。
  const { session, host, saved } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  const pending = session.open({ phonePublicKey: phoneKey, candidates: ['198.51.100.7:51820'] });
  session._event({ event: 'p2pReady', peerKey: phoneKey, url: 'http://x', candidates: [] });
  await pending;
  assert.equal(saved[STATE.peerKey], phoneKey, '手机公钥必须落盘，进程重启后还得接着用');
  assert.equal(host.written.find((item) => item.command === 'p2pStart').peerKey, phoneKey);
});

test('会合：公钥形状不对一律不收（空白 / 太短 / 太长）', async () => {
  const opened = [];
  const handler = createP2PRendezvousHandler({
    p2p: {
      constants: { P2P_PORT },
      open: async (options) => {
        opened.push(options);
        return { ok: true, candidates: ['198.51.100.7:51820'] };
      },
    },
    lanPortInUse: () => 18787,
  });
  const { req, res } = fakeHttp({ peerKey: 'peer', phonePublicKey: 'not-a-key', candidates: [] });
  await captureJson(() => handler(null, req, res), res);
  assert.equal(opened[0].phonePublicKey, '');
});

test('会合带上设备标识：手机候选缓存按 deviceId 记账，供吊销时精确清除（方案 B）', async () => {
  const opened = [];
  const handler = createP2PRendezvousHandler({
    p2p: {
      constants: { P2P_PORT },
      open: async (options) => {
        opened.push(options);
        return { ok: true, candidates: [] };
      },
    },
    lanPortInUse: () => 18787,
  });
  const { req, res } = fakeHttp({ phonePublicKey: 'phone-a', candidates: ['2001:db8::1:5000'] });
  req.deviceId = 'device-1';
  await captureJson(() => handler(null, req, res), res);
  assert.equal(opened[0].deviceId, 'device-1', '设备标识要交给会话，缓存才知道归哪台设备');
});

test('会合与轮询各等对应操作回执，互不覆盖等待位', async () => {
  // PLUG-17/22：ready 只确认启动，status 只确认查询，不能用同一事件越过操作边界。
  const { session } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const pending = session.open({ phonePublicKey: 'a', candidates: [] });
  let polled = false;
  const polling = session.refresh().then(value => { polled = true; return value; });
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://127.0.0.1:1', candidates: ['1.2.3.4:5'] });
  assert.equal((await pending).ok, true);
  await Promise.resolve();
  assert.equal(polled, false);
  session._event({ event: 'p2pStatus', peerKey: 'a', running: true, url: 'http://127.0.0.1:1', path: 'punching', candidates: [] });
  assert.equal((await polling).ok, true);
  await session.stop();
});

test('状态要能区分「还没人接」与「正在起」（否则面板永远说「正在启动」）', () => {
  const { session } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  // 从没被会合叫起来过：ready 假、started 假 —— 这是「还没有手机来会合」，不是「正在启动」。
  const idle = session.status();
  assert.equal(idle.ready, false);
  assert.equal(idle.started, false);
});

test('起过一次之后 started 要变真（面板据此说「正在打洞」而不是「等人接」）', async () => {
  const { session } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub',
  });
  const pending = session.open({ phonePublicKey: 'a', candidates: [] });
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://x', candidates: [] });
  await pending;
  assert.equal(session.status().started, true);
});

test('会话启动时就催一次密钥对（否则没开过码的机器上这条通道永远是死的）', () => {
  const { session, host } = makeSession({});
  // 没配过密钥：`start()` 应当顺手催一次 `p2pKeys`，而不是等到有人点开二维码才生成。
  session.start();
  assert.ok(host.written.some((item) => item.command === 'p2pKeys'));
});

test('会话：进程重启后能从盘上读回对端公钥（否则配不出设备、永远起不来）', async () => {
  const { session, host } = makeSession({
    [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub', [STATE.peerKey]: 'phoneKeyFromDisk',
  });
  const pending = session.open({ candidates: ['198.51.100.7:51820'] });
  session._event({ event: 'p2pReady', peerKey: 'phoneKeyFromDisk', url: 'http://x', candidates: [] });
  await pending;
  assert.equal(host.written.find((item) => item.command === 'p2pStart').peerKey, 'phoneKeyFromDisk');
});

test('会合：手机没有候选也照接（电脑「只听不打」地起来、把候选报回去）', async () => {
  // 这一条是刻意的：手机第一发本来就可能还没候选（它自己那半边也还没起）。
  // 电脑要是这时拒掉，第一发永远换不到地址，两端谁也不会先开口 —— 死循环。
  const opened = [];
  const handler = createP2PRendezvousHandler({
    p2p: {
      constants: { P2P_PORT },
      open: async (options) => {
        opened.push(options);
        return { ok: true, url: 'http://10.99.0.1:48950', candidates: ['198.51.100.7:51820'] };
      },
    },
    lanPortInUse: () => 18787,
  });
  const { req, res } = fakeHttp({ peerKey: 'peer', candidates: [], localCandidates: [] });
  const captured = await captureJson(() => handler(null, req, res), res);
  assert.equal(captured.ok, true);
  assert.equal(captured.available, true);
  assert.deepEqual(captured.candidates, ['198.51.100.7:51820'], '电脑仍要把自己的候选报回去');
  assert.deepEqual(opened[0].candidates, [], '手机空候选原样传下去');
});

test('会合：这台电脑没这条通道时如实说不可用，不让手机一直等', async () => {
  const handler = createP2PRendezvousHandler({});
  const { req, res } = fakeHttp({ candidates: ['203.0.113.1:5000'] });
  const captured = await captureJson(() => handler(null, req, res), res);
  assert.equal(captured.available, false);
  assert.equal(captured.reason, 'p2p-unavailable');
});

test('会合：落点端口取门面给的，不是硬编码的局域网端口（局域网关着时那个口没人听）', async () => {
  // 隧道会「连上了却毫无反应」的那个坑：局域网关着时局域网端口根本没在监听，隧道照旧往它
  // 转，握手成功、数据一到就断。门面（`lib/p2p/wiring.cjs`）自己知道该转谁，会合这条路
  // 必须用它的答案，而不是自己拿 `lanPortInUse`。
  const opened = [];
  const handler = createP2PRendezvousHandler({
    p2p: {
      constants: { P2P_PORT },
      targetPort: () => 19485,
      open: async (options) => {
        opened.push(options);
        return { ok: true, candidates: [] };
      },
    },
    // 局域网端口那一份是**诱饵**：谁要是回退到它，这条就红。
    lanPortInUse: () => 18787,
  });
  const { req, res } = fakeHttp({ phonePublicKey: 'phoneKey', candidates: ['203.0.113.1:5000'] });
  await captureJson(() => handler(null, req, res), res);
  assert.equal(opened[0].targetPort, 19485, '必须用门面给的落点端口，局域网关着时它才是 webServer.port');
});

test('挂载层：局域网开关不改变独立落点代理', async () => {
  // 样板是直连隧道的 `chooseTailcatTarget`，判据一模一样：两条隧道最终都转给
  // 「手机上那个 API」，只是局域网关着时中间要隔一层打标记的落点代理 —— 裸转 web 端口
  // 是纯 TCP 透传，控制面会把一台已配对的手机当成本机设置页（见 tunnel-forwarder.cjs）。
  let lanOn = true;
  const door = mountP2P({
    mount: (_label, fn) => fn(),
    warn: () => {},
    state: {},
    saveState: () => {},
    localPort: () => 18787,
    lanEnabled: () => lanOn,
    lanPort: () => 18787,
    webPort: () => 19485,
    ctx: { effect: (fn) => fn() },
    name: 'test',
    // 同上：钉住「本机没装助手」，别真拉一个子进程起来。
    resolveBinary: () => null,
  });
  await new Promise((done) => setTimeout(done, 50));
  const before = door.targetPort();
  assert.ok(before > 0);
  assert.notEqual(before, 18787, '局域网开着也不能依赖 LAN 入口');
  // 落点代理的端口是 `listen(0)` 拿的，等一拍。
  await new Promise((done) => setTimeout(done, 50));
  lanOn = false;
  const fallback = door.targetPort();
  assert.equal(fallback, before, '局域网开关不应改变隧道落点');
  assert.notEqual(fallback, 19485, '绝不能裸转宿主 web 端口：那是一条不带转发标记的透传');
});

test('挂载层：没给局域网那几格时退回 localPort（老形状，行为不变）', () => {
  const door = mountP2P({
    mount: (_label, fn) => fn(),
    warn: () => {},
    state: {},
    saveState: () => {},
    localPort: () => 18787,
    ctx: { effect: (fn) => fn() },
    name: 'test',
    resolveBinary: () => null,
  });
  assert.equal(door.targetPort(), 18787);
});

test('会合：助手起不来时也不假装成功', async () => {
  const handler = createP2PRendezvousHandler({
    p2p: { open: async () => ({ ok: false, code: 'nat-blocked' }) },
  });
  const { req, res } = fakeHttp({ candidates: ['203.0.113.1:5000'] });
  const captured = await captureJson(() => handler(null, req, res), res);
  assert.equal(captured.available, false);
  assert.equal(captured.reason, 'nat-blocked');
});

test('候选清洗：坏形状一律丢掉，好形状去重且限量', () => {
  const cleaned = normalizeCandidates([
    '1.2.3.4:5', 'bad!!', '1.2.3.4:5', '[2001:db8::1]:80', 42, '', 'x'.repeat(80),
  ]);
  assert.deepEqual(cleaned, ['1.2.3.4:5', '[2001:db8::1]:80']);
  assert.deepEqual(normalizeCandidates('not-an-array'), []);
  assert.equal(normalizeCandidates(Array.from({ length: 40 }, (_, i) => `10.0.0.${i}:1`)).length, 16);
});

/** 跑一遍 handler，把它写到 res 上的那份 JSON 解出来。 */
async function captureJson(run, res) {
  await run();
  if (!res || !res.body) return {};
  try {
    return JSON.parse(res.body);
  } catch {
    return {};
  }
}

// 内置保底隧道默认开：没写过这一格算开、start 拉起助手；显式关掉才算关。
test('默认开：没写过开关那格也拉起助手，显式关掉才不拉', () => {
  const host = fakeHost();
  const saved = {};
  const session = createP2PSession({
    readState: () => saved,
    writeState: (patch) => { Object.assign(saved, patch); },
    localPort: 18787,
    host,
    log: () => {},
  });
  assert.equal(session.status().enabled, true, '从没写过这一格按默认开');
  assert.notEqual(session.start(), null, '默认开就该拉起助手');
  assert.ok(host.written.some((item) => item.command === 'p2pKeys'));
  assert.equal(session.setEnabled(false), true);
  assert.equal(saved[STATE.enabled], false, '用户显式关掉落 false，重启后保持关');
  assert.equal(session.status().enabled, false);
});

test('显式关掉时不拉助手，状态如实报告关', () => {
  const { session, host } = makeSession({ [STATE.enabled]: false });
  assert.equal(session.status().enabled, false);
  assert.equal(session.start(), null);
  assert.equal(host.written.length, 0, '关着时不许给助手发任何命令');
});

test('总开关：显式开启才拉起助手并落盘，关掉停进程且状态如实', () => {
  const { session, host, saved } = makeSession({ [STATE.enabled]: false });
  assert.equal(session.status().enabled, false);
  assert.equal(session.setEnabled(true), true);
  assert.equal(saved[STATE.enabled], true);
  assert.equal(session.status().enabled, true);
  assert.ok(host.written.some((item) => item.command === 'p2pKeys'), '打开后该拉起助手并催一次密钥');
  assert.equal(session.setEnabled(false), true);
  assert.equal(saved[STATE.enabled], false);
  assert.equal(session.status().enabled, false);
});


test('需求变为不接外部组件老形状：空状态只清报上来的那台，轮询合并等待且单peer停止不结束其他会合', async () => {
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  session.start();
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://a', candidates: [] });
  const first = session.refresh(); const second = session.refresh();
  assert.equal(first, second);
  assert.equal(host.written.filter(row => row.command === 'p2pStatus').length, 1);
  // 需求变为不接外部组件老形状：老助手那条「不带 peerKey 的全停」已被丢弃，新版空状态带公钥。
  session._event({ event: 'p2pStatus', peerKey: 'a', running: false });
  await first;
  assert.deepEqual(session.status().peers, []);
  const a = session.stopPeer('a');
  let completed = false;
  const b = session.open({ phonePublicKey: 'b', candidates: [] }).then(() => { completed = true; });
  session._event({ event: 'p2pStopped', peerKey: 'a' });
  await a; await Promise.resolve();
  assert.equal(completed, false);
  assert.ok(host.written.some(row => row.command === 'p2pStop' && row.peerKey === 'a'));
  session._event({ event: 'p2pReady', peerKey: 'b', url: 'http://b', candidates: [] });
  await b; await session.stop();
});

test('需求变为不接外部组件老形状：带公钥的旧空状态只结束查询，保留在飞候选并等ready', async () => {
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  session.start();
  session._event({ event: 'p2pReady', peerKey: 'old', url: 'http://old', candidates: [] });
  const polling = session.refresh();
  const request = { phonePublicKey: 'a', candidates: ['203.0.113.4:5000'], localCandidates: ['10.0.0.2:5000'] };
  let opened = false;
  const opening = session.open(request).then(reply => { opened = true; return reply; });
  session._event({ event: 'p2pStatus', peerKey: 'old', running: false });
  assert.equal((await polling).running, false);
  await Promise.resolve();
  assert.equal(opened, false);
  assert.deepEqual(session.status().peers.map(peer => peer.peerKey), ['a']);
  let reopened = false;
  const same = session.open(request).then(reply => { reopened = true; return reply; });
  await Promise.resolve();
  assert.equal(reopened, false);
  assert.equal(host.written.filter(row => row.command === 'p2pStart').length, 1, '在飞候选不能被旧空状态清掉而重复启动');
  session._event({ event: 'p2pStatus', peerKey: 'a', running: true, url: 'http://old-a', path: 'direct', active: true });
  await Promise.resolve();
  assert.equal(opened, false, '普通状态不能确认open');
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://new-a', candidates: ['203.0.113.4:5000'] });
  assert.equal((await opening).url, 'http://new-a');
  assert.equal((await same).url, 'http://new-a');
  await session.stop();
});

test('需求变为不接外部组件老形状：普通状态不能确认stop，停止只等对应peer的stopped', async () => {
  const { session } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  session.start();
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://a', candidates: [] });
  let stopped = false;
  const stopping = session.stopPeer('a').then(reply => { stopped = true; return reply; });
  session._event({ event: 'p2pStatus', peerKey: 'a', running: true, url: 'http://a', path: 'direct', active: true });
  // 需求变为不接外部组件老形状：空状态必须带 peerKey，且别台的空状态不结束这台停止。
  session._event({ event: 'p2pStatus', peerKey: 'b', running: false });
  session._event({ event: 'p2pStopped', peerKey: 'b' });
  await Promise.resolve();
  assert.equal(stopped, false);
  session._event({ event: 'p2pStopped', peerKey: 'a' });
  assert.equal((await stopping).running, false);
  await session.stop();
});

test('同peer候选变更排在当前ready后，相同候选共享同一Promise', async () => {
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const aRequest = { phonePublicKey: 'a', candidates: [] };
  const bRequest = { phonePublicKey: 'a', candidates: ['203.0.113.9:5000'] };
  const a = session.open(aRequest);
  assert.equal(session.open(aRequest), a);
  let bDone = false;
  const b = session.open(bRequest);
  b.then(() => { bDone = true; });
  assert.equal(session.open(bRequest), b);
  assert.equal(host.written.filter(row => row.command === 'p2pStart').length, 1);
  session._event({ event: 'p2pStatus', peerKey: 'a', running: true, url: 'http://old', path: 'direct', active: true });
  session._event({ event: 'p2pReady', peerKey: 'other', url: 'http://other', candidates: [] });
  await Promise.resolve();
  assert.equal(bDone, false);
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://a-first', candidates: ['192.168.1.1:41000'] });
  assert.equal((await a).url, 'http://a-first');
  assert.equal(bDone, false);
  const starts = host.written.filter(row => row.command === 'p2pStart');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[0].peerPublic, []);
  assert.deepEqual(starts[1].peerPublic, bRequest.candidates);
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://a-second', candidates: ['192.168.1.1:42000'] });
  const replyB = await b;
  assert.equal(replyB.url, 'http://a-second');
  assert.deepEqual(replyB.candidates, ['192.168.1.1:42000']);
  assert.equal((await session.open(bRequest)).url, 'http://a-second');
  assert.equal(host.written.filter(row => row.command === 'p2pStart').length, 2);
  await session.stop();
});

test('超时启动迟到ready不能完成下一候选，停止边界后才发下一条', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const a = session.open({ phonePublicKey: 'a', candidates: [] });
  let finished = false;
  const b = session.open({ phonePublicKey: 'a', candidates: ['203.0.113.9:5000'] });
  b.then(() => { finished = true; });
  t.mock.timers.tick(10000);
  assert.equal(await a, null);
  assert.ok(host.written.some(row => row.command === 'p2pStop' && row.peerKey === 'a'));
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://late', candidates: [] });
  await Promise.resolve();
  assert.equal(finished, false);
  assert.equal(host.written.filter(row => row.command === 'p2pStart').length, 1);
  session._event({ event: 'p2pStopped', peerKey: 'a' });
  await Promise.resolve();
  assert.equal(host.written.filter(row => row.command === 'p2pStart').length, 2);
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://current', candidates: [] });
  assert.equal((await b).url, 'http://current');
  await session.stop();
});

test('需求变为不接外部组件老形状：启动与停止都超时后，带公钥的空状态触发重试边界，再次会合可自愈', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const first = session.open({ phonePublicKey: 'a', candidates: [] });
  t.mock.timers.tick(10000);
  assert.equal(await first, null);
  t.mock.timers.tick(10000);
  session._event({ event: 'p2pStatus', peerKey: 'a', running: false });
  assert.equal(host.written.filter(row => row.command === 'p2pStop' && row.peerKey === 'a').length, 2);
  const retried = session.open({ phonePublicKey: 'a', candidates: ['203.0.113.9:5000'] });
  let completed = false; retried.then(() => { completed = true; });
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://stale', candidates: [] });
  await Promise.resolve();
  assert.equal(completed, false);
  assert.equal(host.written.filter(row => row.command === 'p2pStart').length, 1);
  session._event({ event: 'p2pStopped', peerKey: 'a' });
  await Promise.resolve();
  assert.equal(host.written.filter(row => row.command === 'p2pStart').length, 2);
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://recovered', candidates: [] });
  assert.equal((await retried).url, 'http://recovered');
  await session.stop();
});

test('停止确认超时后，下一次会合有界重试停止而非永久拒绝', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const first = session.open({ phonePublicKey: 'a', candidates: [] });
  t.mock.timers.tick(10000); assert.equal(await first, null);
  t.mock.timers.tick(10000);
  const retried = session.open({ phonePublicKey: 'a', candidates: [] });
  assert.equal(host.written.filter(row => row.command === 'p2pStop').length, 2);
  session._event({ event: 'p2pStopped', peerKey: 'a' });
  await Promise.resolve();
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://recovered', candidates: [] });
  assert.equal((await retried).url, 'http://recovered');
  await session.stop();
});

test('单peer停止取消自己的启动与队列，不结束别的peer操作', async () => {
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const first = session.open({ phonePublicKey: 'a', candidates: [] });
  const queued = session.open({ phonePublicKey: 'a', candidates: ['203.0.113.9:5000'] });
  let bDone = false;
  const other = session.open({ phonePublicKey: 'b', candidates: [] });
  other.then(() => { bDone = true; });
  const stopping = session.stopPeer('a');
  assert.equal(await first, null);
  assert.equal(await queued, null);
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://late-a', candidates: [] });
  session._event({ event: 'p2pStatus', peerKey: 'a', running: true, url: 'http://late-a' });
  await Promise.resolve();
  assert.equal(bDone, false);
  session._event({ event: 'p2pStopped', peerKey: 'a' });
  assert.equal((await stopping).ok, true);
  await Promise.resolve();
  assert.equal(host.written.filter(row => row.command === 'p2pStart' && row.peerKey === 'a').length, 1);
  session._event({ event: 'p2pReady', peerKey: 'b', url: 'http://b', candidates: [] });
  assert.equal((await other).url, 'http://b');
  await session.stop();
});

test('同候选的失败隧道不复用，重新会合会重新启动该peer', async () => {
  const { session, host } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const first = session.open({ phonePublicKey: 'a', candidates: [] });
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://a', candidates: [] }); await first;
  session._event({ event: 'p2pStatus', peerKey: 'a', running: true, path: 'failed', active: false });
  const second = session.open({ phonePublicKey: 'a', candidates: [] });
  assert.equal(host.written.filter(row => row.command === 'p2pStart').length, 2);
  session._event({ event: 'p2pReady', peerKey: 'a', url: 'http://new', candidates: [] }); await second;
  await session.stop();
});

test('会合把手机候选按公钥落盘并记 deviceId：设备之后能拿缓存反向去拨', async () => {
  const { session, saved } = makeSession({ [STATE.privateKey]: 'priv', [STATE.publicKey]: 'pub' });
  const pending = session.open({
    phonePublicKey: 'phone-a',
    candidates: ['2001:db8::1:5000', '203.0.113.1:5000'],
    localCandidates: ['10.0.0.2:5000'],
    deviceId: 'device-1',
  });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://a', candidates: [] });
  await pending;
  const cache = saved[STATE.phoneCandidates];
  assert.ok(cache && cache['phone-a'], '必须把手机候选存进 relay.json 那一格');
  assert.deepEqual(cache['phone-a'].candidates, ['2001:db8::1:5000', '203.0.113.1:5000']);
  assert.deepEqual(cache['phone-a'].localCandidates, ['10.0.0.2:5000']);
  assert.equal(cache['phone-a'].deviceId, 'device-1');
  assert.ok(cache['phone-a'].seenAt > 0);
  await session.stop();
});

test('手机暂时连不上时，设备用缓存候选反拨（不刷新 seenAt，不自续 TTL）', async () => {
  const oldSeen = Date.now() - 60_000;
  const { session, saved, host } = makeSession({
    [STATE.privateKey]: 'priv',
    [STATE.publicKey]: 'pub',
    [STATE.phoneCandidates]: {
      'phone-a': { candidates: ['2001:db8::1:5000'], localCandidates: [], seenAt: oldSeen, deviceId: 'd1' },
    },
  });
  session.start();
  const tried = session.retryCachedPhones();
  assert.equal(tried, 1, '应拿缓存里的手机候选反拨一次');
  const start = host.written.find((item) => item.command === 'p2pStart');
  assert.ok(start, '缓存拨号必须发 p2pStart');
  assert.equal(start.peerKey, 'phone-a');
  assert.deepEqual(start.peerPublic, ['2001:db8::1:5000']);
  assert.equal(saved[STATE.phoneCandidates]['phone-a'].seenAt, oldSeen, '本机重拨不能刷新 seenAt，否则 TTL 永不过期');
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://a', candidates: [] });
  await session.stop();
});

test('缓存超过 TTL 即作废并停止反拨；未过期且在有效期内的才拨', async () => {
  const now = Date.now();
  const { session, host, saved } = makeSession({
    [STATE.privateKey]: 'priv',
    [STATE.publicKey]: 'pub',
    [STATE.phoneCandidates]: {
      'stale-phone': { candidates: ['2001:db8::dead:5000'], localCandidates: [], seenAt: now - 25 * 3600 * 1000 },
      'fresh-phone': { candidates: ['2001:db8::beef:5000'], localCandidates: [], seenAt: now - 3600 * 1000 },
    },
  });
  session.start();
  assert.equal(session.retryCachedPhones(), 1, '只拨未过期的');
  const starts = host.written.filter((item) => item.command === 'p2pStart');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].peerKey, 'fresh-phone');
  assert.equal(saved[STATE.phoneCandidates]['stale-phone'], undefined, '过期条必须删掉');
  assert.ok(saved[STATE.phoneCandidates]['fresh-phone'], '未过期的留着');
  session._event({ event: 'p2pReady', peerKey: 'fresh-phone', url: 'http://a', candidates: [] });
  await session.stop();
});

test('签发新码/吊销：按 deviceId 清掉缓存的手机候选并收掉它的隧道；全部吊销整份作废', async () => {
  const now = Date.now();
  const { session, host, saved } = makeSession({
    [STATE.privateKey]: 'priv',
    [STATE.publicKey]: 'pub',
    [STATE.phoneCandidates]: {
      'phone-a': { candidates: ['203.0.113.1:5000'], localCandidates: [], seenAt: now, deviceId: 'd1' },
      'phone-b': { candidates: ['203.0.113.2:5000'], localCandidates: [], seenAt: now, deviceId: 'd2' },
    },
  });
  // 先把 phone-a 那条跑起来，吊销时它应该被 stopP2P 收掉。
  const pending = session.open({ phonePublicKey: 'phone-a', candidates: ['203.0.113.1:5000'] });
  session._event({ event: 'p2pReady', peerKey: 'phone-a', url: 'http://a', candidates: [] });
  await pending;
  assert.equal(session.forgetDevice('d1'), 1);
  assert.equal(saved[STATE.phoneCandidates]['phone-a'], undefined, '被吊销那台的候选缓存清掉');
  assert.ok(saved[STATE.phoneCandidates]['phone-b'], '没被吊销的那台不受影响');
  assert.ok(host.written.some((item) => item.command === 'p2pStop' && item.peerKey === 'phone-a'));
  session.forgetAllPhones();
  assert.deepEqual(saved[STATE.phoneCandidates], {}, '全部吊销后整份作废');
  await session.stop();
});
