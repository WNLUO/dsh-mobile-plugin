// 国内语音厂商适配器的 loopback 仿真：本地起 http/ws 替身，验证请求形状、鉴权、结果解析、错误映射与取消。
// 不联网；四家各一套，替身只实现适配器实际会走的那几条消息。
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

const volc = require('../lib/mobile/voice/providers/cn/volc.js');
const xfyun = require('../lib/mobile/voice/providers/cn/xfyun.js');
const tencent = require('../lib/mobile/voice/providers/cn/tencent.js');
const aliyun = require('../lib/mobile/voice/providers/cn/aliyun.js');

// 假的本地凭据：拼出来避免被当成真密钥。
const piece = (...parts) => parts.join('-');
const VOLC_KEY = piece('volc', 'local', 'k');
const XF_APP_ID = piece('app', 'local');
const XF_KEY = piece('xf', 'local', 'k');
const TC_ID = piece('id', 'local');
const TC_KEY = piece('tc', 'local', 'k');
const TC_STREAM_KEY = piece('tcs', 'local', 'k');
const ALI_ID = piece('ali', 'cache', 'id');
const ALI_SECRET = piece('ali', 'local', 's');

function withTimeout(promise, ms = 5000) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('等待超时')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function waitFor(fn, timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor 超时');
}

async function startWs(handler) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  server.on('connection', handler);
  return {
    port: server.address().port,
    clients: server.clients,
    close: () => new Promise((resolve) => {
      for (const ws of server.clients) {
        try { ws.terminate(); } catch {}
      }
      server.close(() => resolve());
    }),
  };
}

async function startHttp(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function sink() {
  const out = { partials: [], finals: [], errors: [], resolve: null };
  out.done = new Promise((resolve) => { out.resolve = resolve; });
  out.onPartial = (text) => out.partials.push(text);
  out.onFinal = (text, extra) => { out.finals.push({ text, extra }); out.resolve(); };
  out.onError = (err) => { out.errors.push(err); out.resolve(); };
  return out;
}

function pcmChunk(seed, bytes = 640) {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 1) buf[i] = (seed + i) & 0xff;
  return buf;
}

// ---------- 火山帧工具（客户端解析/服务端构造对称） ----------

function clientFrame(buf) {
  return {
    header: buf.subarray(0, 4),
    messageType: (buf[1] >> 4) & 0x0f,
    flags: buf[1] & 0x0f,
    payload: buf.subarray(8, 8 + buf.readUInt32BE(4)),
  };
}

let serverFrameSeq = 1;
function serverFrame(obj, flags = 0) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.from([0x11, 0x90 | flags, 0x10, 0x00]);
  // 服务端帧比客户端多一个 4 字节 sequence（见 volc 适配器里 parseServerFrame 的说明）。
  const seq = Buffer.alloc(4);
  seq.writeUInt32BE(serverFrameSeq++, 0);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, seq, size, payload]);
}

function serverErrorFrame(code, message) {
  const msg = Buffer.from(message, 'utf8');
  const header = Buffer.from([0x11, 0xf0, 0x10, 0x00]);
  const codeBuf = Buffer.alloc(4);
  codeBuf.writeUInt32BE(code, 0);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msg.length, 0);
  return Buffer.concat([header, codeBuf, lenBuf, msg]);
}

