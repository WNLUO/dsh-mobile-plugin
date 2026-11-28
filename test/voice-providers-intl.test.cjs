// 国外语音厂商适配器测试：每家起本地 loopback HTTP/WS 替身，验证请求形状、鉴权头、
// 解析（含部分结果）、错误码映射与取消。不联网。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { WebSocketServer } = require('ws');

const deepgram = require('../lib/mobile/voice/providers/intl/deepgram.js');
const assemblyai = require('../lib/mobile/voice/providers/intl/assemblyai.js');
const openai = require('../lib/mobile/voice/providers/intl/openai.js');
const azure = require('../lib/mobile/voice/providers/intl/azure.js');
const speechmatics = require('../lib/mobile/voice/providers/intl/speechmatics.js');

const WAV = Buffer.from('RIFF0000WAVEfmt 000000000000data0000', 'utf8');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function waitFor(predicate, timeoutMs = 3000, label = '条件') {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const tick = () => {
      let ok = false;
      try {
        ok = Boolean(predicate());
      } catch {
        ok = false;
      }
      if (ok) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error(`等待超时：${label}`));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function queryOf(url) {
  return new URL(url, 'http://loopback').searchParams;
}

/** 起一个 loopback HTTP 替身；handler(req, res, body) 自己决定怎么回。 */
async function startHttp(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const record = { method: req.method, url: req.url, headers: req.headers, body };
    requests.push(record);
    try {
      await handler(req, res, body);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err && err.message));
    }
  });
  const port = await listen(server);
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    server,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 起一个 loopback WS 替身；handler(conn) 在新连接上做它想做的事。 */
async function startWs(handler) {
  const server = http.createServer((req, res) => {
    res.writeHead(426);
    res.end('upgrade required');
  });
  const wss = new WebSocketServer({ server });
  const conns = [];
  wss.on('connection', (ws, req) => {
    const conn = { ws, req, frames: [], closed: false };
    ws.on('message', (data, isBinary) => {
      conn.frames.push(isBinary ? { binary: true, data: Buffer.from(data) } : { text: data.toString('utf8') });
    });
    ws.on('close', () => {
      conn.closed = true;
    });
    ws.on('error', () => {});
    conns.push(conn);
    handler(conn);
  });
  const port = await listen(server);
  return {
    port,
    wsBase: `ws://127.0.0.1:${port}`,
    conns,
    wss,
    server,
    close: async () => {
      for (const conn of conns) {
        try {
          conn.ws.terminate();
        } catch {
          // 已经断了
        }
      }
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function textFrames(conn) {
  return conn.frames.filter((frame) => frame.text !== undefined).map((frame) => frame.text);
}

function jsonFrames(conn) {
  return textFrames(conn)
    .map((text) => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function binaryFrames(conn) {
  return conn.frames.filter((frame) => frame.binary).map((frame) => frame.data);
}

function pcm(length) {
  const buf = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) buf[i] = i % 251;
  return buf;
}

function collect() {
  const state = { partials: [], finals: [], errors: [] };
  return {
    state,
    onPartial: (text) => state.partials.push(text),
    onFinal: (text) => state.finals.push(text),
    onError: (err) => state.errors.push(err),
  };
}

// ---------------------------------------------------------------------------
// Deepgram
// ---------------------------------------------------------------------------

test('deepgram：整段请求形状、Token 鉴权与结果解析', async (t) => {
  const httpServer = await startHttp(async (req, res) => {
    json(res, 200, {
      metadata: { request_id: 'req-1', duration: 1.5 },
      results: { channels: [{ alternatives: [{ transcript: '你好世界', confidence: 0.99 }], detected_language: 'zh' }] },
    });
  });
  t.after(() => httpServer.close());

  const result = await deepgram.transcribe({
    config: { apiKey: 'dg-key', baseUrl: httpServer.baseUrl },
    audio: WAV,
    hints: { lang: 'zh', hotwords: ['Deepgram', '语音输入'] },
  });

  assert.equal(httpServer.requests.length, 1);
  const req = httpServer.requests[0];
  assert.equal(req.method, 'POST');
  const url = new URL(req.url, 'http://loopback');
  assert.equal(url.pathname, '/v1/listen');
  assert.equal(url.searchParams.get('model'), 'nova-3');
  assert.equal(url.searchParams.get('language'), 'zh');
  assert.equal(url.searchParams.get('smart_format'), 'true');
  assert.deepEqual(url.searchParams.getAll('keyterm'), ['Deepgram', '语音输入']);
  assert.equal(req.headers.authorization, 'Token dg-key');
  assert.equal(req.headers['content-type'], 'audio/wav');
  assert.deepEqual(req.body, WAV);

  assert.equal(result.text, '你好世界');
  assert.equal(result.lang, 'zh');
  assert.equal(result.durationMs, 1500);
});

test('deepgram：整段 401/429 映射到统一错误码且不回显 key', async (t) => {
  let status = 401;
  const httpServer = await startHttp(async (_req, res) => {
    json(res, status, { err_msg: `invalid credentials for ${status}` });
  });
  t.after(() => httpServer.close());
  const config = { apiKey: 'dg-secret-key', baseUrl: httpServer.baseUrl };

  await assert.rejects(deepgram.transcribe({ config, audio: WAV, hints: {} }), (err) => {
    assert.equal(err.code, 'voice-provider-unavailable');
    assert.ok(!err.message.includes('dg-secret-key'), '错误信息不能带 key');
    return true;
  });

  status = 429;
  await assert.rejects(deepgram.transcribe({ config, audio: WAV, hints: {} }), (err) => {
    assert.equal(err.code, 'voice-rate-limited');
    return true;
  });
});

test('deepgram：Flux 模型不支持整段，直接给出可用错误', async () => {
  await assert.rejects(
    deepgram.transcribe({ config: { apiKey: 'dg-key', model: 'flux-general-multi' }, audio: WAV, hints: {} }),
    (err) => {
      assert.equal(err.code, 'voice-provider-unavailable');
      assert.match(err.message, /nova-3/);
      return true;
    },
  );
});

test('deepgram：Nova 流式参数、部分/终稿与 CloseStream', async (t) => {
  const wsServer = await startWs((conn) => {
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: '你好' }] } }));
    }, 20);
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: '你好世界' }] } }));
    }, 40);
    conn.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      if (String(data).includes('CloseStream')) conn.ws.close(1000);
    });
  });
  t.after(() => wsServer.close());

  const sink = collect();
  const session = deepgram.stream({
    config: { apiKey: 'dg-key', wsUrl: wsServer.wsBase },
    hints: { lang: 'zh', hotwords: ['Deepgram'] },
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  session.push(pcm(320));
  await waitFor(() => sink.state.finals.length === 1, 2000, 'deepgram 终稿');
  await session.finish();

  const conn = wsServer.conns[0];
  const url = new URL(conn.req.url, 'http://loopback');
  assert.equal(url.pathname, '/v1/listen');
  assert.equal(url.searchParams.get('model'), 'nova-3');
  assert.equal(url.searchParams.get('encoding'), 'linear16');
  assert.equal(url.searchParams.get('sample_rate'), '16000');
  assert.equal(url.searchParams.get('interim_results'), 'true');
  assert.equal(url.searchParams.get('language'), 'zh');
  assert.equal(url.searchParams.get('keyterm'), 'Deepgram');
  assert.equal(conn.req.headers.authorization, 'Token dg-key');

  assert.deepEqual(sink.state.partials, ['你好']);
  assert.deepEqual(sink.state.finals, ['你好世界']);
  assert.deepEqual(sink.state.errors, []);
  assert.equal(binaryFrames(conn).length, 1);
  assert.ok(jsonFrames(conn).some((msg) => msg.type === 'CloseStream'), '结束时应发 CloseStream');
});

