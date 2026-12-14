// 2026-12-14：agyTranslationEnabled 缺省关的守卫：即使宿主里有 dsh-agy-link 的译文事件，历史、直播、
// 补读与设置投影都与没有这个功能时一致——不登记、不改写回复、不发 resync、不多读一页。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const LIB = path.resolve(__dirname, '../lib');
const agy = require(path.join(LIB, 'mobile/agy-translation.cjs'));
const { deriveMessages } = require(path.join(LIB, 'mobile/history-derive.js'));
const { handleStream } = require(path.join(LIB, 'mobile/stream.js'));
const { recoverTranslations } = require(path.join(LIB, 'mobile/host-bridge/shims.js'));
const { configOf, RemoteControlSettingsSchema } = require(path.join(LIB, 'relay/config-store.js'));
const { defaultState } = require(path.join(LIB, 'relay/core.js'));

const event = (type, seq, data) => ({ type, seq, time: seq, data });
const reply = (id = 'reply', seq = 3) => event('assistant/message', seq, { turn: 1, message: { id, role: 'assistant', content: [
  { type: 'text', text: 'Original reply' },
  { type: 'reasoning', text: 'Existing thought' },
] } });
const translation = (seq = 4, text = '译文', messageId = 'reply') => event(agy.TRANSLATION_EVENT, seq, { messageId, text });
const page = () => [event('user/message', 1, { id: 'user', role: 'user', content: [{ type: 'text', text: 'Question' }] }),
  event('turn/start', 2, { turn: 1 }), reply()];

class Response extends EventEmitter {
  constructor() { super(); this.parts = []; this.writableLength = 0; this.writableEnded = false; this.destroyed = false; }
  writeHead(status, headers) { this.status = status; this.headers = headers; }
  setHeader() {}
  flushHeaders() {}
  flush() {}
  write(chunk) { this.parts.push(String(chunk)); return true; }
  end(chunk) { if (chunk) this.parts.push(String(chunk)); this.writableEnded = true; this.emit('finish'); }
  frames() { return this.parts.join('').split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))); }
}
const ok = value => ({ result: { ok: true, value } });
function context(events, frames, sessionId) {
  return { apiProxy: {
    sessions: { history: async () => ok({ events, hasMore: false }) },
    events: { mux: async function* () { for (const item of frames) yield { payload: { type: 'session/event', sessionId, event: item } }; } },
  } };
}

test('缺省关：设置投影、默认状态与 schema 都是 false，只有显式 true 才开', () => {
  assert.equal(defaultState().agyTranslationEnabled, false);
  assert.equal(configOf({}).agyTranslationEnabled, false);
  assert.equal(configOf({ agyTranslationEnabled: 'yes' }).agyTranslationEnabled, false);
  assert.equal(configOf({ agyTranslationEnabled: true }).agyTranslationEnabled, true);
  assert.equal(RemoteControlSettingsSchema({ name: '' }).agyTranslationEnabled, false);
  assert.throws(() => RemoteControlSettingsSchema({ name: '', agyTranslationEnabled: 'yes' }));
});

test('关着：模块入口全部原样放行，不登记任何译文', () => {
  assert.equal(agy.translationEnabled(), false, '没注入开关就当关');
  assert.equal(agy.validTranslation(translation()), false);
  assert.equal(agy.noteTranslation('off', translation()), false);
  assert.equal(agy.noteTranslations('off', [translation()]).size, 0);
  const source = reply();
  assert.equal(agy.translateEvent('off', source), source);
  assert.equal(agy.translationVersion('off'), 0);
  agy.configureTranslation({ enabled: () => { throw new Error('broken getter'); } });
  assert.equal(agy.translationEnabled(), false, '取值器坏了也当关');
  agy.configureTranslation({});
});

test('关着：历史折叠里回复保持原文，没有「查看原文」一步，指纹不受译文影响', () => {
  const plain = deriveMessages(page(), 'off-history-plain');
  const withEvent = deriveMessages([...page(), translation()], 'off-history-event');
  const row = withEvent.find(item => item.id === 'reply');
  assert.match(row.text, /^Original reply/);
  assert.equal(JSON.stringify(withEvent).includes('查看原文'), false);
  assert.equal(JSON.stringify(withEvent).includes('译文'), false);
  assert.deepEqual(row, plain.find(item => item.id === 'reply'));
});

test('关着：补读入口不多读一页，原样交回这一页', async () => {
  const events = [reply(), translation()];
  const ctx = { apiProxy: new Proxy({}, { get() { throw new Error('must not read the host'); } }) };
  const result = await recoverTranslations(ctx, 'off-recover', events, { kind: 'session', sessionId: 'off-recover' });
  assert.equal(result.value, events);
});

test('关着：直播不发 resync，回复照原样下发', async () => {
  const sessionId = 'off-live';
  const res = new Response();
  await handleStream(context(page(), [reply(), translation(), event('turn/end', 5, { turn: 1 })], sessionId),
    { url: '/session/stream?sessionId=' + sessionId, headers: {} }, res);
  const frames = res.frames();
  assert.equal(frames.some(frame => frame.type === 'session/resync-required' && !frame.final), false);
  const replies = frames.filter(frame => frame.type === 'assistant/message');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].data.message.content[0].text, 'Original reply');
});