test('四家适配器：契约对象形状与 ready/能力真值', () => {
  const providers = [volc, xfyun, tencent, aliyun];
  const ids = providers.map((p) => p.id);
  assert.deepEqual(ids, ['volc', 'xfyun', 'tencent', 'aliyun']);
  for (const p of providers) {
    assert.equal(p.kind, 'cn');
    assert.equal(typeof p.name, 'string');
    assert.equal(typeof p.batch, 'boolean');
    assert.equal(typeof p.streaming, 'boolean');
    assert.ok(Array.isArray(p.languages) && p.languages.length > 0);
    assert.equal(typeof p.hotwords, 'boolean');
    assert.ok(p.maxSeconds > 0 && p.maxBytes > 0);
    assert.ok(Array.isArray(p.configFields) && p.configFields.length > 0);
    assert.equal(typeof p.ready, 'function');
    assert.equal(typeof p.transcribe, 'function');
    assert.equal(typeof p.stream, 'function');
  }

  assert.equal(volc.streaming, true);
  assert.equal(volc.batch, false);
  assert.equal(xfyun.batch, false);
  assert.equal(aliyun.batch, false);
  assert.equal(tencent.batch, true);
  assert.equal(tencent.streaming, true);
  assert.ok(volc.languages.includes('auto'));

  // 密钥字段必须标 secret，且 ready 只认真实配齐的配置。
  for (const p of providers) {
    assert.ok(p.configFields.some((f) => f.secret === true), `${p.id} 应至少有一个密钥字段`);
    assert.equal(p.ready({}), false);
  }
  assert.equal(volc.ready({ apiKey: 'k' }), true);
  assert.equal(xfyun.ready({ appId: 'a' }), false);
  assert.equal(xfyun.ready({ appId: 'a', apiKey: 'k' }), true);
  assert.equal(tencent.ready({ secretId: 'id', secretKey: 'key' }), true);
  assert.equal(aliyun.ready({ accessKeyId: 'id', accessKeySecret: 'secret', appKey: 'app' }), true);
});

test('火山：流式请求形状、X-Api-Key 鉴权、corpus 热词、partial/final 解析', async (t) => {
  const captured = { url: null, headers: null, frames: [] };
  const server = await startWs((ws, req) => {
    captured.url = req.url;
    captured.headers = req.headers;
    ws.on('message', (raw) => {
      const frame = clientFrame(Buffer.from(raw));
      captured.frames.push(frame);
      if (frame.messageType === 0x2 && frame.flags === 0x2) {
        ws.send(serverFrame({ result: { text: '你好' } }));
        ws.send(serverFrame({ result: { text: '你好世界' }, sequence: -1 }, 0x2));
      }
    });
  });
  t.after(() => server.close());

  const result = sink();
  const session = volc.stream({
    config: { apiKey: VOLC_KEY, endpoint: `ws://127.0.0.1:${server.port}/api/v3/sauc/bigmodel` },
    hints: { lang: 'zh', hotwords: ['Flutter', '声纹'], context: '' },
    onPartial: result.onPartial,
    onFinal: result.onFinal,
    onError: result.onError,
  });

  const first = pcmChunk(1);
  const second = pcmChunk(2);
  session.push(first, 1);
  session.push(second, 2);
  session.finish();
  await withTimeout(result.done);
  session.cancel();

  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.partials, ['你好']);
  assert.equal(result.finals[0].text, '你好世界');
  assert.equal(result.finals[0].extra.lang, 'zh');

  // 鉴权头与地址：key 只在头部，不进 URL。
  assert.equal(captured.headers['x-api-key'], VOLC_KEY);
  assert.ok(!String(captured.url).includes(VOLC_KEY));
  assert.ok(captured.headers['x-api-resource-id'] === 'volc.bigasr.sauc.duration');

  const [jsonFrame, audio1, audio2, lastFrame] = captured.frames;
  assert.deepEqual([...jsonFrame.header], [0x11, 0x10, 0x10, 0x00]);
  assert.equal(jsonFrame.messageType, 0x1);
  const request = JSON.parse(jsonFrame.payload.toString('utf8'));
  assert.equal(request.audio.rate, 16000);
  assert.equal(request.audio.bits, 16);
  assert.equal(request.audio.channel, 1);
  assert.equal(request.audio.language, 'zh-CN');
  const corpus = JSON.parse(request.request.corpus.context);
  assert.equal(corpus.context, 'Flutter,声纹');

  assert.equal(audio1.messageType, 0x2);
  assert.deepEqual(audio1.payload, first);
  assert.deepEqual(audio2.payload, second);
  assert.equal(lastFrame.flags, 0x2);
  assert.equal(lastFrame.payload.length, 0);
});

