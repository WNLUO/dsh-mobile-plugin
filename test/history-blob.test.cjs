'use strict';

/**
 * 加密历史 blob（宿主侧）：HK 生成、信封封/解、creds 形状、proto1 跳过、无 HK 不推。
 *
 * 规格见 /tmp/dsh-blob-spec.md 第 2、6 节。这里钉住插件这一侧的契约，与 App 侧的
 * `app/scripts/test-history-blob.js` 用同一套信封口径（AES-256-GCM，AAD
 * `dsh-history-v1|<scope>|<key>`，外层 `{v,z,n,c}`）。
 *
 * 一条总原则：**加法**。开关关 / 没有 HK 时，现有镜像推送行为一个字节都不许变。
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// relay.json 的落盘路径在 require core 时定下来，所以 DSH_HOME 必须先设。
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-blob-'));
process.env.DSH_HOME = HOME;

const core = require('../lib/relay/core.js');
const {
  sealHistoryBlob,
  openHistoryBlob,
  envelopeCipher,
  isBlobEligible,
  buildBlobPuts,
} = require('../lib/mirror/history-blob.cjs');
const {
  createMirrorPusher,
  BLOB_TTL_DEFAULT_MS,
  BLOB_RENEW_INTERVAL_MS,
  renewIntervalMsOf,
} = require('../lib/mirror/pusher.cjs');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const newHk = () => crypto.randomBytes(32).toString('base64url');
const flush = async (turns = 30) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('HK 惰性生成一次、稳定、落盘可还原', () => {
  const state = core.defaultState();
  assert.equal(state.historyKey, '', '默认状态里 historyKey 是空串（不能预置随机值，否则每次重启换钥）');
  const first = core.ensureHistoryKey(state);
  assert.equal(typeof first, 'string');
  assert.match(first, /^[A-Za-z0-9_-]{43}$/, '32 字节 base64url 必须是 43 个无补位字符');
  assert.equal(core.ensureHistoryKey(state), first, '再次取值必须返回同一把（稳定）');
  assert.equal(state.historyKey, first, '取值器要把它落到 state 上');

  // 落盘：新起一份 state 从 relay.json 读回来，密钥还在（重启后仍能解旧 blob）。
  const reloaded = core.loadState();
  assert.equal(reloaded.historyKey, first, 'HK 必须持久化到 relay.json');
});

test('信封封/解往返：逐字节一致，AAD 差一个字节就解不开', () => {
  const hk = newHk();
  const plain = {
    sessionId: 'sess-1',
    seq: 7,
    updatedAt: 1700000000000,
    messages: [{ seq: 1, role: 'user', text: '你好' }, { seq: 7, role: 'assistant', text: '在的' }],
  };
  const envelopeJson = sealHistoryBlob(hk, 'messages', 'sess-1', plain);
  const envelope = JSON.parse(envelopeJson);
  assert.deepEqual(Object.keys(envelope).sort(), ['c', 'n', 'v', 'z'], '外层信封形状固定为 {v,z,n,c}');
  assert.equal(envelope.v, 1);
  assert.equal(envelope.z, 0, '未压缩，z 恒为 0');

  assert.deepEqual(openHistoryBlob(hk, 'messages', 'sess-1', envelopeJson), plain, '解回来必须与明文逐字段一致');

  // AAD 参与认证：scope 或 key 差一个字节都必须失败（不能悄悄解出半截）。
  assert.throws(() => openHistoryBlob(hk, 'messages', 'sess-2', envelopeJson), 'key 不符必须解不开');
  assert.throws(() => openHistoryBlob(hk, 'file', 'sess-1', envelopeJson), 'scope 不符必须解不开');
  assert.throws(() => openHistoryBlob(newHk(), 'messages', 'sess-1', envelopeJson), '换一把 HK 必须解不开');
});

test('cipher 是信封 JSON 的 base64url（中转只当不透明字节存）', () => {
  const hk = newHk();
  const envelopeJson = sealHistoryBlob(hk, 'messages', 'k', { sessionId: 'k', seq: 0, updatedAt: 0, messages: [] });
  const cipher = envelopeCipher(envelopeJson);
  // 中转拿到 cipher 解 base64url 就是信封字节，再按 UTF-8 读回来应等于原信封 JSON。
  assert.equal(Buffer.from(cipher, 'base64url').toString('utf8'), envelopeJson);
  // 而 blobPut 帧里的 cipher 解出来能直接喂 openHistoryBlob。
  assert.deepEqual(openHistoryBlob(hk, 'messages', 'k', Buffer.from(cipher, 'base64url').toString('utf8')), {
    sessionId: 'k', seq: 0, updatedAt: 0, messages: [],
  });
});

test('creds 形状：只取 sha256 hex 串，丢对象外壳与 expiresAt', () => {
  const hk = newHk();
  const hashA = sha256('dshc_aaa');
  const hashB = sha256('dshc_bbb');
  const payload = {
    sessions: { items: [{ sessionId: 'sess-1', updatedAt: 42 }] },
    messages: {
      'sess-1': { ok: true, items: [{ seq: 3, role: 'user', text: 'hi' }], lastSeq: 3 },
    },
  };
  const frames = buildBlobPuts(payload, hk, [{ hash: hashA }, { hash: hashB, expiresAt: 123 }]);
  assert.equal(frames.length, 1);
  const frame = frames[0];
  assert.equal(frame.scope, 'messages');
  assert.equal(frame.key, 'sess-1');
  assert.deepEqual(frame.creds, [hashA, hashB], 'creds 必须是 sha256 hex 串数组，不带对象/过期时间');
  assert.equal(typeof frame.cipher, 'string');

  const plain = openHistoryBlob(hk, 'messages', 'sess-1', Buffer.from(frame.cipher, 'base64url').toString('utf8'));
  assert.equal(plain.sessionId, 'sess-1');
  assert.equal(plain.seq, 3, 'seq 取 lastSeq（消息水位）');
  assert.equal(plain.updatedAt, 42, 'updatedAt 取会话清单那一行');
  assert.deepEqual(plain.messages, [{ seq: 3, role: 'user', text: 'hi' }]);
});

test('proto1 会话一律不入 blob，v2 与未标协议的照常入', () => {
  assert.equal(isBlobEligible({ ok: true, items: [], proto: 1 }), false);
  assert.equal(isBlobEligible({ ok: true, items: [], proto: '1' }), false);
  assert.equal(isBlobEligible({ ok: true, items: [] }), true);
  assert.equal(isBlobEligible({ ok: true, items: [], proto: 2 }), true);

  const hk = newHk();
  const payload = {
    sessions: { items: [{ sessionId: 'v2', updatedAt: 1 }, { sessionId: 'old', updatedAt: 2 }] },
    messages: {
      v2: { ok: true, items: [{ seq: 1 }], lastSeq: 1 },
      old: { ok: true, items: [{ seq: 1 }], lastSeq: 1, proto: 1 },
    },
  };
  const frames = buildBlobPuts(payload, hk, []);
  assert.deepEqual(frames.map((f) => f.key), ['v2'], 'proto1 的 old 必须被跳过');
  // 读不到正文（ok:false / 无 items）的会话也不该硬造一条空 blob。
  const noBody = buildBlobPuts({ messages: { x: { ok: false } } }, hk, []);
  assert.deepEqual(noBody, []);
});

test('没有 HK 时一条 blob 都不发', () => {
  const payload = {
    sessions: { items: [{ sessionId: 'sess-1', updatedAt: 1 }] },
    messages: { 'sess-1': { ok: true, items: [{ seq: 1 }], lastSeq: 1 } },
  };
  assert.deepEqual(buildBlobPuts(payload, '', [{ hash: sha256('x') }]), []);
  assert.deepEqual(buildBlobPuts(payload, undefined, []), []);
});

/* ── 与镜像推送的接线：HK 有就推、没有就一条不提 ────────────────────── */