test('deepgram：Flux 流式走 /v2/listen，EndOfTurn 才是终稿', async (t) => {
  const wsServer = await startWs((conn) => {
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ type: 'Connected', request_id: 'c1', sequence_id: 0 }));
      conn.ws.send(JSON.stringify({ type: 'TurnInfo', event: 'StartOfTurn', transcript: 'hello', words: [] }));
      conn.ws.send(JSON.stringify({ type: 'TurnInfo', event: 'Update', transcript: 'hello world', words: [] }));
      conn.ws.send(JSON.stringify({ type: 'TurnInfo', event: 'EndOfTurn', transcript: 'hello world.', words: [] }));
    }, 20);
    conn.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      if (String(data).includes('CloseStream')) conn.ws.close(1000);
    });
  });
  t.after(() => wsServer.close());

  const sink = collect();
  const session = deepgram.stream({
    config: { apiKey: 'dg-key', wsUrl: wsServer.wsBase, model: 'flux-general-multi' },
    hints: { lang: 'auto' },
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  await waitFor(() => sink.state.finals.length === 1, 2000, 'flux 终稿');
  await session.finish();

  const url = new URL(wsServer.conns[0].req.url, 'http://loopback');
  assert.equal(url.pathname, '/v2/listen');
  assert.equal(url.searchParams.get('model'), 'flux-general-multi');
  assert.equal(url.searchParams.get('language_hint'), null, 'auto 时不带 language_hint');
  assert.deepEqual(sink.state.partials, ['hello', 'hello world']);
  assert.deepEqual(sink.state.finals, ['hello world.']);
});

