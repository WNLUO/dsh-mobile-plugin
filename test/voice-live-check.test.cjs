// 语音真实账号联调脚本的守卫：不联网，只验跳过语义、打码、--all 覆盖注册表、WAV 头。
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { loadAdapterProviders } = require('../lib/mobile/voice/providers/registry.js');

const SCRIPT_URL = pathToFileURL(path.join(__dirname, '..', 'scripts', 'voice-live-check.mjs')).href;
let scriptPromise = null;
function loadScript() {
  scriptPromise = scriptPromise || import(SCRIPT_URL);
  return scriptPromise;
}

// 假的密钥串，拼出来避免被当成真的。
const piece = (...parts) => parts.join('-');
const FAKE_KEY = piece('fake', 'volc', 'local', 'key');

test('缺凭据按跳过处理，不报错也不发请求', async () => {
  const { runChecks } = await loadScript();
  const { results, summary } = await runChecks({ env: {}, lang: 'auto' });
  const registryCount = loadAdapterProviders().length;

  assert.equal(results.length, registryCount);
  assert.equal(summary.failed, 0);
  assert.equal(summary.passed, 0);
  assert.equal(summary.skipped, registryCount);
  for (const result of results) {
    assert.equal(result.status, 'skip');
    assert.ok(result.missing.length > 0, `${result.id} 应该报出缺的变量`);
    assert.match(result.detail, /^缺环境变量 /);
  }
});

test('命令行参数 --all 覆盖注册表里全部适配器，不在脚本里手抄清单', async () => {
  const { parseArgs, allProviderIds } = await loadScript();
  const registryIds = loadAdapterProviders().map((provider) => provider.id);

  assert.deepEqual(allProviderIds(), registryIds);
  assert.deepEqual(parseArgs(['--all']).providers, registryIds);
  assert.ok(registryIds.length >= 9, '注册表里的适配器不该少于九家');
  assert.equal(new Set(registryIds).size, registryIds.length, '注册表里没有重复 id');
  assert.ok(!registryIds.includes('host'), 'host 是内置适配器，不在真实账号联调清单里');
});

test('缺凭据的跳过行说明缺哪个变量', async () => {
  const { runChecks, formatResult, formatSummary } = await loadScript();
  const { results, summary } = await runChecks({ env: {}, lang: 'auto' });
  for (const result of results) {
    const line = formatResult(result);
    assert.match(line, /^SKIP {2}/);
    assert.match(line, /缺环境变量 DSH_VOICE_/);
  }
  assert.equal(formatSummary(summary), `汇总：0 家通过、0 家失败、${results.length} 家缺凭据`);
});

test('凭据打码：密钥型号的字符串被盖住，报错正文里的原样凭据被替换', async () => {
  const { maskSecret, redactSecrets } = await loadScript();
  const masked = maskSecret(FAKE_KEY);
  assert.ok(!masked.includes(FAKE_KEY));
  assert.ok(masked.startsWith('fa'));
  assert.match(masked, /\*{6}$/);
  assert.equal(maskSecret(''), '');
  assert.ok(!maskSecret('shortkey').includes('shortkey'));

  const message = `鉴权失败：key=${FAKE_KEY} 无效`;
  const scrubbed = redactSecrets(message, [FAKE_KEY]);
  assert.ok(!scrubbed.includes(FAKE_KEY));
  assert.match(scrubbed, /\[已打码\]/);
});

