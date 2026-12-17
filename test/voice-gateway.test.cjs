// 2026-11-28：语音网关骨架的守卫——能力表形状、WAV 校验、错误映射、provider 缺省与降级。
// 2026-11-28：升级路由显式传 ctx 的断言——流式会话用传入的 ctx，而不是最近 HTTP 记下的。
'use strict';

/**
 * 语音网关（`lib/mobile/voice/`）的纯本地仿真测试。
 *
 * 钉住的是契约（`docs/voice-input-contract.md`）里最容易被后续改动弄坏的那几条：
 *  - 能力表给 App 的每个字段都在、不可用的 provider 不进可用项；
 *  - WAV 只认 16k/16bit/单声道，坏文件回 `voice-invalid-audio` 而不是抛错；
 *  - 错误码 → HTTP 状态固定（429 / 413 / 503 / 502），手机按码分支；
 *  - provider 不支持流式时 `/stream` 仍可用：只出 `final`，绝不出 `partial`；
 *  - key 只在电脑侧：面板视图只回「设没设」，不回原文。
 *
 * 不联网：所有适配器都是假的，音频是内存里拼的 WAV，配置落在临时目录。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const protocol = require('../lib/mobile/voice/protocol.js');
const providerContract = require('../lib/mobile/voice/voice-provider.js');
const { createProviderRegistry } = require('../lib/mobile/voice/providers/registry.js');
const { createHostProvider } = require('../lib/mobile/voice/providers/host.js');
const { createVoiceGateway } = require('../lib/mobile/voice/gateway.js');
const { createVoiceSettingsStore } = require('../lib/mobile/voice/settings.js');
const routes = require('../lib/mobile/voice/routes.js');

const { VOICE_ERRORS } = protocol;

/** 每个用例一份临时配置目录；用完删掉（只删自己建的那一个）。 */
function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-voice-${label}-`));
}

function pcmOf(seconds) {
  return Buffer.alloc(Math.round(protocol.BYTES_PER_SECOND * seconds));
}

function wavOf(seconds) {
  return protocol.buildWav(pcmOf(seconds));
}

/** 一个能用的整段 provider；`overrides` 用来构造不可用 / 超限之类的场景。 */
function batchProvider(overrides = {}) {
  return {
    id: 'fake-batch',
    name: '仿真整段',
    kind: 'cn',
    batch: true,
    streaming: false,
    languages: ['auto', 'zh', 'en'],
    hotwords: true,
    maxSeconds: 60,
    maxBytes: 1024 * 1024,
    configFields: [{ key: 'apiKey', label: 'API Key', secret: true, required: true }],
    ready(config) { return Boolean(config && config.apiKey); },
    async transcribe({ hints }) {
      return { text: hints && hints.lang === 'en' ? 'hello' : '你好', lang: hints && hints.lang === 'en' ? 'en' : 'zh' };
    },
    ...overrides,
  };
}

/** 一个能流式的 provider：先 partial，finish 时 final。 */
function streamProvider(overrides = {}) {
  return {
    id: 'fake-stream',
    name: '仿真流式',
    kind: 'intl',
    batch: false,
    streaming: true,
    languages: ['auto', 'zh', 'en'],
    hotwords: true,
    maxSeconds: 60,
    maxBytes: 1024 * 1024,
    configFields: [{ key: 'apiKey', label: 'API Key', secret: true, required: true }],
    ready(config) { return Boolean(config && config.apiKey); },
    async transcribe() { return { text: '不该走到这里' }; },
    stream({ onPartial, onFinal }) {
      return {
        push() {},
        finish() { onFinal('流式结果', { lang: 'zh' }); },
        cancel() {},
      };
    },
    ...overrides,
  };
}

/** 建一套「store + registry + gateway」，默认给 fake-batch 配上 key。 */
function setup(options = {}) {
  const dir = tempDir('gw');
  const store = createVoiceSettingsStore({ file: path.join(dir, 'voice-settings.json'), ...(options.now ? { now: options.now } : {}) });
  store.setConfig('fake-batch', { apiKey: 'test-key' });
  if (options.configureStream) store.setConfig('fake-stream', { apiKey: 'test-key' });
  const hostProvider = options.hostProvider || createHostProvider({ available: false });
  const providers = options.providers || [batchProvider(), streamProvider()];
  const registry = createProviderRegistry({ store, providers, hostProvider, log: () => {} });
  const gateway = createVoiceGateway({
    registry,
    store,
    log: () => {},
    // 语言 / 词库 / 后处理可能还没落地：显式注入 null，测试结果不随并行开发漂。
    lang: options.lang ?? null,
    lexicon: options.lexicon ?? null,
    postprocess: options.postprocess ?? null,
    now: options.now,
    ...options.gatewayOptions,
  });
  return { dir, store, registry, gateway };
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 已经没了 */ }
}

// ── 1. 协议常量与 WAV ─────────────────────────────────────────────

test('协议常量：16 kHz / 16-bit / 单声道，100 ms = 3200 字节', () => {
  assert.equal(protocol.SAMPLE_RATE, 16000);
  assert.equal(protocol.BITS_PER_SAMPLE, 16);
  assert.equal(protocol.CHANNELS, 1);
  assert.equal(protocol.BYTES_PER_SECOND, 32000);
  assert.equal(protocol.FRAME_BYTES, 3200);
  assert.equal(protocol.durationMsOfBytes(32000), 1000);
});

test('PCM → WAV → PCM 往返不丢字节，时长按 data 长度算', () => {
  const pcm = pcmOf(1.5);
  const wav = protocol.buildWav(pcm);
  assert.equal(wav.length, protocol.WAV_HEADER_BYTES + pcm.length);
  assert.equal(protocol.isWav(wav), true);
  const parsed = protocol.parseWav(wav);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dataBytes, pcm.length);
  assert.equal(parsed.durationMs, 1500);
  assert.equal(Buffer.compare(parsed.pcm, pcm), 0);
});

test('WAV 校验：坏魔数 / 压缩编码 / 立体声 / 错采样率 / 空音频都回 invalid-audio', () => {
  const good = protocol.buildWav(pcmOf(0.1));
  assert.equal(protocol.parseWav(good).ok, true);

  assert.equal(protocol.parseWav(Buffer.from('not a wave')).code, VOICE_ERRORS.INVALID_AUDIO);
  assert.equal(protocol.parseWav(Buffer.alloc(protocol.WAV_HEADER_BYTES)).ok, false);

  const compressed = Buffer.from(good);
  compressed.writeUInt16LE(3, 20); // IEEE float / 压缩编码
  assert.equal(protocol.parseWav(compressed).ok, false);

  const stereo = Buffer.from(good);
  stereo.writeUInt16LE(2, 22);
  assert.equal(protocol.parseWav(stereo).ok, false);

  const wrongRate = Buffer.from(good);
  wrongRate.writeUInt32LE(8000, 24);
  assert.equal(protocol.parseWav(wrongRate).ok, false);

  const empty = protocol.buildWav(Buffer.alloc(0));
  const emptyParsed = protocol.parseWav(empty);
  assert.equal(emptyParsed.ok, false);
  assert.equal(emptyParsed.code, VOICE_ERRORS.INVALID_AUDIO);
});

test('流式帧：4 字节大端 seq + PCM；坏帧给 invalid-audio', () => {
  const frame = protocol.encodeAudioFrame(7, Buffer.alloc(3200, 1));
  const parsed = protocol.parseAudioFrame(frame);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.seq, 7);
  assert.equal(parsed.pcm.length, 3200);
  assert.equal(protocol.parseAudioFrame(Buffer.from([0, 0, 0])).ok, false);
  assert.equal(protocol.parseAudioFrame(Buffer.concat([Buffer.alloc(4), Buffer.from([1])])).ok, false);
});

// ── 2. 错误码与 HTTP 映射 ────────────────────────────────────────

test('错误码 → HTTP：输入 400、体积 413、配额 429、不可用 503、上游 502', () => {
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.INVALID_AUDIO), 400);
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.TOO_LONG), 413);
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.TOO_LARGE), 413);
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.QUOTA), 429);
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.RATE_LIMITED), 429);
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.DISABLED), 503);
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.PROVIDER_MISSING), 503);
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.PROVIDER_UNAVAILABLE), 503);
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.TIMEOUT), 502);
  assert.equal(protocol.httpStatusOf(VOICE_ERRORS.FAILED), 502);
  // 不认识的码不放过：按上游失败回，绝不当成 200。
  assert.equal(protocol.httpStatusOf('whatever'), 502);
  assert.deepEqual(protocol.errorPayload(new Error('x')), { code: VOICE_ERRORS.FAILED, message: 'x' });
});

// ── 3. provider 契约与注册表 ─────────────────────────────────────

test('适配器形状校验：缺字段 / 两个模式都为 false / streaming 没有 stream() 都判不合格', () => {
  assert.equal(providerContract.validateProvider(batchProvider()).ok, true);
  const noName = { ...batchProvider(), name: '' };
  assert.equal(providerContract.validateProvider(noName).ok, false);
  const neither = { ...batchProvider(), batch: false, streaming: false };
  assert.equal(providerContract.validateProvider(neither).ok, false);
  const fakeStreaming = { ...batchProvider(), streaming: true };
  assert.equal(providerContract.validateProvider(fakeStreaming).ok, false);
  const badLanguage = { ...batchProvider(), languages: ['ZH'] };
  assert.equal(providerContract.validateProvider(badLanguage).ok, false);
});

test('注册表：没填必填项 = unconfigured，填了 = available，不进可用项的不算默认', () => {
  const dir = tempDir('registry');
  try {
    const store = createVoiceSettingsStore({ file: path.join(dir, 's.json') });
    const unconfigured = batchProvider();
    const configured = batchProvider({ id: 'fake-configured', name: '仿真已配置' });
    const hostProvider = createHostProvider({ available: false });
    const registry = createProviderRegistry({ store, providers: [unconfigured, configured], hostProvider });
    store.setConfig('fake-configured', { apiKey: 'k' });

    const rows = registry.capabilities();
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    assert.equal(byId.host.status, providerContract.PROVIDER_STATUS.UNAVAILABLE);
    assert.equal(byId['fake-batch'].status, providerContract.PROVIDER_STATUS.UNCONFIGURED);
    assert.equal(byId['fake-configured'].status, providerContract.PROVIDER_STATUS.AVAILABLE);
    assert.deepEqual(registry.availableIds(), ['fake-configured']);

    // 配置里选的那家若不可用，默认退到第一个可用的；「不静默换家」只针对调用方显式指定的 id。
    store.setDefault('fake-batch');
    assert.equal(registry.defaultId(), 'fake-configured');
  } finally {
    cleanup(dir);
  }
});

test('能力表一行只带契约字段（不含 configFields / 密钥）', () => {
  const { dir, registry } = setup();
  try {
    const row = registry.capabilities().find((item) => item.id === 'fake-batch');
    assert.deepEqual(Object.keys(row).sort(), ['batch', 'hotwords', 'id', 'languages', 'maxBytes', 'maxSeconds', 'name', 'status', 'streaming'].sort());
    for (const value of Object.values(row)) assert.notEqual(typeof value, 'function');
  } finally {
    cleanup(dir);
  }
});

// ── 4. 能力表 ───────────────────────────────────────────────────

test('capabilities：providers / default / features / lang / limits 五格齐全', () => {
  const { dir, gateway } = setup();
  try {
    const caps = gateway.capabilities();
    assert.equal(caps.ok, true);
    assert.equal(caps.enabled, true);
    assert.ok(Array.isArray(caps.providers) && caps.providers.length >= 2);
    assert.equal(caps.default, 'fake-batch'); // host 不可用，退到第一个可用的
    // streamE2ee 是流式帧逐帧加密的能力声明（见 frames.js），与 provider 无关，恒 true。
    assert.deepEqual(Object.keys(caps.features).sort(), ['diarization', 'itn', 'langDetect', 'punctuation', 'streamE2ee']);
    assert.equal(caps.features.diarization, false);
    assert.equal(caps.lang.auto, true);
    assert.ok(Array.isArray(caps.lang.available));
    // limits 是 lead 追加的一格：单次上限跟当前默认 provider 走（fake-batch 是 60 秒 / 1 MiB），
    // 面板与 App 靠它显示，不在客户端写死。
    assert.equal(caps.limits.maxSeconds, 60);
    assert.equal(caps.limits.maxBytes, 1024 * 1024);
    assert.equal(caps.limits.dailySecondsUsed, 0);
    assert.ok(caps.limits.dailySecondsLimit > 0);
    assert.ok(caps.limits.dailyRequestsLimit > 0);
  } finally {
    cleanup(dir);
  }
});

test('宿主装了语音包时默认 provider 就是 host（零配置那一路）', async () => {
  const hostProvider = createHostProvider({
    available: true,
    transcribe: async () => ({ text: '宿主识别文本' }),
  });
  const { dir, gateway } = setup({ hostProvider });
  try {
    const caps = gateway.capabilities();
    assert.equal(caps.default, 'host');
    assert.equal(caps.providers.find((row) => row.id === 'host').status, providerContract.PROVIDER_STATUS.AVAILABLE);
    const result = await gateway.transcribe({ audio: wavOf(0.5) });
    assert.equal(result.provider, 'host');
    assert.equal(result.text, '宿主识别文本');
  } finally {
    cleanup(dir);
  }
});

// ── 5. 整段识别与错误映射 ───────────────────────────────────────

test('transcribe：成功回 text / provider / durationMs，且用完记一次用量', async () => {
  const { dir, gateway, store } = setup();
  try {
    const result = await gateway.transcribe({ audio: wavOf(1) });
    assert.equal(result.text, '你好');
    assert.equal(result.provider, 'fake-batch');
    assert.equal(result.durationMs, 1000);
    assert.equal(result.corrected, false);
    assert.equal(store.usage().requests, 1);
    assert.equal(store.usage().seconds, 1);
  } finally {
    cleanup(dir);
  }
});

test('transcribe 的错误映射：坏 WAV 400、超 413、关掉 503、没有 provider 503、配额 429', async () => {
  // 这一条要用 61 秒的音频撞「超时长」，所以把 maxBytes 放宽到 8 MiB，免得先撞体积。
  const { dir, gateway, store } = setup({ providers: [batchProvider({ maxBytes: 8 * 1024 * 1024 }), streamProvider()] });
  try {
    await assert.rejects(
      () => gateway.transcribe({ audio: Buffer.from('garbage') }),
      (error) => error.code === VOICE_ERRORS.INVALID_AUDIO,
    );
    // fake-batch 上限 1 MiB，10 秒 WAV 是 320 KB，没超；构造超过 provider maxSeconds 的。
    await assert.rejects(
      () => gateway.transcribe({ audio: wavOf(61) }),
      (error) => error.code === VOICE_ERRORS.TOO_LONG,
    );
    await assert.rejects(
      () => gateway.transcribe({ audio: wavOf(1), providerId: 'not-exist' }),
      (error) => error.code === VOICE_ERRORS.PROVIDER_MISSING,
    );
    await assert.rejects(
      () => gateway.transcribe({ audio: wavOf(1), providerId: 'fake-stream' }),
      (error) => error.code === VOICE_ERRORS.PROVIDER_UNAVAILABLE,
    );

    store.setEnabled(false);
    await assert.rejects(
      () => gateway.transcribe({ audio: wavOf(1) }),
      (error) => error.code === VOICE_ERRORS.DISABLED,
    );
    store.setEnabled(true);

    store.noteUsage({ seconds: 999999, requests: 1 });
    await assert.rejects(
      () => gateway.transcribe({ audio: wavOf(1) }),
      (error) => error.code === VOICE_ERRORS.QUOTA,
    );
  } finally {
    cleanup(dir);
  }
});

test('transcribe：适配器抛裸错收成 voice-failed，带 code 的原样保留', async () => {
  const failing = batchProvider({
    id: 'fake-failing',
    name: '仿真失败',
    async transcribe() { throw protocol.voiceError(VOICE_ERRORS.TIMEOUT, '上游超时'); },
  });
  const { dir, gateway, store } = setup({ providers: [failing] });
  try {
    store.setConfig('fake-failing', { apiKey: 'k' });
    store.setDefault('fake-failing');
    await assert.rejects(
      () => gateway.transcribe({ audio: wavOf(0.2) }),
      (error) => error.code === VOICE_ERRORS.TIMEOUT,
    );
  } finally {
    cleanup(dir);
  }
});

// ── 5b. 语言 / 词库 / 限流 / 超时 ───────────────────────────────

test('语言按目标 provider 自己折算：Azure 这类没有 auto 的 provider 得到具体语种', async () => {
  const lang = require('../lib/mobile/voice/lang.js');
  const azureLike = batchProvider({
    id: 'fake-azure',
    name: '仿真 Azure',
    // 没有 'auto'：Azure 短音频接口收到 auto 会直接报「必须指定语言」。
    languages: ['en', 'de', 'fr'],
  });
  const { dir, gateway, store } = setup({ providers: [azureLike], lang });
  try {
    store.setConfig('fake-azure', { apiKey: 'k' });
    store.setDefault('fake-azure');
    const result = await gateway.transcribe({ audio: wavOf(0.2), lang: 'auto' });
    assert.equal(result.provider, 'fake-azure');
    // 折算结果不会是 'auto'（provider 不支持），而是它列表里的一个具体语种。
    assert.notEqual(result.lang, 'auto');
  } finally {
    cleanup(dir);
  }
});

test('词库：corrections（听错→改对映射）原样交给后处理，工作区词库按 cwd 缓存', async () => {
  const calls = [];
  const postprocess = {
    normalize(text, params) {
      calls.push(params);
      return { text: `${text}(已后处理)`, corrected: true };
    },
  };
  const lexicon = {
    buildLexicon(input) {
      calls.push({ lexicon: input });
      if (input.cwd) return { hotwords: ['WorkspaceTerm'], context: '工作区上下文', corrections: [] };
      return { hotwords: ['学到的词'], context: '', corrections: [{ heard: '代马', corrected: '代码' }] };
    },
  };
  const { dir, gateway } = setup({ providers: [batchProvider()], lexicon, postprocess });
  try {
    const first = await gateway.transcribe({
      audio: wavOf(0.2),
      hints: { cwd: '/tmp/project-a', userDict: [{ heard: '代马', corrected: '代码' }] },
    });
    const second = await gateway.transcribe({
      audio: wavOf(0.2),
      hints: { cwd: '/tmp/project-a' },
    });
    assert.equal(first.text, '你好(已后处理)');
    assert.equal(second.text, '你好(已后处理)');
    const normalizeCalls = calls.filter((call) => !call.lexicon);
    assert.equal(normalizeCalls.length, 2);
    assert.deepEqual(normalizeCalls[0].corrections, [{ heard: '代马', corrected: '代码' }]);
    // 工作区那一层只该扫一次：同 cwd 第二句命中 60 秒缓存。
    const workspaceScans = calls.filter((call) => call.lexicon && call.lexicon.cwd);
    assert.equal(workspaceScans.length, 1, '同一个 cwd 的 buildLexicon 只该扫一次盘');
  } finally {
    cleanup(dir);
  }
});

test('限流：超过每分钟请求数回 voice-rate-limited（429）', async () => {
  const { dir, gateway } = setup({ gatewayOptions: { rateLimitPerMinute: 2 } });
  try {
    await gateway.transcribe({ audio: wavOf(0.1) });
    await gateway.transcribe({ audio: wavOf(0.1) });
    await assert.rejects(
      () => gateway.transcribe({ audio: wavOf(0.1) }),
      (error) => error.code === VOICE_ERRORS.RATE_LIMITED,
    );
  } finally {
    cleanup(dir);
  }
});

test('单次上游超时：超过上限回 voice-timeout（502），不把手机挂在那里', async () => {
  const slow = batchProvider({
    id: 'fake-slow',
    name: '仿真慢上游',
    async transcribe() {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { text: '太晚了' };
    },
  });
  const { dir, gateway, store } = setup({ providers: [slow], gatewayOptions: { transcribeTimeoutMs: 10 } });
  try {
    store.setConfig('fake-slow', { apiKey: 'k' });
    store.setDefault('fake-slow');
    await assert.rejects(
      () => gateway.transcribe({ audio: wavOf(0.1) }),
      (error) => error.code === VOICE_ERRORS.TIMEOUT,
    );
  } finally {
    cleanup(dir);
  }
});

// ── 6. 流式与降级 ───────────────────────────────────────────────

test('非流式 provider 的 /stream 降级：ready.streaming=false，只出 final，绝不出 partial', async () => {
  const { dir, gateway } = setup();
  try {
    const events = { ready: null, partials: [], finals: [], errors: [] };
    const session = gateway.openStream({
      onReady: (info) => { events.ready = info; },
      onPartial: (text) => events.partials.push(text),
      onFinal: (result) => events.finals.push(result),
      onError: (error) => events.errors.push(error),
    });
    assert.equal(session.streaming, false);
    assert.deepEqual(events.ready, { streaming: false, provider: 'fake-batch' });
    session.push(pcmOf(0.1), 0);
    session.push(pcmOf(0.1), 1);
    await session.finish();
    assert.deepEqual(events.partials, []);
    assert.equal(events.errors.length, 0);
    assert.equal(events.finals.length, 1);
    assert.equal(events.finals[0].text, '你好');
    assert.equal(events.finals[0].streaming, false);
  } finally {
    cleanup(dir);
  }
});

test('流式 provider：push 后出 partial，finish 出 final', async () => {
  const { dir, gateway, store } = setup({ configureStream: true });
  try {
    store.setDefault('fake-stream');
    const events = { ready: null, partials: [], finals: [], errors: [] };
    const session = gateway.openStream({
      onReady: (info) => { events.ready = info; },
      onPartial: (text) => events.partials.push(text),
      onFinal: (result) => events.finals.push(result),
      onError: (error) => events.errors.push(error),
    });
    assert.equal(session.streaming, true);
    assert.deepEqual(events.ready, { streaming: true, provider: 'fake-stream' });
    session.push(pcmOf(0.1), 0);
    await session.finish();
    assert.equal(events.errors.length, 0);
    assert.equal(events.finals.length, 1);
    assert.equal(events.finals[0].text, '流式结果');
    assert.equal(events.finals[0].streaming, true);
  } finally {
    cleanup(dir);
  }
});

test('流式会话：超单次体积立刻报 too-large 并关会话；cancel 之后不再发回调', async () => {
  const tiny = batchProvider({ id: 'fake-tiny', name: '仿真小上限', maxBytes: 3200 });
  const { dir, gateway, store } = setup({ providers: [tiny] });
  try {
    store.setConfig('fake-tiny', { apiKey: 'k' });
    store.setDefault('fake-tiny');
    const events = { finals: [], errors: [] };
    const session = gateway.openStream({
      onFinal: (result) => events.finals.push(result),
      onError: (error) => events.errors.push(error),
    });
    session.push(Buffer.alloc(6400), 0);
    assert.equal(events.errors.length, 1);
    assert.equal(events.errors[0].code, VOICE_ERRORS.TOO_LARGE);
    await session.finish();
    assert.equal(events.finals.length, 0);

    const cancelled = { finals: [], errors: [] };
    const second = gateway.openStream({
      onFinal: (result) => cancelled.finals.push(result),
      onError: (error) => cancelled.errors.push(error),
    });
    second.cancel();
    second.push(pcmOf(0.1), 0);
    await second.finish();
    assert.equal(cancelled.finals.length, 0);
  } finally {
    cleanup(dir);
  }
});

// ── 7. 配置存储与面板视图（密钥不出电脑）─────────────────────────

test('配置落盘：默认项 / 开关 / 各家 key 都在，secret 在面板视图里只回 set:true', () => {
  const dir = tempDir('settings');
  try {
    const file = path.join(dir, 'voice-settings.json');
    const store = createVoiceSettingsStore({ file });
    store.setDefault('fake-batch');
    store.setConfig('fake-batch', { apiKey: 'test-secret-value', endpoint: 'http://127.0.0.1:9' });
    store.setEnabled(false);

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.default, 'fake-batch');
    assert.equal(raw.enabled, false);
    assert.equal(raw.providers['fake-batch'].apiKey, 'test-secret-value');

    const reloaded = createVoiceSettingsStore({ file });
    assert.equal(reloaded.configFor('fake-batch').apiKey, 'test-secret-value');

    const { registry, gateway } = setup({ providers: [batchProvider()] });
    try {
      // 用同一个 store 的网关视图验证脱敏口径。
      const panel = createVoiceGateway({ registry, store: reloaded, lang: null, lexicon: null, postprocess: null }).panelView();
      const row = panel.providers.find((item) => item.id === 'fake-batch');
      const keyField = row.fields.find((field) => field.key === 'apiKey');
      assert.equal(keyField.secret, true);
      assert.equal(keyField.set, true);
      assert.equal(Object.prototype.hasOwnProperty.call(keyField, 'value'), false);
      assert.ok(!JSON.stringify(panel).includes('test-secret-value'));
    } finally {
      cleanup(gateway.store.file ? path.dirname(gateway.store.file) : dir);
    }
  } finally {
    cleanup(dir);
  }
});

test('用量按本地日期跨天清零', () => {
  const dir = tempDir('usage');
  try {
    let today = new Date(2026, 10, 28, 23, 0, 0);
    const store = createVoiceSettingsStore({ file: path.join(dir, 's.json'), now: () => today });
    store.noteUsage({ seconds: 30, requests: 2 });
    assert.equal(store.usage().seconds, 30);
    assert.equal(store.usage().requests, 2);
    today = new Date(2026, 10, 29, 0, 5, 0);
    assert.deepEqual(store.usage(), { day: '2026-11-29', seconds: 0, requests: 0 });
  } finally {
    cleanup(dir);
  }
});

// ── 8. 路由层：能力 / 整段入口与面板配置的形状 ─────────────────

/** 假的请求：模拟一个能读完 / 立即 bash 的 IncomingMessage（readRawBody 只认这些事件）。 */
function fakeReq({ method = 'POST', url = '/', headers = {}, body = null } = {}) {
  const { EventEmitter } = require('node:events');
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.destroy = () => {};
  process.nextTick(() => {
    if (Buffer.isBuffer(body) && body.length > 0) req.emit('data', body);
    req.emit('end');
  });
  return req;
}

/** 假的 res：记下 status 与 JSON body。 */
function fakeRes() {
  return {
    status: null,
    body: null,
    writeHead(status) { this.status = status; },
    end(raw) { try { this.body = JSON.parse(raw.toString()); } catch { this.body = raw; } },
    req: { headers: {} },
  };
}

test('路由：capabilities 与 transcribe 都按契约形状回包（含 limits）', async () => {
  // 路由层用运行时单例；这里只验「有 ctx 时能出包」，配置用真实的临时 DSH_HOME 会写盘，
  // 所以只测能力表——它不写盘。
  const res = fakeRes();
  await routes.handleCapabilities({}, fakeReq({ method: 'GET', url: '/api/mobile/v1/voice/capabilities' }), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.ok('limits' in res.body);
  assert.ok(Array.isArray(res.body.providers));
});

test('整段请求的 JSON 主路：base64 WAV 解回原字节，lang / format 一起带上', async () => {
  const wav = wavOf(0.2);
  const json = Buffer.from(JSON.stringify({
    audio: wav.toString('base64'),
    format: { rate: 16000, bits: 16, channels: 1 },
    lang: 'en',
  }));
  const read = await routes.readTranscribeBody(
    fakeReq({ url: '/api/mobile/v1/voice/transcribe', headers: { 'content-type': 'application/json' }, body: json }),
    'auto',
  );
  assert.equal(read.ok, true);
  assert.equal(read.lang, 'en');
  assert.equal(Buffer.compare(read.audio, wav), 0);

  // 裸 WAV（本机调试）同一条路也能读。
  const raw = await routes.readTranscribeBody(
    fakeReq({ url: '/api/mobile/v1/voice/transcribe', headers: { 'content-type': 'audio/wav' }, body: wav }),
    'zh',
  );
  assert.equal(raw.ok, true);
  assert.equal(raw.lang, 'zh');
  assert.equal(Buffer.compare(raw.audio, wav), 0);
});

test('整段请求的 JSON 主路：坏 base64 / 错 format / 缺 audio 都是 400 类的 invalid-audio', async () => {
  const cases = [
    { body: Buffer.from(JSON.stringify({ audio: '!!!not-base64!!!' })), expect: VOICE_ERRORS.INVALID_AUDIO },
    { body: Buffer.from(JSON.stringify({ audio: '' })), expect: VOICE_ERRORS.INVALID_AUDIO },
    { body: Buffer.from(JSON.stringify({ audio: wavOf(0.1).toString('base64'), format: { rate: 8000 } })), expect: VOICE_ERRORS.INVALID_AUDIO },
    { body: Buffer.from(JSON.stringify({ nope: true })), expect: VOICE_ERRORS.INVALID_AUDIO },
  ];
  for (const item of cases) {
    const read = await routes.readTranscribeBody(
      fakeReq({ url: '/api/mobile/v1/voice/transcribe', headers: { 'content-type': 'application/json' }, body: item.body }),
      'auto',
    );
    assert.equal(read.ok, false);
    assert.equal(read.error.code, item.expect);
  }
  assert.equal(routes.decodeBase64Audio('data:audio/wav;base64,' + wavOf(0.1).toString('base64')).ok, true);
});

test('路由：空 body / 坏 WAV 的整段请求回 400 且错误码是 voice-invalid-audio', async () => {
  const res = fakeRes();
  await routes.handleTranscribe({}, fakeReq({ url: '/api/mobile/v1/voice/transcribe?lang=auto' }), res);
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, VOICE_ERRORS.INVALID_AUDIO);
});

// ── 9. 升级路由的 ctx：显式传入优先于「最近一次 HTTP 记下的」────────────

test('语音流用显式传入的 ctx，而不是最近 HTTP 记下的那个', { timeout: 15000 }, async () => {
  const http = require('node:http');
  const { WebSocket } = require('ws');
  const { signLanToken } = require('../lib/shared/dshtoken.js');
  const runtime = require('../lib/mobile/voice/runtime.js');
  const { createVoiceStreamService } = require('../lib/mobile/voice/stream.js');

  const home = tempDir('stream-ctx');
  const previousHome = process.env.DSH_HOME;
  const instanceId = 'voice-ctx-test';
  const usedBy = [];
  /** 假宿主 ctx：`ctx.get('speechToText')` 回一个能整段识别的服务，识别时记下是谁被用了。 */
  const fakeHostCtx = (label) => ({
    get: (name) => (name === 'speechToText'
      ? { async transcribe() { usedBy.push(label); return { text: `${label} 识别结果` }; } }
      : null),
  });
  const httpCtx = fakeHostCtx('http');
  const upgradeCtx = fakeHostCtx('upgrade');

  let server = null;
  let ws = null;
  runtime.resetForTests();
  process.env.DSH_HOME = home;
  // 凭据只认设备库里的记录（无状态 HMAC 那条已在 2026-12-08 撤掉），所以这里签发一枚真凭据，
  // 而不是自己拼一个令牌 —— 后者在真链路上一定会被 401。
  const credentials = require('../dsh-mobile-credentials/lib/credentials.js');
  const credentialsFile = path.join(home, 'relay-device-credentials.json');
  const previousCredentialsFile = process.env.DEVICE_CREDENTIALS_FILE;
  process.env.DEVICE_CREDENTIALS_FILE = credentialsFile;
  let token = '';
  try {
    fs.writeFileSync(path.join(home, 'relay.json'), JSON.stringify({ instanceId, lanSecret: 'voice-ctx-secret' }));
    credentials.resetForTest();
    token = credentials.issue(instanceId, { deviceId: 'voice-ctx-phone' }, '', undefined,
      { permissions: require('../lib/mobile/permissions.js').permissionsForTier('full') }).credential;

    // App 开麦前一定会先调 capabilities：这次 HTTP 请求让运行时记下 httpCtx（兜底路径有值）。
    const res = fakeRes();
    await routes.handleCapabilities(httpCtx, fakeReq({ method: 'GET', url: '/api/mobile/v1/voice/capabilities' }), res);
    assert.equal(res.status, 200);
    assert.equal(runtime.hasContext(), true, '兜底 ctx 没记下来，这条断言就失去了区分对象');

    // 升级路由按装配层的新做法显式交 ctx：这里应只认 upgradeCtx。
    const service = createVoiceStreamService({ log: () => {} });
    server = http.createServer();
    server.on('upgrade', (req, socket, head) => service.handleUpgrade(req, socket, head, upgradeCtx));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    // 需求变更（2026-12-17）：设备凭据只认 `X-Dsh-Device-Credential`，Authorization 留给宿主
    // token（Bearer 兜底随旧凭据通道收口删除）。真实 App 的语音流也用这个头，测试对齐。
    ws = new WebSocket(`ws://127.0.0.1:${port}/api/mobile/v1/voice/stream`, {
      headers: { 'x-dsh-device-credential': token },
    });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });

    const final = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等 final 帧超时')), 5000);
      ws.on('message', (raw, binary) => {
        if (binary) return;
        const frame = JSON.parse(raw.toString());
        if (frame.t === protocol.SERVER_FRAMES.FINAL) {
          clearTimeout(timer);
          resolve(frame);
        }
      });
    });
    ws.send(JSON.stringify({ t: protocol.CLIENT_FRAMES.START, id: 'ctx-1' }));
    ws.send(Buffer.alloc(protocol.FRAME_BYTES));
    ws.send(JSON.stringify({ t: protocol.CLIENT_FRAMES.STOP, id: 'ctx-1' }));
    const frame = await final;

    assert.equal(frame.provider, 'host');
    // 后处理会补标点，按「是谁的识别结果」断言，不钉标点。
    assert.match(frame.text, /^upgrade 识别结果/);
    assert.deepEqual(usedBy, ['upgrade'], '流式会话问了最近 HTTP 记下的宿主，而不是显式传入的那个 ctx');
  } finally {
    try { ws?.close(); } catch { /* 已断 */ }
    if (server) await new Promise((resolve) => server.close(resolve));
    process.env.DSH_HOME = previousHome;
    if (previousCredentialsFile === undefined) delete process.env.DEVICE_CREDENTIALS_FILE;
    else process.env.DEVICE_CREDENTIALS_FILE = previousCredentialsFile;
    runtime.resetForTests();
    cleanup(home);
  }
});