test('deepgram：流式错误帧映射与取消不留错误', async (t) => {
  const wsServer = await startWs((conn) => {
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ type: 'Error', description: 'quota exceeded', reason: 'quota' }));
    }, 20);
  });
  t.after(() => wsServer.close());

  const sink = collect();
  const session = deepgram.stream({
    config: { apiKey: 'dg-key', wsUrl: wsServer.wsBase },
    hints: {},
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  await waitFor(() => sink.state.errors.length === 1, 2000, 'deepgram 错误');
  assert.equal(sink.state.errors[0].code, 'voice-failed');

  const cancelSink = collect();
  const cancelWs = await startWs(() => {});
  t.after(() => cancelWs.close());
  const second = deepgram.stream({
    config: { apiKey: 'dg-key', wsUrl: cancelWs.wsBase },
    hints: {},
    onPartial: cancelSink.onPartial,
    onFinal: cancelSink.onFinal,
    onError: cancelSink.onError,
  });
  await second.ready;
  await second.cancel();
  await waitFor(() => cancelWs.conns[0] && cancelWs.conns[0].closed, 2000, '取消后断开');
  assert.deepEqual(cancelSink.state.errors, []);
});

// ---------------------------------------------------------------------------
// AssemblyAI
// ---------------------------------------------------------------------------

test('assemblyai：整段走 upload → 建任务 → 轮询，Authorization 头不带前缀', async (t) => {
  const httpServer = await startHttp(async (req, res) => {
    if (req.url === '/v2/upload') {
      json(res, 200, { upload_url: 'https://cdn.assemblyai.test/audio.wav' });
      return;
    }
    if (req.url === '/v2/transcript' && req.method === 'POST') {
      json(res, 200, { id: 'tr-1', status: 'queued' });
      return;
    }
    if (req.url === '/v2/transcript/tr-1' && req.method === 'GET') {
      json(res, 200, { id: 'tr-1', status: 'completed', text: '今天聊聊语音输入', language_code: 'zh', audio_duration: 2.25 });
      return;
    }
    json(res, 404, { error: 'not found' });
  });
  t.after(() => httpServer.close());

  const result = await assemblyai.transcribe({
    config: { apiKey: 'aai-key', baseUrl: httpServer.baseUrl },
    audio: WAV,
    hints: { lang: 'auto', hotwords: ['DSH'] },
  });

  const [upload, create, poll] = httpServer.requests;
  assert.equal(upload.url, '/v2/upload');
  assert.equal(upload.headers.authorization, 'aai-key');
  assert.deepEqual(upload.body, WAV);
  assert.equal(create.url, '/v2/transcript');
  const body = JSON.parse(create.body.toString('utf8'));
  assert.equal(body.audio_url, 'https://cdn.assemblyai.test/audio.wav');
  assert.equal(body.language_detection, true, 'auto 时开语种检测');
  assert.deepEqual(body.keyterms_prompt, ['DSH']);
  assert.equal(poll.method, 'GET');
  assert.equal(result.text, '今天聊聊语音输入');
  assert.equal(result.lang, 'zh');
  assert.equal(result.durationMs, 2250);
});

test('assemblyai：任务失败映射成 voice-failed', async (t) => {
  const httpServer = await startHttp(async (req, res) => {
    if (req.url === '/v2/upload') {
      json(res, 200, { upload_url: 'https://cdn.assemblyai.test/audio.wav' });
      return;
    }
    if (req.url === '/v2/transcript') {
      json(res, 200, { id: 'tr-2', status: 'queued' });
      return;
    }
    json(res, 200, { id: 'tr-2', status: 'error', error: 'transcoding failed' });
  });
  t.after(() => httpServer.close());

  await assert.rejects(
    assemblyai.transcribe({ config: { apiKey: 'aai-key', baseUrl: httpServer.baseUrl }, audio: WAV, hints: {} }),
    (err) => {
      assert.equal(err.code, 'voice-failed');
      assert.match(err.message, /transcoding failed/);
      return true;
    },
  );
});