test('火山：错误码映射到统一错误，且错误信息不含 key', async (t) => {
  const cases = [
    { code: 45000081, expected: 'voice-rate-limited' },
    { code: 45000002, expected: 'voice-invalid-audio' },
    { code: 45000151, expected: 'voice-provider-unavailable' },
  ];
  for (const item of cases) {
    const server = await startWs((ws) => {
      ws.send(serverErrorFrame(item.code, 'service limited'));
    });
    t.after(() => server.close());
    const result = sink();
    volc.stream({
      config: { apiKey: VOLC_KEY, endpoint: `ws://127.0.0.1:${server.port}/api/v3/sauc/bigmodel` },
      hints: { lang: 'zh' },
      onError: result.onError,
      onFinal: result.onFinal,
    });
    await withTimeout(result.done);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].code, item.expected);
    assert.ok(!String(result.errors[0].message).includes(VOLC_KEY));
  }
});

test('火山：取消后不再回调，连接被关掉', async (t) => {
  let closed = false;
  const server = await startWs((ws) => {
    ws.on('close', () => { closed = true; });
  });
  t.after(() => server.close());

  const result = sink();
  const session = volc.stream({
    config: { apiKey: 'k', endpoint: `ws://127.0.0.1:${server.port}/api/v3/sauc/bigmodel` },
    hints: { lang: 'auto' },
    onPartial: result.onPartial,
    onFinal: result.onFinal,
    onError: result.onError,
  });
  session.push(pcmChunk(3), 1);
  await waitFor(() => server.clients.size > 0);
  session.cancel();
  await waitFor(() => closed);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(result.finals.length, 0);
  assert.equal(result.errors.length, 0);
});

test('火山：abort 信号以 cancelled 错误收尾', async (t) => {
  const server = await startWs(() => {});
  t.after(() => server.close());
  const result = sink();
  const controller = new AbortController();
  volc.stream({
    config: { apiKey: 'k', endpoint: `ws://127.0.0.1:${server.port}/api/v3/sauc/bigmodel` },
    hints: { lang: 'zh' },
    signal: controller.signal,
    onFinal: result.onFinal,
    onError: result.onError,
  });
  await waitFor(() => server.clients.size > 0);
  controller.abort();
  await withTimeout(result.done);
  assert.equal(result.errors[0].cancelled, true);
});

// 讯飞 RTASR 标准版结果：data 是 JSON 字符串，cn.st.rt[].ws[].cw[].w，st.type 0 定稿 / 1 中间。
function xfResultData(type, words) {
  return JSON.stringify({
    cn: { st: { type, rt: [{ ws: words.map((w) => ({ cw: [{ w }] })) }] } },
  });
}

test('讯飞：秒级 ts 签名、二进制音频/结束帧、cn.st.rt 结果与 type 语义', async (t) => {
  const captured = { query: null, frames: [] };
  const server = await startWs((ws, req) => {
    captured.query = Object.fromEntries(new URL(req.url, 'ws://127.0.0.1').searchParams);
    ws.on('message', (raw, isBinary) => {
      const buf = Buffer.from(raw);
      captured.frames.push({ raw: buf, isBinary });
      let msg = null;
      try { msg = JSON.parse(buf.toString('utf8')); } catch {}
      // 结束包按内容判定，帧类型对不对由下面的断言校验。
      const isEnd = Boolean(msg && (msg.end === true || msg.data === JSON.stringify({ end: true })));
      ws.send(JSON.stringify({
        action: 'result',
        code: '0',
        data: isEnd ? xfResultData('0', ['讯', '飞']) : xfResultData('1', ['讯']),
      }));
      if (isEnd) ws.close();
    });
  });
  t.after(() => server.close());

  const result = sink();
  const session = xfyun.stream({
    config: { appId: XF_APP_ID, apiKey: XF_KEY, endpoint: `ws://127.0.0.1:${server.port}/v1/ws` },
    hints: { lang: 'zh', hotwords: ['声纹'] },
    onPartial: result.onPartial,
    onFinal: result.onFinal,
    onError: result.onError,
  });
  const chunk = pcmChunk(9);
  session.push(chunk, 1);
  session.finish();
  await withTimeout(result.done);
  session.cancel();

  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.partials, ['讯', '讯飞']);
  assert.equal(result.finals[0].text, '讯飞');
  assert.equal(result.finals[0].extra.lang, 'zh');

  // ts 是从 1970 起的秒数（10 位），不是毫秒；签名按 Base64(HmacSHA1(MD5(appid+ts), apiKey)) 复算校验。
  assert.match(captured.query.ts, /^\d{10}$/);
  assert.ok(Math.abs(Number(captured.query.ts) - Date.now() / 1000) < 60);
  const md5Hex = crypto.createHash('md5').update(`${XF_APP_ID}${captured.query.ts}`).digest('hex');
  const expected = crypto.createHmac('sha1', XF_KEY).update(md5Hex, 'utf8').digest('base64');
  assert.equal(captured.query.signa, expected);
  assert.equal(captured.query.appid, XF_APP_ID);
  assert.equal(captured.query.lang, 'cn');
  assert.equal(captured.query.hotwd, '声纹');

  // 音频与结束标记都走二进制帧：音频是裸 PCM，结束是 {"end": true}，不再 base64 套 JSON。
  assert.equal(captured.frames.length, 2);
  const [audioFrame, endFrame] = captured.frames;
  assert.equal(audioFrame.isBinary, true);
  assert.deepEqual(audioFrame.raw, chunk);
  assert.equal(endFrame.isBinary, true);
  assert.deepEqual(JSON.parse(endFrame.raw.toString('utf8')), { end: true });
});

