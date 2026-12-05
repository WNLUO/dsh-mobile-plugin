// 2026-12-06：朗读接口守卫——宿主 textToSpeech 委托、PCM→WAV 封装、错误分类与限额。
'use strict';

/**
 * 朗读桥（`lib/mobile/voice/speak.js`）的纯本地仿真测试。
 *
 * 钉住几条最容易被改坏的契约：
 *  - 服务没装时回 PROVIDER_UNAVAILABLE，不抛裸错；
 *  - 文本非空、超限都先挡住，不送到宿主（省钱、也别让 provider 拒）；
 *  - resolve + synthesize 收 PCM，封成 24kHz/16bit/mono 的 WAV（头部字段对）；
 *  - 宿主的分类失败码映射到我们的协议码，认不出的统一 FAILED；
 *  - voice 只在给了的时候才进 resolve 请求。
 *
 * 不联网：宿主服务是假的，音频是内存里拼的字节。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../lib/mobile/voice/protocol.js');
const speak = require('../lib/mobile/voice/speak.js');
const { VOICE_ERRORS } = protocol;

/** 一个能用的宿主 TTS 服务假体；resolve 记下收到的请求，synthesize 吐固定 PCM。 */
function fakeService({ pcm = Buffer.from([1, 2, 3, 4]), failResolve, failSynthesize } = {}) {
  const seen = { resolveRequests: [], spec: null };
  return {
    seen,
    resolve(req) {
      seen.resolveRequests.push(req);
      if (failResolve) throw failResolve;
      return { text: req.text, voice: req.voice || 'stella', providerId: 'deepseek-tts' };
    },
    async *synthesize(spec, signal) {
      seen.spec = spec;
      if (failSynthesize) throw failSynthesize;
      yield pcm.subarray(0, 2);
      yield pcm.subarray(2);
    },
    snapshot() {
      return { provider: { id: 'deepseek-tts', voices: ['stella', 'tide'] } };
    },
  };
}

test('宿主没装服务时回 provider-unavailable，不抛裸错', async () => {
  await assert.rejects(
    () => speak.synthesizeToWav({ service: null, text: '你好' }),
    (error) => error.code === VOICE_ERRORS.PROVIDER_UNAVAILABLE,
  );
  await assert.rejects(
    () => speak.synthesizeToWav({ service: { resolve() {} }, text: '你好' }),
    (error) => error.code === VOICE_ERRORS.PROVIDER_UNAVAILABLE,
  );
});

test('空文本与超限文本在送到宿主前就被挡下', async () => {
  const service = fakeService();
  for (const bad of ['', '   ', null, 42]) {
    await assert.rejects(
      () => speak.synthesizeToWav({ service, text: bad }),
      (error) => error.code === VOICE_ERRORS.INVALID_AUDIO,
    );
  }
  assert.equal(service.seen.resolveRequests.length, 0, '坏输入不该触达宿主');

  const tooLong = '字'.repeat(speak.SPEAK_MAX_CHARS + 1);
  await assert.rejects(
    () => speak.synthesizeToWav({ service, text: tooLong }),
    (error) => error.code === VOICE_ERRORS.TOO_LONG,
  );
  assert.equal(service.seen.resolveRequests.length, 0, '超长文本不该触达宿主');
});

test('正常合成：拼回 PCM，封成 24kHz/16bit/mono 的 WAV', async () => {
  const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
  const service = fakeService({ pcm });
  const wav = await speak.synthesizeToWav({ service, text: '你好世界' });
  assert.ok(Buffer.isBuffer(wav));
  // TTS 是 24kHz，protocol.parseWav 硬校验 16k（语音输入口径），这里直接读 WAV 头核对。
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), speak.TTS_SAMPLE_RATE, '采样率 24kHz');
  assert.equal(wav.readUInt16LE(22), speak.TTS_CHANNELS, '单声道');
  assert.equal(wav.readUInt16LE(34), speak.TTS_BITS, '16bit');
  assert.equal(wav.readUInt32LE(40), pcm.length, 'data 块长度等于 PCM 字节数');
  assert.deepEqual(wav.subarray(44), pcm, 'PCM 字节原样拼回，不多不少');
});

test('voice 只在给了的时候才进 resolve 请求', async () => {
  const withVoice = fakeService();
  await speak.synthesizeToWav({ service: withVoice, text: '你好', voice: 'tide' });
  assert.equal(withVoice.seen.resolveRequests[0].voice, 'tide');

  const without = fakeService();
  await speak.synthesizeToWav({ service: without, text: '你好' });
  assert.equal(without.seen.resolveRequests[0].voice, undefined, '没指定音色就不塞字段');
});

test('宿主分类失败码映射正确，认不出的归 FAILED', () => {
  const cases = [
    ['rate-limited', VOICE_ERRORS.RATE_LIMITED],
    ['quota-exceeded', VOICE_ERRORS.QUOTA],
    ['timeout', VOICE_ERRORS.TIMEOUT],
    ['sign-in-required', VOICE_ERRORS.PROVIDER_UNAVAILABLE],
    ['service-unavailable', VOICE_ERRORS.PROVIDER_UNAVAILABLE],
    ['something-new', VOICE_ERRORS.FAILED],
    [undefined, VOICE_ERRORS.FAILED],
  ];
  for (const [hostCode, expected] of cases) {
    assert.equal(speak.classifyHostError(hostCode ? { code: hostCode } : new Error('x')).code, expected);
  }
});

test('resolve / synthesize 抛的分类错都按协议码回，裸错归 FAILED', async () => {
  const resolveFail = fakeService({ failResolve: { code: 'quota-exceeded' } });
  await assert.rejects(
    () => speak.synthesizeToWav({ service: resolveFail, text: '你好' }),
    (error) => error.code === VOICE_ERRORS.QUOTA,
  );

  const synthFail = fakeService({ failSynthesize: { code: 'rate-limited' } });
  await assert.rejects(
    () => speak.synthesizeToWav({ service: synthFail, text: '你好' }),
    (error) => error.code === VOICE_ERRORS.RATE_LIMITED,
  );

  const bareFail = fakeService({ failSynthesize: new Error('boom') });
  await assert.rejects(
    () => speak.synthesizeToWav({ service: bareFail, text: '你好' }),
    (error) => error.code === VOICE_ERRORS.FAILED,
  );
});

test('能力探测：服务在/不在都回结构化结果，不抛', () => {
  const ctx = {
    get(name) { return name === 'textToSpeech' ? fakeService() : null; },
  };
  const ok = speak.speakCapabilities(ctx);
  assert.equal(ok.available, true);
  assert.deepEqual(ok.voices, ['stella', 'tide']);
  assert.equal(speak.speakCapabilities({ get: () => null }).available, false);
  assert.equal(speak.speakCapabilities(null).available, false);
});