test('assemblyai：流式 Universal-Streaming 鉴权、Turn 终稿与 Terminate', async (t) => {
  const wsServer = await startWs((conn) => {
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ type: 'Begin', id: 's1', expires_at: 1795709223, configuration: { model: 'universal-streaming-english' } }));
    }, 10);
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ type: 'Turn', turn_order: 0, turn_is_formatted: false, end_of_turn: false, transcript: 'hello' }));
    }, 20);
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ type: 'Turn', turn_order: 0, turn_is_formatted: true, end_of_turn: true, transcript: 'hello world.' }));
    }, 40);
    conn.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message = null;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.type === 'Terminate') {
        conn.ws.send(JSON.stringify({ type: 'Termination', audio_duration_seconds: 1, session_duration_seconds: 2 }));
        conn.ws.close(1000);
      }
    });
  });
  t.after(() => wsServer.close());

  const sink = collect();
  const session = assemblyai.stream({
    config: { apiKey: 'aai-key', streamUrl: `${wsServer.wsBase}/v3/ws` },
    hints: { lang: 'en' },
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  session.push(pcm(320));
  await waitFor(() => sink.state.finals.length === 1, 2000, 'assemblyai 终稿');
  await session.finish();

  const conn = wsServer.conns[0];
  const url = new URL(conn.req.url, 'http://loopback');
  assert.equal(url.pathname, '/v3/ws');
  assert.equal(url.searchParams.get('sample_rate'), '16000');
  assert.equal(url.searchParams.get('encoding'), 'pcm_s16le');
  assert.equal(url.searchParams.get('speech_model'), 'universal-streaming-english');
  assert.equal(url.searchParams.get('language_code'), 'en');
  assert.equal(conn.req.headers.authorization, 'aai-key');
  assert.deepEqual(sink.state.partials, ['hello']);
  assert.deepEqual(sink.state.finals, ['hello world.']);
  assert.ok(jsonFrames(conn).some((msg) => msg.type === 'Terminate'));
});

test('assemblyai：流式 Error 帧按错误码映射', async (t) => {
  const wsServer = await startWs((conn) => {
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ type: 'Error', error_code: 4001, error: 'invalid api key' }));
    }, 20);
  });
  t.after(() => wsServer.close());

  const sink = collect();
  const session = assemblyai.stream({
    config: { apiKey: 'aai-key', streamUrl: `${wsServer.wsBase}/v3/ws` },
    hints: {},
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  await waitFor(() => sink.state.errors.length === 1, 2000, 'assemblyai 错误');
  assert.equal(sink.state.errors[0].code, 'voice-provider-unavailable');
});

// ---------------------------------------------------------------------------
// OpenAI
// ---------------------------------------------------------------------------

test('openai：整段 multipart 字段与鉴权', async (t) => {
  const httpServer = await startHttp(async (_req, res) => {
    json(res, 200, { text: '帮我把这段代码改一下' });
  });
  t.after(() => httpServer.close());

  const result = await openai.transcribe({
    config: { apiKey: 'oa-key', baseUrl: httpServer.baseUrl },
    audio: WAV,
    hints: { lang: 'zh', hotwords: ['DSH'], context: '当前在改语音输入' },
  });

  const req = httpServer.requests[0];
  assert.equal(req.url, '/v1/audio/transcriptions');
  assert.equal(req.headers.authorization, 'Bearer oa-key');
  assert.match(req.headers['content-type'], /multipart\/form-data; boundary=/);
  const body = req.body.toString('utf8');
  assert.match(body, /name="model"\r\n\r\ngpt-transcribe/);
  assert.match(body, /name="language"\r\n\r\nzh/);
  assert.match(body, /name="file"; filename="audio\.wav"/);
  assert.match(body, /name="prompt"\r\n\r\nDSH，当前在改语音输入/);
  assert.equal(result.text, '帮我把这段代码改一下');
});

test('openai：整段 401 映射到 voice-provider-unavailable', async (t) => {
  const httpServer = await startHttp(async (_req, res) => {
    json(res, 401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } });
  });
  t.after(() => httpServer.close());

  await assert.rejects(
    openai.transcribe({ config: { apiKey: 'oa-secret', baseUrl: httpServer.baseUrl }, audio: WAV, hints: {} }),
    (err) => {
      assert.equal(err.code, 'voice-provider-unavailable');
      assert.ok(!err.message.includes('oa-secret'));
      return true;
    },
  );
});