test('讯飞：服务端 error action 映射与取消', async (t) => {
  const server = await startWs((ws) => {
    ws.on('message', () => {
      ws.send(JSON.stringify({ action: 'error', code: '10105', desc: 'invalid appid or unauthorized' }));
    });
  });
  t.after(() => server.close());

  const result = sink();
  const session = xfyun.stream({
    config: { appId: 'a', apiKey: 'k', endpoint: `ws://127.0.0.1:${server.port}/v1/ws` },
    hints: { lang: 'zh' },
    onFinal: result.onFinal,
    onError: result.onError,
  });
  session.push(pcmChunk(4), 1);
  await withTimeout(result.done);
  assert.equal(result.errors[0].code, 'voice-provider-unavailable');
  assert.ok(!result.errors[0].message.includes('k'));

  // 取消：另起一条连接，取消后无回调。
  const idleServer = await startWs(() => {});
  t.after(() => idleServer.close());
  const idle = sink();
  const idleSession = xfyun.stream({
    config: { appId: 'a', apiKey: 'k', endpoint: `ws://127.0.0.1:${idleServer.port}/v1/ws` },
    hints: { lang: 'zh' },
    onFinal: idle.onFinal,
    onError: idle.onError,
  });
  await waitFor(() => idleServer.clients.size > 0);
  idleSession.cancel();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(idle.finals.length, 0);
  assert.equal(idle.errors.length, 0);
});

// ---------- 腾讯 ----------

function tc3Sign({ secretId, secretKey, host, payload, timestamp }) {
  const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\n`;
  const signedHeaders = 'content-type;host';
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256(payload)].join('\n');
  const scope = `${date}/asr/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), scope, sha256(canonicalRequest)].join('\n');
  const kDate = hmac(`TC3${secretKey}`, date);
  const kService = hmac(kDate, 'asr');
  const kSigning = hmac(kService, 'tc3_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

test('腾讯：一句话识别 TC3 签名、请求体与结果解析', async (t) => {
  const captured = { headers: null, body: null };
  const server = await startHttp((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      captured.headers = req.headers;
      captured.body = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Response: { Result: '腾讯一句话', RequestId: 'req-1' } }));
    });
  });
  t.after(() => server.close());

  const audio = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(600, 1)]);
  const out = await tencent.transcribe({
    config: {
      secretId: TC_ID,
      secretKey: TC_KEY,
      endpoint: `http://127.0.0.1:${server.port}/`,
      region: 'ap-shanghai',
    },
    audio,
    hints: { lang: 'zh' },
  });

  assert.equal(out.text, '腾讯一句话');
  assert.equal(out.lang, 'zh');
  assert.equal(captured.headers['x-tc-action'], 'SentenceRecognition');
  assert.equal(captured.headers['x-tc-version'], '2019-06-14');
  assert.equal(captured.headers['x-tc-region'], 'ap-shanghai');
  assert.ok(!captured.headers.authorization.includes(TC_KEY));

  const timestamp = Number(captured.headers['x-tc-timestamp']);
  const host = `127.0.0.1:${server.port}`;
  const expected = tc3Sign({
    secretId: TC_ID,
    secretKey: TC_KEY,
    host,
    payload: captured.body,
    timestamp,
  });
  assert.equal(captured.headers.authorization, expected);

  const body = JSON.parse(captured.body);
  assert.equal(body.EngSerViceType, '16k_zh');
  assert.equal(body.SourceType, 1);
  assert.equal(body.VoiceFormat, 'wav');
  assert.equal(body.Data, audio.toString('base64'));
});

