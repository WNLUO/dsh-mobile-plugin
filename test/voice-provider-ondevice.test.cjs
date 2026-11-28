// 端侧 provider 适配器：能力声明、本地优先编排、模型缺失降级与错误映射。不联网，不碰真手机。
// 2026-11-28：只读能力条目的接线——进能力表 / 面板，但不进可调用 provider 列表。
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ondevice = require('../lib/mobile/voice/providers/local/ondevice.js');
const { validateProvider, capabilityOf, PROVIDER_STATUS } = require('../lib/mobile/voice/voice-provider.js');
const { createProviderRegistry } = require('../lib/mobile/voice/providers/registry.js');
const { createHostProvider } = require('../lib/mobile/voice/providers/host.js');
const { createVoiceGateway } = require('../lib/mobile/voice/gateway.js');
const { createVoiceSettingsStore } = require('../lib/mobile/voice/settings.js');
const { VOICE_ERRORS } = require('../lib/mobile/voice/protocol.js');

test('形状符合适配器契约：id=ondevice、kind=local、流式与整段都声明', () => {
  const check = validateProvider(ondevice);
  assert.deepEqual(check, { ok: true, errors: [] });
  assert.equal(ondevice.id, 'ondevice');
  assert.equal(ondevice.kind, 'local');
  assert.equal(ondevice.batch, true);
  assert.equal(ondevice.streaming, true);
  // 端侧不需要任何配置项，也不该出现密钥字段。
  assert.deepEqual(ondevice.configFields, []);
});

test('能力表白名单形状：不带配置项与密钥，语种含 auto', () => {
  const row = capabilityOf(ondevice, PROVIDER_STATUS.AVAILABLE);
  assert.equal(row.id, 'ondevice');
  assert.equal(row.kind, undefined);
  assert.equal(row.status, 'available');
  assert.ok(row.languages.includes('auto'));
  assert.equal(row.hotwords, false);
  assert.equal(row.maxSeconds, 300);
  assert.equal(row.maxBytes, 8 * 1024 * 1024);
  assert.deepEqual(ondevice.features, {
    punctuation: true,
    itn: true,
    langDetect: true,
    diarization: false,
  });
});

test('插件侧状态恒为 available：它声明的是手机端能力，不是电脑能代跑', () => {
  assert.equal(ondevice.status(), PROVIDER_STATUS.AVAILABLE);
  assert.equal(ondevice.ready(), true);
  assert.equal(ondevice.ready({}), true);
  assert.equal(ondevice.ready({ enabled: false }), false);
});

test('插件侧调用 transcribe / stream 明确报不可用，不假装能调手机模型', async () => {
  await assert.rejects(
    () => ondevice.transcribe({ config: {}, audio: Buffer.alloc(0), hints: {} }),
    (error) => {
      assert.equal(error.code, VOICE_ERRORS.PROVIDER_UNAVAILABLE);
      assert.match(error.message, /手机上执行/);
      return true;
    },
  );
  assert.throws(
    () => ondevice.stream({ hints: {}, onPartial() {}, onFinal() {}, onError() {} }),
    (error) => error.code === VOICE_ERRORS.PROVIDER_UNAVAILABLE,
  );
  assert.equal(ondevice.execution, 'on-device');
});

test('本地优先：端侧模型可用时只走本地，音频不出手机', () => {
  const plan = ondevice.planLocalFirst({ onDeviceReady: true, online: true, cloudProviders: ['host', 'volc'] });
  assert.deepEqual(plan, { order: ['ondevice'], local: true, notice: null });
});

test('模型缺失时降级：在线退回云端顺序，离线给装模型提示', () => {
  const online = ondevice.planLocalFirst({
    onDeviceReady: false,
    online: true,
    cloudProviders: ['host', 'deepseek-direct'],
  });
  assert.deepEqual(online, { order: ['host', 'deepseek-direct'], local: false, notice: null });

  const offline = ondevice.planLocalFirst({ onDeviceReady: false, online: false, cloudProviders: ['host'] });
  assert.deepEqual(offline.order, []);
  assert.equal(offline.local, false);
  assert.match(offline.notice, /端侧识别模型/);
});

test('本地优先不会把 ondevice 混进云端顺序，也不会重复', () => {
  const plan = ondevice.planLocalFirst({
    onDeviceReady: false,
    online: true,
    cloudProviders: ['ondevice', 'host', '', null, 'host'],
  });
  assert.deepEqual(plan.order, ['host', 'host']);
});

test('适配器源码不引网络库：端侧这条链不联网', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'lib/mobile/voice/providers/local/ondevice.js'),
    'utf8',
  );
  assert.ok(!/require\(['"](?:node:)?(?:http|https|net|tls|ws|undici)['"]\)/.test(source));
  assert.ok(!/fetch\(/.test(source));
});

test('只读能力条目：能力表里有 ondevice，可调用列表 / 默认项 / 网关都不选它', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ondevice-'));
  try {
    const store = createVoiceSettingsStore({ file: path.join(dir, 'voice.json') });
    const registry = createProviderRegistry({
      store,
      providers: [],
      hostProvider: createHostProvider({ available: false }),
    });

    const rows = registry.capabilities();
    const row = rows.find((item) => item.id === 'ondevice');
    assert.ok(row, '能力表里缺 ondevice 这一行');
    assert.equal(row.capabilityOnly, true);
    assert.equal(row.selectable, false);
    assert.equal(row.localOnly, true);
    assert.equal(row.execution, 'on-device');
    assert.equal(row.requiresKey, false);
    assert.equal(row.requiresHostConfig, false);
    assert.equal(row.status, PROVIDER_STATUS.AVAILABLE);
    // 只读条目排在所有可调用 provider 之后：App 旧版解析在缺 default 时会挑第一个能识别的行。
    assert.equal(rows.at(-1).id, 'ondevice');
    assert.ok(!registry.availableIds().includes('ondevice'));
    assert.notEqual(registry.defaultId(), 'ondevice');

    const gateway = createVoiceGateway({ registry, store, lang: null, lexicon: null, postprocess: null });
    // 没有可调用的 provider 时 default 是 null，不能把端侧这条当成电脑侧的默认。
    assert.equal(gateway.capabilities().default, null);
    assert.throws(
      () => gateway.resolveProvider('ondevice'),
      (error) => error.code === VOICE_ERRORS.PROVIDER_UNAVAILABLE && /手机本地/.test(error.message),
    );

    const panelRow = gateway.panelView().providers.find((item) => item.id === 'ondevice');
    assert.ok(panelRow, '面板视图里缺 ondevice 这一行');
    assert.equal(panelRow.capabilityOnly, true);
    assert.equal(panelRow.selectable, false);
    assert.equal(panelRow.localOnly, true);
    assert.deepEqual(panelRow.fields, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