test('openai：流式先换 ephemeral token，再 24k PCM 追加并收终稿', async (t) => {
  const httpServer = await startHttp(async (req, res) => {
    if (req.url === '/v1/realtime/client_secrets') {
      json(res, 200, { value: 'ek_ephemeral', expires_at: 1795709223 });
      return;
    }
    json(res, 404, { error: { message: 'not found' } });
  });
  t.after(() => httpServer.close());

  let wsBase = '';
  const wsServer = await startWs((conn) => {
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ type: 'session.updated', session: {} }));
      conn.ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item-1', delta: '你好' }));
      conn.ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item-1', delta: '，世界' }));
    }, 10);
    // 真实服务是收到 commit 之后才回 completed，替身照这个顺序，避免测试走超时分支。
    conn.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message = null;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.type === 'input_audio_buffer.commit') {
        conn.ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-1', transcript: '你好，世界。' }));
        setTimeout(() => conn.ws.close(1000), 10);
      }
    });
  });
  t.after(() => wsServer.close());
  wsBase = wsServer.wsBase;

  const sink = collect();
  const session = openai.stream({
    config: { apiKey: 'oa-key', baseUrl: httpServer.baseUrl, wsUrl: wsBase },
    hints: { lang: 'zh', hotwords: ['DSH'] },
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  session.push(pcm(320));
  // 真实流程：网关收完音频先 finish（commit），终稿在 finish 期间回来。
  const finished = session.finish();
  await waitFor(() => sink.state.finals.length === 1, 2000, 'openai 终稿');
  await finished;

  const mint = httpServer.requests[0];
  assert.equal(mint.url, '/v1/realtime/client_secrets');
  assert.equal(mint.headers.authorization, 'Bearer oa-key');
  const mintBody = JSON.parse(mint.body.toString('utf8'));
  assert.equal(mintBody.session.type, 'transcription');
  assert.equal(mintBody.session.audio.input.transcription.model, 'gpt-live-transcribe');

  const conn = wsServer.conns[0];
  const url = new URL(conn.req.url, 'http://loopback');
  assert.equal(url.pathname, '/v1/realtime');
  assert.equal(url.searchParams.get('intent'), 'transcription');
  assert.equal(conn.req.headers.authorization, 'Bearer ek_ephemeral', 'WS 用临时令牌而不是长 key');

  const msgs = jsonFrames(conn);
  const update = msgs.find((msg) => msg.type === 'session.update');
  assert.equal(update.session.audio.input.format.rate, 24000);
  assert.equal(update.session.audio.input.format.type, 'audio/pcm');
  assert.equal(update.session.audio.input.turn_detection, null);
  const append = msgs.find((msg) => msg.type === 'input_audio_buffer.append');
  assert.ok(append, '应发送音频帧');
  assert.equal(Buffer.from(append.audio, 'base64').length, 480, '16k 的 320 字节升到 24k 应变成 480 字节');
  assert.ok(msgs.some((msg) => msg.type === 'input_audio_buffer.commit'), 'finish 时应 commit');
  assert.deepEqual(sink.state.partials, ['你好', '你好，世界']);
  assert.deepEqual(sink.state.finals, ['你好，世界。']);
});