test('腾讯：一句话识别错误映射、超限与信号取消', async (t) => {
  const authServer = await startHttp((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Response: { Error: { Code: 'AuthFailure.SignatureFailure', Message: 'bad sign' }, RequestId: 'r' } }));
    });
  });
  t.after(() => authServer.close());

  await assert.rejects(
    tencent.transcribe({
      config: { secretId: 'id', secretKey: 'key', endpoint: `http://127.0.0.1:${authServer.port}/` },
      audio: Buffer.alloc(10, 1),
      hints: { lang: 'zh' },
    }),
    (err) => err.code === 'voice-provider-unavailable',
  );

  await assert.rejects(
    tencent.transcribe({
      config: { secretId: 'id', secretKey: 'key', endpoint: `http://127.0.0.1:${authServer.port}/` },
      audio: Buffer.alloc(tencent.maxBytes + 1, 1),
      hints: { lang: 'zh' },
    }),
    (err) => err.code === 'voice-too-large',
  );

  const slowServer = await startHttp((req) => {
    req.resume();
  });
  t.after(() => slowServer.close());
  const controller = new AbortController();
  const pending = tencent.transcribe({
    config: { secretId: 'id', secretKey: 'key', endpoint: `http://127.0.0.1:${slowServer.port}/` },
    audio: Buffer.alloc(10, 1),
    hints: { lang: 'zh' },
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, (err) => err.cancelled === true && err.code === 'voice-failed');
});

test('腾讯：实时识别签名参数、音频帧与结果解析', async (t) => {
  const captured = { query: null, audios: [], ended: false };
  const server = await startWs((ws, req) => {
    captured.query = Object.fromEntries(new URL(req.url, 'ws://127.0.0.1').searchParams);
    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        captured.audios.push(Buffer.from(raw));
        return;
      }
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'end') {
        captured.ended = true;
        ws.send(JSON.stringify({ code: 0, result: { slice_type: 0, voice_text_str: '腾讯' } }));
        ws.send(JSON.stringify({ code: 0, final: 1, result: { slice_type: 2, voice_text_str: '流式' } }));
      }
    });
  });
  t.after(() => server.close());

  const result = sink();
  const session = tencent.stream({
    config: {
      secretId: 'id',
      secretKey: TC_STREAM_KEY,
      appId: '1250000000',
      streamEndpoint: `ws://127.0.0.1:${server.port}/asr/v2`,
    },
    hints: { lang: 'zh' },
    onPartial: result.onPartial,
    onFinal: result.onFinal,
    onError: result.onError,
  });
  const chunk = pcmChunk(7);
  session.push(chunk, 1);
  session.finish();
  await withTimeout(result.done);
  session.cancel();

  assert.equal(result.errors.length, 0);
  assert.ok(result.partials.includes('腾讯'));
  assert.equal(result.finals[0].text, '腾讯流式');
  assert.equal(result.finals[0].extra.lang, 'zh');
  assert.deepEqual(captured.audios[0], chunk);
  assert.equal(captured.ended, true);

  const query = captured.query;
  assert.equal(query.secretid, 'id');
  assert.equal(query.engine_model_type, '16k_zh');
  assert.equal(query.voice_format, '1');
  const params = { ...query };
  delete params.signature;
  const expected = crypto.createHmac('sha1', TC_STREAM_KEY)
    .update(`127.0.0.1/asr/v2/1250000000?${Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&')}`, 'utf8')
    .digest('base64');
  assert.equal(query.signature, expected);
});