const mkItem = ({ sessionId, running, updatedAt }) => ({
  sessionId, cwd: '/ws/a', updatedAt, running, blank: false, projections: { values: { title: sessionId } },
});

function fakeCtx(state) {
  const passthrough = (overrides) => new Proxy(overrides, {
    get(target, prop) {
      if (prop in target || typeof prop !== 'string') return target[prop];
      return async () => ({ result: { ok: true, value: {} } });
    },
  });
  return {
    apiProxy: {
      sessions: passthrough({
        list: async () => ({ result: { ok: true, value: { items: state.items } } }),
        history: async () => ({ result: { ok: true, value: { events: [] } } }),
        projections: async () => ({ result: { ok: true, value: { values: {} } } }),
      }),
      workspace: passthrough({
        list: async () => ({ result: { ok: true, value: { items: [{ workspaceId: 'w1', path: '/ws/a', title: 'a', sessionIds: [] }], archivedSessionIds: [] } } }),
      }),
      events: { mux: async function* () { await new Promise(() => {}); } },
    },
  };
}

/** 推一次整批镜像，返回 sidecar 收到的 sync 与 blob 两类帧。 */
async function pushOnce({ getHistoryKey }) {
  const previousHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-blob-push-'));
  process.env.DSH_HOME = home;
  try {
    const pushed = [];
    const blobs = [];
    const pusher = createMirrorPusher({
      ctx: fakeCtx({ items: [mkItem({ sessionId: 'sess-run', running: true, updatedAt: Date.now() })] }),
      tunnelConnected: () => true,
      getSidecar: () => ({
        pushSync: async (payload) => { pushed.push(payload); },
        pushBlob: async (frame) => { blobs.push(frame); },
      }),
      credentialDigests: () => [{ hash: sha256('dshc_x') }],
      getHistoryKey,
    });
    await pusher.pushMirror();
    await flush();
    return { pushed, blobs };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
}

test('镜像推送时带着 HK 会为含正文的会话发 blobPut 帧', async () => {
  const hk = newHk();
  const { pushed, blobs } = await pushOnce({ getHistoryKey: () => hk });
  assert.ok(pushed.length > 0, '镜像照常推');
  assert.ok(blobs.length > 0, '有 HK 时应发 blobPut');
  const frame = blobs.find((entry) => entry.key === 'sess-run');
  assert.ok(frame, '应包含这次推送里的会话');
  assert.equal(frame.scope, 'messages');
  assert.deepEqual(frame.creds, [sha256('dshc_x')], 'creds 复用镜像那份设备凭据摘要');
  const plain = openHistoryBlob(hk, 'messages', 'sess-run', Buffer.from(frame.cipher, 'base64url').toString('utf8'));
  assert.equal(plain.sessionId, 'sess-run');
  assert.ok(Array.isArray(plain.messages));
});

test('没有 HK 时镜像照推、但一条 blobPut 都不发（关/无钥行为不变）', async () => {
  const { pushed, blobs } = await pushOnce({ getHistoryKey: () => '' });
  assert.ok(pushed.length > 0, '没有 HK 不许影响镜像推送');
  assert.equal(blobs.length, 0, '没有 HK 时不该发任何 blobPut');
});

/* ── 静置 blob 的续期：不重传正文，只把中转那条的 TTL 推到现在 ─────── */

test('静置会话按 TTL/3 补 creds-only 续期，内容没变不重传正文', async () => {
  assert.equal(BLOB_TTL_DEFAULT_MS, 7 * 24 * 60 * 60 * 1000, '跟的是中转 BLOB_TTL_SECONDS 的默认值');
  assert.equal(BLOB_RENEW_INTERVAL_MS, Math.floor(BLOB_TTL_DEFAULT_MS / 3), '续期节拍是 TTL 的 1/3');

  const previousHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-blob-renew-'));
  process.env.DSH_HOME = home;
  try {
    const blobs = [];
    const hk = newHk();
    const pusher = createMirrorPusher({
      ctx: fakeCtx({ items: [mkItem({ sessionId: 'sess-idle', running: true, updatedAt: Date.now() })] }),
      tunnelConnected: () => true,
      getSidecar: () => ({
        pushSync: async () => {},
        pushBlob: async (frame) => { blobs.push(frame); },
      }),
      credentialDigests: () => [{ hash: sha256('dshc_x') }],
      getHistoryKey: () => hk,
      // 测试缝：把节拍压到几毫秒，隔一会儿再推同一份内容就该补一发续期。
      blobRenewIntervalMs: 5,
    });
    await pusher.pushMirror();
    await flush();
    assert.equal(blobs.filter((frame) => frame.cipher !== '').length, 1, '第一次推的是正文');
    assert.equal(blobs.find((frame) => frame.cipher !== '').key, 'sess-idle');
    await new Promise((resolve) => setTimeout(resolve, 10));

    // 同一份内容再推一次：清单/正文都判重跳过，但 blob 那一轮要补续期。
    await pusher.pushMirror(['sess-idle']);
    await flush();
    assert.equal(blobs.filter((frame) => frame.cipher !== '').length, 1, '正文只传过第一次，续期不重传');
    const renewals = blobs.filter((frame) => frame.cipher === '');
    assert.ok(renewals.length >= 1, '内容没变也要把中转那条的计时推到现在');
    assert.deepEqual(renewals[renewals.length - 1], {
      scope: 'messages',
      key: 'sess-idle',
      creds: [sha256('dshc_x')],
      cipher: '',
    }, '续期只换元数据（空 cipher），不重传正文');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

test('离上次推送还没到一个续期节拍时，不补发 creds-only', async () => {
  const previousHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-blob-renew-off-'));
  process.env.DSH_HOME = home;
  try {
    const blobs = [];
    const hk = newHk();
    const pusher = createMirrorPusher({
      ctx: fakeCtx({ items: [mkItem({ sessionId: 'sess-fresh', running: true, updatedAt: Date.now() })] }),
      tunnelConnected: () => true,
      getSidecar: () => ({
        pushSync: async () => {},
        pushBlob: async (frame) => { blobs.push(frame); },
      }),
      credentialDigests: () => [{ hash: sha256('dshc_x') }],
      getHistoryKey: () => hk,
    });
    await pusher.pushMirror();
    await flush();
    await pusher.pushMirror(['sess-fresh']);
    await flush();
    assert.equal(blobs.length, 1, '默认节拍是 TTL/3，一轮之内的重复推送不该续期');
    assert.notEqual(blobs[0].cipher, '');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

test('续期节拍按中转回执的 TTL 现算：TTL/3 再退余量，读不到才退回默认 7 天', () => {
  assert.equal(renewIntervalMsOf(null), BLOB_RENEW_INTERVAL_MS, '读不到 TTL（老中转 / 还没注册）用默认档');
  assert.equal(renewIntervalMsOf(undefined), BLOB_RENEW_INTERVAL_MS);
  assert.equal(renewIntervalMsOf(0), BLOB_RENEW_INTERVAL_MS);
  assert.equal(renewIntervalMsOf(-5), BLOB_RENEW_INTERVAL_MS);
  // 7 天档：TTL/3 再退 1 小时余量，绝不正好卡在 TTL/3。
  assert.equal(renewIntervalMsOf(7 * 24 * 60 * 60), Math.floor(BLOB_TTL_DEFAULT_MS / 3) - 60 * 60 * 1000);
  assert.ok(renewIntervalMsOf(7 * 24 * 60 * 60) < Math.floor(BLOB_TTL_DEFAULT_MS / 3));
  // 短 TTL：余量按 TTL/10 走，节拍跟着中转的配置缩，不会「续期晚于过期」。
  assert.equal(renewIntervalMsOf(600), Math.floor(600 * 1000 / 3) - 60 * 1000);
  assert.equal(renewIntervalMsOf(60), 14_000);
  // 再短也不能把节拍算成 0（否则每轮都续期）。
  assert.equal(renewIntervalMsOf(0.6), 1000);
});

test('pusher 用 sidecar 交上来的 TTL 定续期节拍（不回退默认 7 天）', async () => {
  const previousHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-blob-ttl-'));
  process.env.DSH_HOME = home;
  try {
    const blobs = [];
    const hk = newHk();
    // TTL 3 秒 → 节拍 = max(1s, 3s/3 − 余量) = 1 秒。写死 7 天时这一发永远不会续期。
    const pusher = createMirrorPusher({
      ctx: fakeCtx({ items: [mkItem({ sessionId: 'sess-ttl', running: true, updatedAt: Date.now() })] }),
      tunnelConnected: () => true,
      getSidecar: () => ({
        pushSync: async () => {},
        pushBlob: async (frame) => { blobs.push(frame); return { ok: true, credsOnly: true }; },
      }),
      credentialDigests: () => [{ hash: sha256('dshc_x') }],
      getHistoryKey: () => hk,
      blobTtlSeconds: () => 3,
    });
    await pusher.pushMirror();
    await flush();
    assert.equal(blobs.filter((frame) => frame.cipher !== '').length, 1, '第一轮推正文');
    assert.equal(blobs.filter((frame) => frame.cipher === '').length, 0, '刚推过的条目不该立刻续期');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await pusher.pushMirror(['sess-ttl']);
    await flush();
    assert.equal(blobs.filter((frame) => frame.cipher !== '').length, 1, '续期不重传正文');
    assert.ok(blobs.some((frame) => frame.cipher === ''), '按中转给的 TTL 到点就要补 creds-only');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  }
});

test('TTL 接线：注册回执 ttlSeconds → tunnel.blobTtlSeconds → 侧车状态 → pusher', () => {
  const worker = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sidecar-facade-worker.cjs'), 'utf8');
  assert.equal(
    worker.split('blobTtlSeconds: blobTtlSeconds()').length - 1,
    2,
    '状态有两条出口（轮询 /status 与即时 publishState），两处都要带出 TTL',
  );
  assert.ok(
    worker.includes('Number(tunnel.blobTtlSeconds)'),
    '侧车要从 tunnel.js 归一好的 tunnel.blobTtlSeconds 取值（字段名是两侧约定）',
  );
  const implSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  assert.ok(
    implSource.includes('blobTtlSeconds: () => sidecarLifecycle.getSnapshot()?.tunnel?.blobTtlSeconds ?? null'),
    '镜像推送的装配没把 TTL 取值器接上，pusher 永远只会用默认 7 天',
  );
});

/* ── 缺导出时的自保：一轮里只留一行诊断，镜像照推 ─────────────────── */

/**
 * 这条钉的是「blob 引擎的辅助函数没导出时，pushHistoryBlobs 不许把那一轮跑成每 tick 一次的
 * 报错、也不许把镜像推送带下去」。`history-blob.cjs` 今天确实只导出信封与候选那几样，正文 /
 * 文件两路的辅助函数在那边还没有实现（文件 scope 见 decisions 里 d2838e82 那条）。照写的样子
 * 调用会拿到 `undefined`，第一发抛 TypeError；外层虽然兜住了，但每轮都要白跑一趟、还会把诊断
 * 刷出来。
 *
 * 做法：把 `history-blob.cjs` 的导出临时抹掉那几个函数，重新 require 一份 pusher（解构发生在
 * 它加载时），跑一轮镜像推送，然后把模块缓存与导出原样还回去。
 */
test('辅助函数缺导出时 pusher 不抛错，镜像照推、诊断只留一行', async () => {
  const hbPath = require.resolve('../lib/mirror/history-blob.cjs');
  const pusherPath = require.resolve('../lib/mirror/pusher.cjs');
  const hb = require(hbPath);
  const saved = { ...hb };
  const lines = [];
  const realWrite = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { lines.push(String(chunk)); return realWrite.call(process.stderr, chunk, ...rest); };
  try {
    for (const name of ['digestListOf', 'messagesBlobFingerprint', 'buildMessagesBlobPut', 'sessionUpdatedAt', 'collectFileBlobSources', 'statFileSource', 'fileBlobFingerprint', 'readFileSource', 'buildFileBlobPut', 'FILE_MAX_PLAIN_BYTES']) {
      delete hb[name];
    }
    delete require.cache[pusherPath];
    const fresh = require(pusherPath);
    assert.equal(typeof fresh.createMirrorPusher, 'function');

    const hk = newHk();
    const pushed = [];
    const blobs = [];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-history-blob-missing-'));
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      const pusher = fresh.createMirrorPusher({
        ctx: fakeCtx({ items: [mkItem({ sessionId: 'sess-gap', running: true, updatedAt: Date.now() })] }),
        tunnelConnected: () => true,
        getSidecar: () => ({
          pushSync: async (payload) => { pushed.push(payload); },
          pushBlob: async (frame) => { blobs.push(frame); },
        }),
        credentialDigests: () => [{ hash: sha256('dshc_x') }],
        getHistoryKey: () => hk,
      });
      await pusher.pushMirror();
      await flush();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
    }

    assert.ok(pushed.length > 0, '缺导出不许影响镜像推送');
    assert.equal(blobs.length, 0, '辅助函数缺席时一条 blobPut 都发不出去（不是「发了半截」）');
    const diagnostics = lines.filter((line) => line.includes('history blob'));
    assert.equal(diagnostics.length, 1, `一轮只留一行诊断，实际 ${diagnostics.length} 行：${diagnostics.join('')}`);
    // 判据是「这条路自己判了能力」而不是「靠外层 catch 兜住一个 TypeError」：外层那条兜底
    // 记的是 `round: … is not a function`，出现它就说明闸门没生效、每轮都在白扔一次异常。
    assert.match(diagnostics[0], /impl-missing/, '应当由能力闸门自己记一行，而不是外层 catch 兜出来的');
    assert.ok(!diagnostics[0].includes('round:'), `不许靠外层 catch 兜 TypeError：${diagnostics[0]}`);
    assert.match(diagnostics[0], /digestListOf/, '诊断要点名缺的是哪一个');
    assert.match(diagnostics[0], /正文/, '要说清跳过了哪一段（正文）');
    assert.match(diagnostics[0], /文件/, '要说清跳过了哪一段（文件）');
    assert.match(diagnostics[0], /尚未就绪/, '这句要读得懂：不是设备/网络问题，是镜像侧实现没跟上');
  } finally {
    process.stderr.write = realWrite;
    Object.assign(hb, saved);
    delete require.cache[pusherPath];
    require(pusherPath);
  }
});