test('openai：ephemeral=false 时直接用 key 连 WS，不去换令牌', async (t) => {
  const wsServer = await startWs(() => {});
  t.after(() => wsServer.close());
  const sink = collect();
  const session = openai.stream({
    config: { apiKey: 'oa-key', wsUrl: wsServer.wsBase, ephemeral: 'false' },
    hints: {},
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  assert.equal(wsServer.conns[0].req.headers.authorization, 'Bearer oa-key');
  await session.cancel();
  await waitFor(() => wsServer.conns[0].closed, 2000, '取消后断开');
  assert.deepEqual(sink.state.errors, []);
});

// ---------------------------------------------------------------------------
// Azure
// ---------------------------------------------------------------------------

test('azure：整段短音频接口、Ocp-Apim-Subscription-Key 与 zh-CN 语言码', async (t) => {
  const httpServer = await startHttp(async (_req, res) => {
    json(res, 200, { RecognitionStatus: 'Success', DisplayText: '今天天气不错。', NBest: [{ Display: '今天天气不错。' }] });
  });
  t.after(() => httpServer.close());

  const result = await azure.transcribe({
    config: { apiKey: 'az-key', baseUrl: httpServer.baseUrl },
    audio: WAV,
    hints: { lang: 'zh' },
  });

  const req = httpServer.requests[0];
  const url = new URL(req.url, 'http://loopback');
  assert.equal(url.pathname, '/speech/recognition/conversation/cognitiveservices/v1');
  assert.equal(url.searchParams.get('language'), 'zh-CN');
  assert.equal(url.searchParams.get('format'), 'detailed');
  assert.equal(req.headers['ocp-apim-subscription-key'], 'az-key');
  assert.match(req.headers['content-type'], /audio\/wav/);
  assert.deepEqual(req.body, WAV);
  assert.equal(result.text, '今天天气不错。');
});

test('azure：整段必须指定语言，NoMatch 映射为无效音频', async (t) => {
  await assert.rejects(
    azure.transcribe({ config: { apiKey: 'az-key' }, audio: WAV, hints: { lang: 'auto' } }),
    (err) => {
      assert.equal(err.code, 'voice-provider-unavailable');
      return true;
    },
  );

  const httpServer = await startHttp(async (_req, res) => {
    json(res, 200, { RecognitionStatus: 'NoMatch', DisplayText: '' });
  });
  t.after(() => httpServer.close());
  await assert.rejects(
    azure.transcribe({ config: { apiKey: 'az-key', baseUrl: httpServer.baseUrl }, audio: WAV, hints: { lang: 'en-US' } }),
    (err) => {
      assert.equal(err.code, 'voice-invalid-audio');
      return true;
    },
  );
});

/** 解析 Azure 的二进制帧：2 字节大端头长度 + 头字段 + PCM。 */
function parseAzureBinary(frame) {
  const headerLength = frame.readUInt16BE(0);
  const headerText = frame.subarray(2, 2 + headerLength).toString('utf8');
  const payload = frame.subarray(2 + headerLength);
  const headers = {};
  for (const line of headerText.split('\r\n')) {
    const at = line.indexOf(':');
    if (at > 0) headers[line.slice(0, at)] = line.slice(at + 1);
  }
  return { headers, payload };
}

test('azure：流式先换 token，再按 2 字节头帧发送音频，phrase 才是终稿', async (t) => {
  const httpServer = await startHttp(async (req, res) => {
    if (req.url === '/sts/v1.0/issueToken') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('tok-azure');
      return;
    }
    json(res, 404, { message: 'not found' });
  });
  t.after(() => httpServer.close());

  let wsBase = '';
  const wsServer = await startWs((conn) => {
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send('Path:speech.hypothesis\r\nX-RequestId:r\r\nContent-Type:application/json; charset=utf-8\r\n\r\n{"RecognitionStatus":"Success","DisplayText":"今天"}');
    }, 20);
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send('Path:speech.phrase\r\nX-RequestId:r\r\nContent-Type:application/json; charset=utf-8\r\n\r\n{"RecognitionStatus":"Success","DisplayText":"今天天气不错。","NBest":[{"Display":"今天天气不错。"}]}');
    }, 40);
    conn.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      if (String(data).includes('Path:turn.end')) {
        conn.ws.send('Path:turn.end\r\nX-RequestId:r\r\n\r\n');
        conn.ws.close(1000);
      }
    });
  });
  t.after(() => wsServer.close());
  wsBase = wsServer.wsBase;

  const sink = collect();
  const session = azure.stream({
    config: { apiKey: 'az-key', tokenUrl: httpServer.baseUrl, wsUrl: wsBase },
    hints: { lang: 'zh' },
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  session.push(pcm(320));
  await waitFor(() => sink.state.finals.length === 1, 2000, 'azure 终稿');
  await session.finish();

  const tokenReq = httpServer.requests[0];
  assert.equal(tokenReq.url, '/sts/v1.0/issueToken');
  assert.equal(tokenReq.headers['ocp-apim-subscription-key'], 'az-key');

  const conn = wsServer.conns[0];
  const url = new URL(conn.req.url, 'http://loopback');
  assert.equal(url.pathname, '/speech/recognition/conversation/cognitiveservices/v1');
  assert.equal(url.searchParams.get('language'), 'zh-CN');
  assert.equal(conn.req.headers.authorization, 'Bearer tok-azure');

  const audioFrames = binaryFrames(conn).map(parseAzureBinary).filter((frame) => frame.headers.Path === 'audio');
  assert.equal(audioFrames.length, 1);
  assert.deepEqual(audioFrames[0].payload, pcm(320));
  assert.ok(textFrames(conn).some((frame) => frame.includes('Path:turn.end')), '结束时应发 turn.end');

  assert.deepEqual(sink.state.partials, ['今天']);
  assert.deepEqual(sink.state.finals, ['今天天气不错。']);
});