test('没被选中的厂商凭据不会出现在任何输出里', async () => {
  const { runChecks, formatResult } = await loadScript();
  const { results } = await runChecks({
    providers: ['azure'],
    env: { DSH_VOICE_VOLC_API_KEY: FAKE_KEY },
    lang: 'auto',
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'skip');
  const line = formatResult(results[0]);
  assert.ok(!line.includes(FAKE_KEY));
  assert.ok(!JSON.stringify(results).includes(FAKE_KEY));
});

test('生成的 WAV：16 kHz / 单声道 / PCM16 / 1.5 秒，长度为偶数', async () => {
  const { makeWav, makePcm } = await loadScript();
  const wav = makeWav();
  const pcm = makePcm();

  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1, 'PCM');
  assert.equal(wav.readUInt16LE(22), 1, '单声道');
  assert.equal(wav.readUInt32LE(24), 16000, '采样率');
  assert.equal(wav.readUInt32LE(28), 32000, 'byte rate');
  assert.equal(wav.readUInt16LE(32), 2, 'block align');
  assert.equal(wav.readUInt16LE(34), 16, '位深');
  assert.equal(wav.toString('ascii', 36, 40), 'data');

  const expectedBytes = 16000 * 2 * 1.5;
  assert.equal(pcm.length, expectedBytes);
  assert.equal(wav.readUInt32LE(40), expectedBytes);
  assert.equal(wav.readUInt32LE(4), 36 + expectedBytes);
  assert.equal(wav.length, 44 + expectedBytes);
  assert.equal(wav.length % 2, 0);
  assert.equal(pcm.length % 2, 0);
});

test('真跑通路：整段拿到文本记 PASS，流式拿到回调文本也记 PASS', async () => {
  const { checkProvider, formatResult } = await loadScript();
  const base = {
    name: '本地假厂商',
    kind: 'cn',
    languages: ['zh', 'en'],
    hotwords: false,
    maxSeconds: 60,
    maxBytes: 1024 * 1024,
    configFields: [{ key: 'apiKey', label: 'API Key', secret: true, required: true }],
    ready: () => true,
  };
  const env = { DSH_VOICE_FAKEBATCH_API_KEY: FAKE_KEY, DSH_VOICE_FAKESTREAM_API_KEY: FAKE_KEY };

  const batchProvider = {
    ...base,
    id: 'fakebatch',
    batch: true,
    streaming: false,
    async transcribe({ audio, hints }) {
      assert.equal(audio.toString('ascii', 0, 4), 'RIFF');
      assert.equal(hints.lang, 'zh');
      return { text: '你好世界' };
    },
  };
  const batchResult = await checkProvider(batchProvider, { env, mode: 'auto', lang: 'zh' });
  assert.equal(batchResult.status, 'pass');
  assert.equal(batchResult.text, '你好世界');
  assert.match(formatResult(batchResult), /文本：你好世界/);
  assert.ok(!formatResult(batchResult).includes(FAKE_KEY));

  const streamProvider = {
    ...base,
    id: 'fakestream',
    batch: false,
    streaming: true,
    stream({ hints, onFinal }) {
      let bytes = 0;
      return {
        push(pcm) { bytes += pcm.length; },
        finish() {
          setTimeout(() => onFinal(bytes > 0 && hints.lang === 'zh' ? '流式文本' : ''), 5);
        },
        cancel() {},
      };
    },
  };
  const streamResult = await checkProvider(streamProvider, { env, mode: 'auto', lang: 'zh' });
  assert.equal(streamResult.mode, 'stream');
  assert.equal(streamResult.status, 'pass');
  assert.equal(streamResult.text, '流式文本');
  assert.match(formatResult(streamResult), /流式.*文本：流式文本/);
});

test('厂商把凭据回显在错误信息里时，结果行也只出打码后的内容', async () => {
  const { checkProvider, formatResult } = await loadScript();
  const provider = {
    id: 'fakefail',
    name: '本地假厂商',
    kind: 'cn',
    batch: true,
    streaming: false,
    languages: ['zh'],
    hotwords: false,
    maxSeconds: 60,
    maxBytes: 1024 * 1024,
    configFields: [{ key: 'apiKey', label: 'API Key', secret: true, required: true }],
    ready: () => true,
    async transcribe() {
      const error = new Error(`鉴权失败：key=${FAKE_KEY} 无效`);
      error.code = 'voice-provider-unavailable';
      throw error;
    },
  };
  const result = await checkProvider(provider, {
    env: { DSH_VOICE_FAKEFAIL_API_KEY: FAKE_KEY },
    mode: 'auto',
    lang: 'zh',
  });
  assert.equal(result.status, 'fail');
  const line = formatResult(result);
  assert.match(line, /^FAIL/);
  assert.match(line, /voice-provider-unavailable/);
  assert.match(line, /\[已打码\]/);
  assert.ok(!line.includes(FAKE_KEY));
});