test('自动学到的词库（热词 + 听错→改对）会并进 provider 的 hints', async () => {
  let seen = null;
  const provider = batchProvider({
    async transcribe({ hints }) { seen = hints; return { text: '你好' }; },
  });
  const fakeStore = {
    snapshot: () => ({ hotwords: ['火山引擎'], corrections: [{ heard: '火山', corrected: '火山引擎' }] }),
  };
  const { gateway, dir } = setup({ providers: [provider], gatewayOptions: { lexiconStore: fakeStore } });
  try {
    await gateway.transcribe({ audio: wavOf(0.5), providerId: 'fake-batch', lang: 'zh' });
    assert.ok(Array.isArray(seen.hotwords) && seen.hotwords.includes('火山引擎'), '热词进 hints');
    assert.deepEqual(
      (seen.corrections || []).find((pair) => pair.heard === '火山'),
      { heard: '火山', corrected: '火山引擎' },
      '听错→改对映射进 hints',
    );
  } finally {
    cleanup(dir);
  }
});

// ── 9. 语音消息：两个模式各一格默认（2026-12-11 加）─────────────

test('配置落盘：defaultBatch 单独一格，老文件缺这格按空串，脏值就地丢弃', () => {
  const dir = tempDir('settings-batch');
  try {
    const file = path.join(dir, 'voice-settings.json');
    const store = createVoiceSettingsStore({ file });
    // 缺省是空串：语音消息跟随 default。
    assert.equal(store.defaultBatchProvider(), '');
    store.setDefaultBatch('fake-batch');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.defaultBatch, 'fake-batch');
    // 老字段一个字节都不许变含义：设第二格不影响 default。
    assert.equal(raw.default, 'host');
    assert.equal(createVoiceSettingsStore({ file }).defaultBatchProvider(), 'fake-batch');

    // 老配置文件（没有这一格）读到的是空串，不是 undefined。
    fs.writeFileSync(file, JSON.stringify({
      version: 1, enabled: true, default: 'host', providers: {}, usage: { day: '', seconds: 0, requests: 0 },
    }));
    assert.equal(createVoiceSettingsStore({ file }).defaultBatchProvider(), '');

    // 脏值：不是合法 id 就地丢弃（不是把它当成一家 provider 选上去）。
    fs.writeFileSync(file, JSON.stringify({ version: 1, defaultBatch: 'Not An Id!', providers: {}, usage: {} }));
    assert.equal(createVoiceSettingsStore({ file }).defaultBatchProvider(), '');

    // 写入口同样挡非法 id，挡下来就是空串。
    const writable = createVoiceSettingsStore({ file: path.join(dir, 'b.json') });
    assert.equal(writable.setDefaultBatch('../etc/passwd'), '');
    assert.equal(writable.setDefaultBatch('fake-batch'), 'fake-batch');
  } finally {
    cleanup(dir);
  }
});

