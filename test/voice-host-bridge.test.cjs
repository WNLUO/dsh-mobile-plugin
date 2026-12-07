// 2026-12-07：宿主语音适配器要同时吃下 0.2.x 注册表契约与旧宿主契约，两条都钉住。
// 来源 PR #87：resolve() 不传参、Buffer 直接喂 transcribe() 会让 host provider 永远不可用。
'use strict';

// 宿主语音适配器必须同时适配两种宿主契约：
//   - 0.2.x 注册表：resolve({ audio }) -> { provider, audio, language }，transcribe(spec, signal)
//   - 旧宿主：resolve() -> provider，provider.transcribe(audio, { signal })

const test = require('node:test');
const assert = require('node:assert/strict');

const { createHostBridge, createHostProvider } = require('../lib/mobile/voice/providers/host.js');

function registryHost() {
  const calls = [];
  const provider = { info: { id: 'tinyasr-local', name: 'tinyasr' }, transcribe: async () => ({ text: '旧契约' }) };
  const service = {
    resolve(request) {
      calls.push(['resolve', request]);
      return { provider, audio: request.audio, language: 'auto' };
    },
    async transcribe(spec, signal) {
      calls.push(['transcribe', spec.audio && spec.audio.length]);
      signal.throwIfAborted();
      return { text: 'регистри' };
    },
  };
  const ctx = { root: { get: (name) => (name === 'speechToText' ? service : undefined) } };
  return { ctx, calls, service };
}

test('host 适配器走 0.2.x 注册表：resolve({audio}) + transcribe(spec, signal)', async () => {
  const { ctx, calls } = registryHost();
  const host = createHostProvider(createHostBridge(ctx));
  assert.equal(host.ready(), true);
  assert.equal(await host.hostProviderId(), 'tinyasr-local');
  const result = await host.transcribe({ audio: Buffer.alloc(3200), signal: new AbortController().signal });
  assert.equal(result.text, 'регистри');
  assert.equal(calls[0][0], 'resolve');
  const transcribeCall = calls.find(([kind]) => kind === 'transcribe');
  assert.ok(transcribeCall, 'the registry transcribe was used');
  assert.equal(transcribeCall[1], 3200);
});

test('host 适配器对旧宿主保持兼容', async () => {
  const provider = { id: 'deepseek-asr', transcribe: async () => ({ text: '旧契约' }) };
  const service = { resolve: () => provider };
  const ctx = { root: { get: (name) => (name === 'speechToText' ? service : undefined) } };
  const host = createHostProvider(createHostBridge(ctx));
  assert.equal(await host.hostProviderId(), 'deepseek-asr');
  const result = await host.transcribe({ audio: Buffer.alloc(3200) });
  assert.equal(result.text, '旧契约');
});