test('--wav 的 WAV 解析：口径对得上，格式不对直接报错', async () => {
  const { parseWav, loadWavAudio, makeWav, makePcm } = await loadScript();
  const parsed = parseWav(makeWav());
  assert.equal(parsed.audioFormat, 1);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.sampleRate, 16000);
  assert.equal(parsed.bitsPerSample, 16);
  assert.ok(parsed.pcm.equals(makePcm()));

  assert.throws(() => parseWav(Buffer.from('这不是 WAV')), /WAV/);
  assert.throws(() => loadWavAudio('/definitely/not/here.wav'), /读不到/);
});

test('--wav 参数被解析，并进入严格验收', async () => {
  const { parseArgs } = await loadScript();
  assert.equal(parseArgs(['--all', '--wav=/tmp/a.wav']).wav, '/tmp/a.wav');
  assert.equal(parseArgs(['--provider=volc', '--wav', '/tmp/b.wav']).wav, '/tmp/b.wav');
});

test('带 --wav 时没出文本记 FAIL，不带时仍算「无文本」PASS', async () => {
  const { checkProvider, formatResult, makeWav, makePcm } = await loadScript();
  const audio = { wav: makeWav(), pcm: makePcm() };
  const provider = {
    id: 'fakeempty',
    name: '本地假厂商',
    kind: 'cn',
    batch: true,
    streaming: false,
    languages: ['zh'],
    hotwords: false,
    maxSeconds: 60,
    maxBytes: 1024 * 1024,
    configFields: [{ key: 'apiKey', label: 'API Key', secret: true, required: true }],
    ready: () => true,
    async transcribe() {
      return { text: '' };
    },
  };
  const env = { DSH_VOICE_FAKEEMPTY_API_KEY: FAKE_KEY };

  const loose = await checkProvider(provider, { env, mode: 'auto', lang: 'zh', audio });
  assert.equal(loose.status, 'pass-empty');

  const strict = await checkProvider(provider, { env, mode: 'auto', lang: 'zh', audio, strict: true });
  assert.equal(strict.status, 'fail');
  const line = formatResult(strict);
  assert.match(line, /^FAIL/);
  assert.match(line, /--wav 要求识别文本非空/);
  assert.match(line, /整段/);
});

test('带 --wav 时流式没出文本也记 FAIL，并说明是流式没出字', async () => {
  const { checkProvider, makeWav, makePcm } = await loadScript();
  const provider = {
    id: 'fakeemptyws',
    name: '本地假厂商',
    kind: 'cn',
    batch: false,
    streaming: true,
    languages: ['zh'],
    hotwords: false,
    maxSeconds: 60,
    maxBytes: 1024 * 1024,
    configFields: [{ key: 'apiKey', label: 'API Key', secret: true, required: true }],
    ready: () => true,
    stream({ onFinal }) {
      return {
        push() {},
        finish() { onFinal(''); },
        cancel() {},
      };
    },
  };
  const result = await checkProvider(provider, {
    env: { DSH_VOICE_FAKEEMPTYWS_API_KEY: FAKE_KEY },
    mode: 'auto',
    lang: 'zh',
    audio: { wav: makeWav(), pcm: makePcm() },
    strict: true,
  });
  assert.equal(result.status, 'fail');
  assert.match(result.detail, /--wav 要求识别文本非空/);
  assert.match(result.detail, /流式/);
});