test('腾讯：实时识别错误码映射', async (t) => {
  const server = await startWs((ws) => {
    ws.send(JSON.stringify({ code: 4002, message: 'auth failed' }));
  });
  t.after(() => server.close());
  const result = sink();
  tencent.stream({
    config: { secretId: 'id', secretKey: 'key', appId: '1', streamEndpoint: `ws://127.0.0.1:${server.port}/asr/v2` },
    hints: { lang: 'zh' },
    onFinal: result.onFinal,
    onError: result.onError,
  });
  await withTimeout(result.done);
  assert.equal(result.errors[0].code, 'voice-provider-unavailable');
  assert.ok(!result.errors[0].message.includes('key'));
});

// ---------- 阿里云 ----------

function rpcExpected(params, secret) {
  const pe = (value) => encodeURIComponent(String(value)).replace(/\+/g, '%20').replace(/\*/g, '%2A').replace(/%7E/g, '~');
  const canonical = Object.keys(params).sort().map((k) => `${pe(k)}=${pe(params[k])}`).join('&');
  const stringToSign = `GET&${pe('/')}&${pe(canonical)}`;
  return crypto.createHmac('sha1', `${secret}&`).update(stringToSign, 'utf8').digest('base64');
}

function parseForm(body) {
  const out = {};
  for (const pair of body.split('&')) {
    const index = pair.indexOf('=');
    if (index < 0) continue;
    out[decodeURIComponent(pair.slice(0, index))] = decodeURIComponent(pair.slice(index + 1));
  }
  return out;
}

test('阿里云：CreateToken 签名、令牌缓存、NLS 流式请求与结果解析', async (t) => {
  const captured = { tokenRequests: [], tokenQuery: null, start: null, audios: [], stop: false };
  const tokenServer = await startHttp((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const form = parseForm(Buffer.concat(chunks).toString('utf8'));
      captured.tokenRequests.push(form);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Token: { Id: 'nls-token-1', ExpireTime: Math.floor(Date.now() / 1000) + 3600 } }));
    });
  });
  t.after(() => tokenServer.close());

  const wsServer = await startWs((ws, req) => {
    captured.tokenQuery = new URL(req.url, 'ws://127.0.0.1').searchParams.get('token');
    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        captured.audios.push(Buffer.from(raw));
        return;
      }
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.header.task === 'start') {
        captured.start = msg.header;
        ws.send(JSON.stringify({ header: { name: 'RecognitionStarted', task_id: 't-1' }, payload: {} }));
        ws.send(JSON.stringify({
          header: { name: 'RecognitionResultChanged', index: 0 },
          payload: { output: '中文', sentence_end: false },
        }));
        return;
      }
      if (msg.header.task === 'stop') {
        captured.stop = true;
        ws.send(JSON.stringify({
          header: { name: 'RecognitionCompleted', status: 20000000 },
          payload: { output: '中文测试', sentence_end: true },
        }));
      }
    });
  });
  t.after(() => wsServer.close());

  const config = {
    accessKeyId: ALI_ID,
    accessKeySecret: ALI_SECRET,
    appKey: 'ali-app',
    tokenEndpoint: `http://127.0.0.1:${tokenServer.port}/`,
    endpoint: `ws://127.0.0.1:${wsServer.port}/ws/v1`,
  };

  const first = sink();
  const session = aliyun.stream({
    config,
    hints: { lang: 'zh' },
    onPartial: first.onPartial,
    onFinal: first.onFinal,
    onError: first.onError,
  });
  const chunk = pcmChunk(11);
  session.push(chunk, 1);
  session.finish();
  await withTimeout(first.done);
  session.cancel();

  assert.equal(first.errors.length, 0);
  assert.ok(first.partials.includes('中文'));
  assert.equal(first.finals[0].text, '中文测试');
  assert.equal(first.finals[0].extra.lang, 'zh');
  assert.equal(captured.tokenQuery, 'nls-token-1');
  assert.deepEqual(captured.audios[0], chunk);
  assert.equal(captured.stop, true);
  assert.equal(captured.start.appkey, 'ali-app');
  assert.equal(captured.start.task, 'start');
  assert.equal(captured.start.format, 'pcm');
  assert.equal(captured.start.sample_rate, 16000);
  assert.equal(captured.start.enable_intermediate_result, true);

  // 令牌请求：Action/AccessKeyId 正确，RPC 签名能复算。
  assert.equal(captured.tokenRequests.length, 1);
  const tokenForm = captured.tokenRequests[0];
  assert.equal(tokenForm.Action, 'CreateToken');
  assert.equal(tokenForm.AccessKeyId, ALI_ID);
  assert.equal(tokenForm.Version, '2019-02-28');
  const signed = { ...tokenForm };
  delete signed.Signature;
  assert.equal(tokenForm.Signature, rpcExpected(signed, ALI_SECRET));

  // 第二次会话必须复用缓存令牌，不再请求 CreateToken。
  const second = sink();
  const session2 = aliyun.stream({
    config,
    hints: { lang: 'zh' },
    onFinal: second.onFinal,
    onError: second.onError,
  });
  session2.push(chunk, 1);
  session2.finish();
  await withTimeout(second.done);
  session2.cancel();
  assert.equal(second.errors.length, 0);
  assert.equal(second.finals[0].text, '中文测试');
  assert.equal(captured.tokenRequests.length, 1);
});

