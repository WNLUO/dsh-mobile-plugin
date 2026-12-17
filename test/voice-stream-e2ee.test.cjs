// 2026-11-28：语音流帧级加密的守卫——两端字节口径、AAD、序号，以及 App ↔ 插件互相加解密对账。
'use strict';

/**
 * 语音流（`WS /api/mobile/v1/voice/stream`）帧级加密的本地守卫。
 *
 * 钉四件事：
 *  1. 字节布局：`[4B seq][12B nonce][密文][16B tag]`，信封帧 `{t:"enc",id,seq,c}`；
 *  2. AAD：seq / streamId / 方向都绑在里面，挪一个字节就解不开；
 *  3. 序号：重放与错序一律拒（每条流的三个计数器各自从 1 开始）；
 *  4. **两端对得上**：用同一份 deviceKey 各自派生密钥，App 封的帧插件能解、插件封的帧 App 能解。
 *     App 侧用 `app/scripts/load-ts.js` 加载真实现（主仓里跑；单独检出插件仓库时整组 skip）。
 *
 * 明文这条也钉着：没声明 `enc` 的连接照旧走老帧（本机调试、老 App 都用它）。
 *
 * 跑法：`node --test dsh-mobile-plugin/test/voice-stream-e2ee.test.cjs`。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const frames = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'mobile', 'voice', 'frames.js'));
const protocol = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'mobile', 'voice', 'protocol.js'));
const e2ee = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'shared', 'e2ee.js'));

// App 侧真实现：要有主仓的 `app/` 在场。单独检出插件仓库时带理由 skip，而不是让 require 当场抛。
let loadTsFromApp = null;
let registerStub = () => {};
try {
  ({ loadTsFromApp, registerStub } = require(path.join(root, 'app', 'scripts', 'load-ts.js')));
} catch {
  // 主仓的 app/ 不在场
}
const SKIP_NO_APP = loadTsFromApp ? false : '主仓的 app/ 不在场（单独检出插件仓库时）';
// App 的帧模块不碰原生，但同一条链上的模块要 `react-native` 的假体；给一份空实现即可。
registerStub('react-native', { NativeModules: {} });
const appFrames = loadTsFromApp ? loadTsFromApp('src/services/voice/frames') : null;

const DEVICE_KEY_BYTES = Buffer.alloc(32, 0x22);
const DEVICE_KEY = DEVICE_KEY_BYTES.toString('base64url');
const STREAM_ID = 'v-enc-1';

/** 12 字节、可复现的 nonce（App 侧要显式注入；插件侧自己现取）。 */
function nonceSource() {
  let at = 0;
  return () => {
    at += 1;
    const nonce = new Uint8Array(12).fill(0x5a);
    nonce[11] = at & 0xff;
    return nonce;
  };
}

function pcmOf(byte = 9) {
  return Buffer.alloc(3200, byte);
}

/** 插件侧的一条加密流状态。 */
function serverCipher() {
  return frames.createVoiceCipher({ deviceKey: DEVICE_KEY, streamId: STREAM_ID });
}

/** App 侧的一条加密流状态（真实现）。 */
function appCipher() {
  return appFrames.createVoiceCipher({ deviceKey: DEVICE_KEY, streamId: STREAM_ID, nonceOf: nonceSource() });
}

/** 插件侧封的下行帧（等价于 `stream.js` 的 send）。 */
function serverDown(cipher, frame) {
  return cipher.sealDownFrame(frame);
}