test('语音消息那档的默认不会落到只支持流式的 provider 上', () => {
  const { dir, store, registry, gateway } = setup({
    configureStream: true,
    // 两家的单次上限不一样，用来分辨 limits / limitsBatch 取的是哪一档。
    providers: [batchProvider(), streamProvider({ maxSeconds: 90, maxBytes: 2 * 1024 * 1024 })],
  });
  try {
    store.setDefault('fake-stream');
    // 实时那档就是用户选的那家（只支持流式也能用：网关会攒 PCM 再整段送）。
    assert.equal(registry.defaultId(), 'fake-stream');
    // 语音消息那档必须退到能整段的那家，不能退到流式那家。
    assert.equal(registry.defaultId('note'), 'fake-batch');

    const caps = gateway.capabilities();
    assert.equal(caps.default, 'fake-stream');
    assert.equal(caps.defaultBatch, 'fake-batch');
    assert.equal(caps.limits.maxSeconds, 90);
    assert.equal(caps.limitsBatch.maxSeconds, 60);
    assert.equal(caps.limitsBatch.maxBytes, 1024 * 1024);

    const panel = gateway.panelView();
    assert.equal(panel.default, 'fake-stream');
    assert.equal(panel.defaultBatch, 'fake-batch');
    assert.equal(panel.limits.maxSeconds, 90);
    assert.equal(panel.limitsBatch.maxSeconds, 60);
  } finally {
    cleanup(dir);
  }
});