test('阿里云：换令牌失败映射为 provider-unavailable，取消无回调', async (t) => {
  const tokenServer = await startHttp((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Code: 'InvalidAccessKeyId.NotFound', Message: 'invalid key' }));
    });
  });
  t.after(() => tokenServer.close());

  const result = sink();
  aliyun.stream({
    config: {
      accessKeyId: piece('bad', 'id'),
      accessKeySecret: piece('bad', 's'),
      appKey: 'app',
      tokenEndpoint: `http://127.0.0.1:${tokenServer.port}/`,
      endpoint: 'ws://127.0.0.1:1/ws/v1',
    },
    hints: { lang: 'zh' },
    onFinal: result.onFinal,
    onError: result.onError,
  });
  await withTimeout(result.done);
  assert.equal(result.errors[0].code, 'voice-provider-unavailable');
  assert.ok(!result.errors[0].message.includes(piece('bad', 's')));

  // 取消：令牌请求挂起时取消，不再有回调。
  const slowToken = await startHttp((req) => { req.resume(); });
  t.after(() => slowToken.close());
  const idle = sink();
  const idleSession = aliyun.stream({
    config: {
      accessKeyId: piece('slow', 'id'),
      accessKeySecret: piece('slow', 's'),
      appKey: 'app',
      tokenEndpoint: `http://127.0.0.1:${slowToken.port}/`,
      endpoint: 'ws://127.0.0.1:1/ws/v1',
    },
    hints: { lang: 'zh' },
    onFinal: idle.onFinal,
    onError: idle.onError,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  idleSession.cancel();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(idle.finals.length, 0);
  assert.equal(idle.errors.length, 0);
});

test('三家流式适配器：整段入口明确拒绝（batch:false）', async () => {
  await assert.rejects(volc.transcribe({ config: { apiKey: 'k' }, audio: Buffer.alloc(2) }), (err) => err.code === 'voice-provider-unavailable');
  await assert.rejects(xfyun.transcribe({ config: { appId: 'a', apiKey: 'k' }, audio: Buffer.alloc(2) }), (err) => err.code === 'voice-provider-unavailable');
  await assert.rejects(aliyun.transcribe({ config: { accessKeyId: 'i', accessKeySecret: 's', appKey: 'a' }, audio: Buffer.alloc(2) }), (err) => err.code === 'voice-provider-unavailable');
});