test('能力表声明支持流式帧加密', () => {
  const { createProviderRegistry } = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'mobile', 'voice', 'providers', 'registry.js'));
  const { createVoiceGateway } = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'mobile', 'voice', 'gateway.js'));
  const { createVoiceSettingsStore } = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'mobile', 'voice', 'settings.js'));
  const { createHostProvider } = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'mobile', 'voice', 'providers', 'host.js'));
  const hostProvider = createHostProvider({ available: false });
  const providers = [{
    id: 'fake-batch',
    name: '仿真整段',
    kind: 'cn',
    batch: true,
    streaming: false,
    languages: ['auto'],
    hotwords: false,
    configFields: [],
    ready() { return true; },
    async transcribe() { return { text: '你好' }; },
  }];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-voice-e2ee-'));
  try {
    const store = createVoiceSettingsStore({ file: path.join(dir, 'voice-settings.json') });
    const registry = createProviderRegistry({ store, providers, hostProvider, log: () => {} });
    const gateway = createVoiceGateway({ registry, store, log: () => {}, lang: null, lexicon: null, postprocess: null });
    assert.equal(gateway.capabilities().features.streamE2ee, true, 'App 只看这一格决定加不加密，删了它就静默退回明文');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('加密音频帧的字节布局与序号：4B seq + 12B nonce + 密文 + 16B tag', () => {
  const cipher = serverCipher();
  const pcm = pcmOf();
  // 服务端自己封一帧（下行辅助函数只封 JSON，这里用同一套 seal 造上行帧对照布局）。
  const seq = 1;
  const sealed = frames.sealAudioFrame(e2ee.deriveSessionKeys(DEVICE_KEY_BYTES).up, STREAM_ID, seq, pcm);
  assert.equal(sealed.length, protocol.FRAME_SEQ_BYTES + e2ee.NONCE_BYTES + pcm.length + e2ee.TAG_BYTES);
  assert.equal(sealed.readUInt32BE(0), seq);
  assert.ok(!sealed.subarray(protocol.FRAME_SEQ_BYTES + e2ee.NONCE_BYTES).equals(pcm), '密文不能就是明文');
  const opened = cipher.openUpAudio(sealed);
  assert.equal(opened.ok, true);
  assert.equal(opened.seq, 1);
  assert.deepEqual(opened.pcm, pcm);

  const second = frames.sealAudioFrame(e2ee.deriveSessionKeys(DEVICE_KEY_BYTES).up, STREAM_ID, 2, pcmOf(3));
  assert.equal(cipher.openUpAudio(second).ok, true);
});

test('seq 绑进 AAD：改一个字节就解不开；搬去别的流也解不开', () => {
  const upKey = e2ee.deriveSessionKeys(DEVICE_KEY_BYTES).up;
  const sealed = frames.sealAudioFrame(upKey, STREAM_ID, 1, pcmOf());
  const tampered = Buffer.from(sealed);
  tampered[3] = 5;
  const wrongSeq = frames.openAudioFrame(upKey, STREAM_ID, tampered);
  assert.equal(wrongSeq.ok, false);
  assert.equal(wrongSeq.code, protocol.VOICE_ERRORS.INVALID_AUDIO);

  const wrongStream = frames.openAudioFrame(upKey, 'v-other', sealed);
  assert.equal(wrongStream.ok, false);

  const body = Buffer.from(sealed);
  body[100] ^= 0x01;
  assert.equal(frames.openAudioFrame(upKey, STREAM_ID, body).ok, false);
});

test('上行音频帧：重放与错序都被拒', () => {
  const upKey = e2ee.deriveSessionKeys(DEVICE_KEY_BYTES).up;
  const cipher = serverCipher();
  const first = frames.sealAudioFrame(upKey, STREAM_ID, 1, pcmOf());
  assert.equal(cipher.openUpAudio(first).ok, true);
  const replay = cipher.openUpAudio(first);
  assert.equal(replay.ok, false);
  assert.match(replay.message, /序号/);

  const third = frames.sealAudioFrame(upKey, STREAM_ID, 3, pcmOf());
  const skip = cipher.openUpAudio(third);
  assert.equal(skip.ok, false);
  const second = frames.sealAudioFrame(upKey, STREAM_ID, 2, pcmOf());
  assert.equal(cipher.openUpAudio(second).ok, true);
});

test('控制帧：封成 {t:"enc",id,seq,c}，能解回原帧；重放被拒；与音频 AAD 不互通', () => {
  const upKey = e2ee.deriveSessionKeys(DEVICE_KEY_BYTES).up;
  const cipher = serverCipher();
  const stop = { t: 'stop', id: STREAM_ID };
  const sealed = frames.sealEnvelopeFrame(upKey, STREAM_ID, 1, stop, frames.upControlAad(STREAM_ID, 1));
  const row = JSON.parse(sealed);
  assert.equal(row.t, 'enc');
  assert.equal(row.id, STREAM_ID);
  assert.equal(row.seq, 1);
  assert.equal(typeof row.c, 'string');
  assert.ok(!sealed.includes('"stop"'), '明文控制帧不能出现在线上');

  const opened = cipher.openUpControl(sealed);
  assert.equal(opened.ok, true);
  assert.deepEqual(opened.frame, stop);

  const replay = cipher.openUpControl(sealed);
  assert.equal(replay.ok, false);

  // 控制帧的密文改用音频 AAD 解：必须失败（两支 AAD 不互通）。
  const asAudio = frames.openEnvelopeFrame(upKey, sealed, frames.upAudioAad);
  assert.equal(asAudio.ok, false);

  // 明文控制帧在加密会话里被拒（解封这一层就挡掉）。
  assert.equal(cipher.openUpControl(JSON.stringify({ t: 'cancel', id: STREAM_ID })).ok, false);
});

test('下行帧：ready / partial 解回明文，重放与错序被拒（App 真实现）', { skip: SKIP_NO_APP }, () => {
  const cipher = serverCipher();
  const app = appCipher();
  const ready = { t: 'ready', id: STREAM_ID, provider: 'host', streaming: true };
  const partial = { t: 'partial', id: STREAM_ID, text: '这一段' };
  const first = serverDown(cipher, ready);
  const second = serverDown(cipher, partial);
  const third = serverDown(cipher, { ...partial, t: 'final', text: '这一段' });
  assert.equal(JSON.parse(app.openServer(first)).t, 'ready');
  assert.equal(app.openServer(first), null, '同一号重放要拒');
  assert.equal(app.openServer(third), null, '跳号要拒（下一个只认 2 号）');
  assert.equal(JSON.parse(app.openServer(second)).text, '这一段');
});

test('两端对账：App 封的上行帧插件能解，插件封的下行帧 App 能解', { skip: SKIP_NO_APP }, async () => {
  const app = appCipher();
  const server = serverCipher();

  // 上行音频：App 真实现 → 插件解。
  const pcm = new Uint8Array(3200).fill(6);
  const audioFrame = app.sealAudio(new Uint8Array(pcm));
  const opened = server.openUpAudio(Buffer.from(audioFrame));
  assert.equal(opened.ok, true, `插件必须解得开 App 封的帧（实际：${opened.message || ''}）`);
  assert.equal(opened.seq, 1);
  assert.deepEqual(opened.pcm, Buffer.from(pcm));

  // 上行控制：App 真实现 → 插件解。
  const control = app.sealControl(JSON.stringify({ t: 'stop', id: STREAM_ID }));
  const openedControl = server.openUpControl(control);
  assert.equal(openedControl.ok, true);
  assert.deepEqual(openedControl.frame, { t: 'stop', id: STREAM_ID });

  // 下行：插件封 → App 真实现解（顺序：ready(1) → partial(2) → final(3)）。
  const first = server.sealDownFrame({ t: 'ready', id: STREAM_ID, provider: 'host', streaming: true });
  const second = server.sealDownFrame({ t: 'partial', id: STREAM_ID, text: '你好' });
  const third = server.sealDownFrame({ t: 'final', id: STREAM_ID, text: '你好世界', lang: 'zh' });
  assert.equal(JSON.parse(app.openServer(first)).t, 'ready');
  assert.equal(JSON.parse(app.openServer(second)).text, '你好');
  const final = JSON.parse(app.openServer(third));
  assert.equal(final.text, '你好世界');
  assert.equal(final.lang, 'zh');
});

test('明文连接照旧工作：没声明 enc 的帧仍按老口径解析', () => {
  const plain = protocol.encodeAudioFrame(1, pcmOf(5));
  const parsed = protocol.parseAudioFrame(plain);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.seq, 1);
  assert.equal(parsed.pcm.length, 3200);

  // 反过来：加密流收到一帧明文音频，解封这一步就得拒（长度对不上 / 认证不过），
  // 不能把明文帧当「多加了几字节的 PCM」静默收下。
  const sealed = frames.sealAudioFrame(e2ee.deriveSessionKeys(DEVICE_KEY_BYTES).up, STREAM_ID, 1, pcmOf());
  const mistaken = frames.openAudioFrame(e2ee.deriveSessionKeys(DEVICE_KEY_BYTES).up, STREAM_ID, plain);
  assert.equal(mistaken.ok, false);
  assert.equal(frames.openAudioFrame(e2ee.deriveSessionKeys(DEVICE_KEY_BYTES).up, STREAM_ID, Buffer.alloc(0)).ok, false);
  assert.ok(sealed.length > plain.length);
});