test('azure：语言 auto 时先发 speech.config 的语种候选', async (t) => {
  const httpServer = await startHttp(async (req, res) => {
    if (req.url === '/sts/v1.0/issueToken') {
      res.writeHead(200);
      res.end('tok-azure');
      return;
    }
    json(res, 404, {});
  });
  t.after(() => httpServer.close());

  const wsServer = await startWs(() => {});
  t.after(() => wsServer.close());

  const sink = collect();
  const session = azure.stream({
    config: { apiKey: 'az-key', tokenUrl: httpServer.baseUrl, wsUrl: wsServer.wsBase },
    hints: { lang: 'auto' },
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  await waitFor(() => textFrames(wsServer.conns[0]).length >= 1, 2000, 'speech.config');
  const configFrame = textFrames(wsServer.conns[0])[0];
  assert.match(configFrame, /Path:speech\.config/);
  const body = JSON.parse(configFrame.split('\r\n\r\n')[1]);
  assert.deepEqual(body.context.system.languageIdentification.candidateLocales.slice(0, 2), ['zh-CN', 'en-US']);
  await session.cancel();
});

// ---------------------------------------------------------------------------
// Speechmatics
// ---------------------------------------------------------------------------

test('speechmatics：整段 multipart 配置、轮询与 json-v2 拼句', async (t) => {
  const httpServer = await startHttp(async (req, res) => {
    if (req.url === '/v2/jobs' && req.method === 'POST') {
      json(res, 201, { id: 'job-1', status: 'running' });
      return;
    }
    if (req.url === '/v2/jobs/job-1' && req.method === 'GET') {
      json(res, 200, { job: { id: 'job-1', status: 'done', errors: [] } });
      return;
    }
    if (req.url.startsWith('/v2/jobs/job-1/transcript')) {
      json(res, 200, {
        metadata: { language: 'zh' },
        results: [
          { type: 'word', alternatives: [{ content: '今天' }] },
          { type: 'word', alternatives: [{ content: '聊聊' }] },
          { type: 'word', alternatives: [{ content: '语音输入' }] },
          { type: 'punctuation', alternatives: [{ content: '。' }] },
        ],
      });
      return;
    }
    json(res, 404, {});
  });
  t.after(() => httpServer.close());

  const result = await speechmatics.transcribe({
    config: { apiKey: 'sm-key', baseUrl: httpServer.baseUrl },
    audio: WAV,
    hints: { lang: 'zh', hotwords: ['DSH'] },
  });

  const create = httpServer.requests[0];
  assert.equal(create.url, '/v2/jobs');
  assert.equal(create.headers.authorization, 'Bearer sm-key');
  const formBody = create.body.toString('utf8');
  assert.match(formBody, /name="data_file"; filename="audio\.wav"/);
  const configMatch = formBody.match(/name="config"\r\n\r\n([^\r]*)/);
  assert.ok(configMatch, '应有 config 字段');
  const jobConfig = JSON.parse(configMatch[1]);
  assert.equal(jobConfig.type, 'transcription');
  assert.equal(jobConfig.transcription_config.language, 'zh');
  assert.deepEqual(jobConfig.transcription_config.additional_vocab, [{ content: 'DSH' }]);
  assert.equal(result.text, '今天聊聊语音输入。');
  assert.equal(result.lang, 'zh');
});

test('speechmatics：流式 StartRecognition 形状、部分/终稿与 EndOfStream', async (t) => {
  const wsServer = await startWs((conn) => {
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ message: 'RecognitionStarted', id: 's1' }));
    }, 10);
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(
        JSON.stringify({
          message: 'AddPartialTranscript',
          metadata: { transcript: '今天' },
          results: [{ type: 'word', alternatives: [{ content: '今天' }] }],
        }),
      );
    }, 20);
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(
        JSON.stringify({
          message: 'AddTranscript',
          metadata: { transcript: '今天天气不错。' },
          results: [
            { type: 'word', alternatives: [{ content: '今天' }] },
            { type: 'word', alternatives: [{ content: '天气' }] },
            { type: 'word', alternatives: [{ content: '不错' }] },
            { type: 'punctuation', alternatives: [{ content: '。' }] },
          ],
        }),
      );
    }, 30);
    conn.ws.on('message', (data) => {
      let message = null;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (message.message === 'EndOfStream') {
        conn.ws.send(JSON.stringify({ message: 'EndOfTranscript' }));
      }
      if (message.message === 'CloseStream') {
        conn.ws.close(1000);
      }
    });
  });
  t.after(() => wsServer.close());

  const sink = collect();
  const session = speechmatics.stream({
    config: { apiKey: 'sm-key', wsUrl: `${wsServer.wsBase}/v2` },
    hints: { lang: 'zh', hotwords: ['DSH'] },
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  // RecognitionStarted 之前的帧也要补发，不能丢。
  session.push(pcm(320));
  await waitFor(() => sink.state.finals.length === 1, 2000, 'speechmatics 终稿');
  await session.finish();

  const conn = wsServer.conns[0];
  assert.equal(new URL(conn.req.url, 'http://loopback').pathname, '/v2');
  assert.equal(conn.req.headers.authorization, 'Bearer sm-key');
  const first = jsonFrames(conn)[0];
  assert.equal(first.message, 'StartRecognition');
  assert.deepEqual(first.audio_format, { type: 'raw', encoding: 'pcm_s16le', sample_rate: 16000 });
  assert.equal(first.transcription_config.language, 'zh');
  assert.deepEqual(first.transcription_config.additional_vocab, [{ content: 'DSH' }]);
  assert.ok(jsonFrames(conn).some((msg) => msg.message === 'EndOfStream'));
  assert.equal(binaryFrames(conn).length, 1);
  assert.deepEqual(sink.state.partials, ['今天']);
  assert.deepEqual(sink.state.finals, ['今天天气不错。']);
});