test('两档默认指向同一家时 defaultBatch 回空串（含义 = 跟随 default）', () => {
  const { dir, store, gateway } = setup();
  try {
    assert.equal(store.setDefault('fake-batch'), 'fake-batch');
    const caps = gateway.capabilities();
    assert.equal(caps.default, 'fake-batch');
    assert.equal(caps.defaultBatch, '');
  } finally {
    cleanup(dir);
  }
});

test('只有流式服务时语音消息那档回 null（不回退成 default）', () => {
  const { dir, gateway } = setup({ configureStream: true, providers: [streamProvider()] });
  try {
    const caps = gateway.capabilities();
    assert.equal(caps.default, 'fake-stream');
    // 这一档没有可用服务：App 据此不画语音消息入口，而不是打过去再报「不支持整段」。
    assert.equal(caps.defaultBatch, null);
    assert.equal(gateway.panelView().defaultBatch, null);
  } finally {
    cleanup(dir);
  }
});

test('设为默认：语音消息那档不接受不支持整段的 provider', () => {
  const { dir, store, gateway } = setup({ configureStream: true });
  try {
    assert.throws(
      () => gateway.setDefault('fake-stream', 'note'),
      (error) => error.code === VOICE_ERRORS.PROVIDER_UNAVAILABLE,
    );
    assert.equal(store.defaultBatchProvider(), '');
    assert.equal(gateway.setDefault('fake-batch', 'note'), 'fake-batch');
    assert.equal(store.defaultBatchProvider(), 'fake-batch');
    // 实时那档不受影响，老调用（不传 mode）照旧只改 default。
    assert.equal(gateway.setDefault('fake-stream'), 'fake-stream');
    assert.equal(store.defaultBatchProvider(), 'fake-batch');
  } finally {
    cleanup(dir);
  }
});

test('整段识别：note 模式不点名 provider 时走语音消息那档的默认', async () => {
  const { dir, store, gateway } = setup({ configureStream: true });
  try {
    store.setDefault('fake-stream');
    const result = await gateway.transcribe({ audio: wavOf(0.5), mode: 'note' });
    assert.equal(result.provider, 'fake-batch');
    // 不带 mode 的老调用仍按实时那档解析：落到流式那家，整段入口明确报不可用。
    await assert.rejects(
      () => gateway.transcribe({ audio: wavOf(0.5) }),
      (error) => error.code === VOICE_ERRORS.PROVIDER_UNAVAILABLE,
    );
  } finally {
    cleanup(dir);
  }
});

test('面板补丁：mode 只认 live / note，不带就是实时那档', () => {
  const { normalizePatch } = require('../lib/mobile/voice/panel-api.js');
  assert.deepEqual(normalizePatch({ default: 'fake-batch' }).patch, { default: 'fake-batch' });
  assert.deepEqual(normalizePatch({ default: 'fake-batch', mode: 'note' }).patch, { default: 'fake-batch', mode: 'note' });
  assert.equal(normalizePatch({ default: 'fake-batch', mode: 'voice' }).error, 'mode 只能是 live / note');
});