test('缺 deviceKey / streamId 时干脆建不起加密状态', () => {
  assert.throws(() => frames.createVoiceCipher({ streamId: STREAM_ID }), /deviceKey/);
  assert.throws(() => frames.createVoiceCipher({ deviceKey: DEVICE_KEY }), /streamId/);
});

test('端到端：真 WS 服务 + App 侧封装，一条加密流跑通 ready / final', { skip: SKIP_NO_APP, timeout: 15000 }, async () => {
  const http = require('node:http');
  const { WebSocket } = require('ws');
  const { credentialsEntry } = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'shared', 'credentials-entry.js'));
  const runtime = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'mobile', 'voice', 'runtime.js'));
  const { createVoiceStreamService } = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'mobile', 'voice', 'stream.js'));

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-voice-e2ee-ws-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  runtime.resetForTests();
  let server = null;
  let ws = null;
  try {
    const instanceId = 'voice-e2ee-ws';
    fs.writeFileSync(path.join(home, 'relay.json'), JSON.stringify({ instanceId, lanSecret: 'voice-e2ee-secret' }));
    // 一条带设备密钥的凭据：`req.__dshRecord.deviceKey` 就是流加密的密钥来源。
    // 需求变为不接老权限缺省：凭据记录显式带全权，缺位不再当全权。
    const { permissionsForTier } = require(path.join(root, 'dsh-mobile-plugin', 'lib', 'mobile', 'permissions.js'));
    const issued = credentialsEntry().issue(instanceId, { deviceId: 'dev-e2ee' }, '', 3600 * 1000, {
      deviceKey: DEVICE_KEY,
      keyId: '0011223344556677',
      permissions: permissionsForTier('full'),
    });
    const ctx = {
      get: (name) => (name === 'speechToText' ? { async transcribe() { return { text: '整段识别结果' }; } } : null),
    };
    const service = createVoiceStreamService({ log: () => {} });
    server = http.createServer();
    server.on('upgrade', (req, socket, head) => service.handleUpgrade(req, socket, head, ctx));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    // 设备凭据只认 `X-Dsh-Device-Credential`（Authorization 留给宿主 token）。
    ws = new WebSocket(`ws://127.0.0.1:${port}/api/mobile/v1/voice/stream`, {
      headers: { 'x-dsh-device-credential': issued.credential },
    });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });

    const streamId = 'ws-e2ee-1';
    const clientCipher = appFrames.createVoiceCipher({ deviceKey: DEVICE_KEY, streamId, nonceOf: nonceSource() });
    const received = [];
    const rawTexts = [];
    ws.on('message', (raw, binary) => {
      if (binary) return;
      const text = raw.toString('utf8');
      rawTexts.push(text);
      const plain = clientCipher.openServer(text);
      if (plain === null) return;
      received.push(JSON.parse(plain));
    });

    // start 是本条流唯一一帧明文（它只有「要不要加密」这一个信息），之后全封。
    ws.send(JSON.stringify({ t: 'start', id: streamId, enc: frames.ENC_VERSION, lang: 'auto' }));
    ws.send(Buffer.from(clientCipher.sealAudio(new Uint8Array(protocol.FRAME_BYTES).fill(8))));
    ws.send(clientCipher.sealControl(JSON.stringify({ t: 'stop', id: streamId })));

    const deadline = Date.now() + 5000;
    while (!received.some((frame) => frame.t === 'final') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const ready = received.find((frame) => frame.t === 'ready');
    const final = received.find((frame) => frame.t === 'final');
    assert.ok(ready, `服务端必须回一帧能解开的 ready（实际收到 ${rawTexts.length} 帧）`);
    assert.equal(ready.provider, 'host');
    assert.ok(final, 'stop 之后要回能解开的 final');
    assert.match(final.text, /整段识别结果/);
    assert.equal(received.filter((frame) => frame.t === 'error').length, 0, '服务端不该有任何帧解不开');
    // 下行帧一帧明文都不许有：每条线上文本都得是 {t:"enc"}。
    assert.ok(rawTexts.length > 0);
    for (const text of rawTexts) {
      const row = JSON.parse(text);
      assert.equal(row.t, 'enc', `下行出现了非加密帧：${text.slice(0, 80)}`);
    }
  } finally {
    try { ws?.close(); } catch { /* 已断 */ }
    if (server) await new Promise((resolve) => server.close(resolve));
    process.env.DSH_HOME = previousHome;
    runtime.resetForTests();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