test('speechmatics：Error 消息按类型映射，取消不报错', async (t) => {
  const wsServer = await startWs((conn) => {
    setTimeout(() => {
      if (conn.closed) return;
      conn.ws.send(JSON.stringify({ message: 'Error', type: 'not_authorised', reason: { type: 'not_authorised', description: 'bad key' } }));
    }, 20);
  });
  t.after(() => wsServer.close());

  const sink = collect();
  const session = speechmatics.stream({
    config: { apiKey: 'sm-key', wsUrl: `${wsServer.wsBase}/v2` },
    hints: {},
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  await waitFor(() => sink.state.errors.length === 1, 2000, 'speechmatics 错误');
  assert.equal(sink.state.errors[0].code, 'voice-provider-unavailable');

  const cancelSink = collect();
  const cancelWs = await startWs(() => {});
  t.after(() => cancelWs.close());
  const second = speechmatics.stream({
    config: { apiKey: 'sm-key', wsUrl: `${cancelWs.wsBase}/v2` },
    hints: {},
    onPartial: cancelSink.onPartial,
    onFinal: cancelSink.onFinal,
    onError: cancelSink.onError,
  });
  await second.ready;
  await second.cancel();
  await waitFor(() => cancelWs.conns[0].closed, 2000, '取消后断开');
  assert.deepEqual(cancelSink.state.errors, []);
});

// ---------------------------------------------------------------------------
// 共同契约：形状与 key 不进日志
// ---------------------------------------------------------------------------

test('取消：已连上的流式会话在 signal abort 后断开且不报错', async (t) => {
  const wsServer = await startWs(() => {});
  t.after(() => wsServer.close());

  const sink = collect();
  const controller = new AbortController();
  const session = assemblyai.stream({
    config: { apiKey: 'aai-key', streamUrl: `${wsServer.wsBase}/v3/ws` },
    hints: {},
    signal: controller.signal,
    onPartial: sink.onPartial,
    onFinal: sink.onFinal,
    onError: sink.onError,
  });
  await session.ready;
  controller.abort();
  await waitFor(() => wsServer.conns[0].closed, 2000, 'abort 后断开');
  assert.deepEqual(sink.state.errors, []);
});

test('契约形状：五家 adapter 的字段与类型', () => {
  for (const provider of [deepgram, assemblyai, openai, azure, speechmatics]) {
    for (const key of ['id', 'name', 'kind', 'batch', 'streaming', 'hotwords', 'maxSeconds', 'maxBytes']) {
      assert.ok(provider[key] !== undefined, `${provider.id} 缺 ${key}`);
    }
    assert.equal(provider.kind, 'intl');
    assert.equal(typeof provider.ready, 'function');
    assert.equal(typeof provider.transcribe, 'function');
    assert.equal(typeof provider.stream, 'function');
    assert.ok(Array.isArray(provider.languages) && provider.languages.length > 0);
    for (const lang of ['en', 'zh', 'ja', 'ko', 'es', 'fr', 'de']) {
      assert.ok(provider.languages.includes(lang), `${provider.id} 缺语言 ${lang}`);
    }
    assert.ok(Array.isArray(provider.configFields));
    assert.ok(provider.configFields.some((field) => field.key === 'apiKey' && field.secret === true));
    assert.equal(provider.ready({}), false);
    assert.equal(provider.ready({ apiKey: 'k' }), true);
  }
  // 支持自动语种检测的写 'auto'；Azure 短音频整段必须指定语言，因此如实不写。
  for (const provider of [deepgram, assemblyai, openai, speechmatics]) {
    assert.ok(provider.languages.includes('auto'), `${provider.id} 应包含 auto`);
  }
  assert.ok(!azure.languages.includes('auto'));
  assert.equal(deepgram.hotwords, true);
  assert.equal(azure.hotwords, false);
});

test('错误信息里不出现凭据', async (t) => {
  const secret = 'leaky-secret-token';
  const httpServer = await startHttp(async (_req, res) => {
    json(res, 500, { error: { message: `server saw token ${secret}` } });
  });
  t.after(() => httpServer.close());
  const config = { apiKey: secret, baseUrl: httpServer.baseUrl };
  for (const provider of [deepgram, openai]) {
    await assert.rejects(provider.transcribe({ config, audio: WAV, hints: {} }), (err) => {
      assert.ok(!err.message.includes(secret), `${provider.id} 错误信息泄露了 key`);
      assert.ok(err.message.includes('[redacted]'), `${provider.id} 应把 key 替换成占位`);
      return true;
    });
  }
});

test('取消：请求未返回时 abort，映射为 voice-cancelled 且不挂起', async (t) => {
  const httpServer = await startHttp(async (_req, res) => {
    setTimeout(() => json(res, 200, { text: '太晚了' }), 5000);
  });
  t.after(() => httpServer.close());

  const controller = new AbortController();
  const pending = deepgram.transcribe({
    config: { apiKey: 'dg-key', baseUrl: httpServer.baseUrl },
    audio: WAV,
    hints: {},
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, (err) => {
    assert.equal(err.code, 'voice-cancelled');
    return true;
  });
  await delay(20);
});
