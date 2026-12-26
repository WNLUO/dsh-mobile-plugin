'use strict';
// 2026-12-26：实时 SSE 的本机图片改写预算按事件重置，长连接累计 64 张后新消息不能静默退回字面路径。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// local-images 加载时就读 DSH_HOME 的持久索引：指到自己的临时目录，别碰真家目录。
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stream-local-images-home-'));

const { MAX_TEXT_IMAGES } = require('../lib/mobile/local-images.js');
const { handleStream } = require('../lib/mobile/stream.js');

/** 一张只有文件头、宽高字段是真的假 PNG（宽 3 高 2）。 */
function fakePng(width = 3, height = 2) {
  const buf = Buffer.alloc(32);
  buf[0] = 0x89;
  buf.write('PNG', 1, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function response() {
  const chunks = [];
  return {
    chunks,
    writeHead() {},
    write(chunk) { chunks.push(String(chunk)); },
    end() {},
    on() {},
  };
}

function request(url) {
  const req = new EventEmitter();
  req.url = url;
  req.headers = {};
  return req;
}

/** 从 SSE chunk 里提取 `data:` 行的 JSON。 */
function dataFrames(chunks) {
  const out = [];
  for (const chunk of chunks) {
    for (const line of String(chunk).split('\n')) {
      if (line.startsWith('data: ')) out.push(JSON.parse(line.slice(6).trim()));
    }
  }
  return out;
}

/** 实时帧里还是原始 assistant/message 事件，正文在 data.message.content 的 text 块里。 */
function eventText(frame) {
  const content = frame && frame.data && frame.data.message && frame.data.message.content;
  return Array.isArray(content) ? content.map((block) => block && block.text ? block.text : '').join('\n') : '';
}

test(`一条长 SSE 连接里超过单事件上限（${MAX_TEXT_IMAGES} 张）后，后面的本机图片仍被改写`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stream-local-images-'));
  try {
    const shot = path.join(dir, 'shot.png');
    fs.writeFileSync(shot, fakePng());
    const sessionId = 's-local-images';
    const imageCount = MAX_TEXT_IMAGES + 1;
    const events = Array.from({ length: imageCount }, (_, index) => ({
      type: 'assistant/message',
      seq: index + 1,
      time: 1_700_000_000_000 + index,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: `![shot](${shot})` }] } },
    }));
    const mux = async function* () {
      for (const event of events) {
        yield { rpcId: `r-${event.seq}`, payload: { type: 'session/event', sessionId, event } };
      }
    };
    const ctx = {
      apiProxy: {
        events: { mux },
        sessions: { history: async () => ({ result: { ok: true, value: { events: [] } } }) },
      },
    };
    const res = response();
    await handleStream(ctx, request(`/api/mobile/v1/session/stream?sessionId=${sessionId}`), res);

    const frames = dataFrames(res.chunks).filter((frame) => frame.type === 'assistant/message');
    assert.equal(frames.length, imageCount);
    const rewritten = frames.filter((frame) => eventText(frame).includes('dsh-local-image:'));
    assert.equal(rewritten.length, imageCount, `第 ${imageCount} 张也必须按编号下发，不能退回字面路径`);
    assert.equal(frames.some((frame) => eventText(frame).includes(shot)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同一条 SSE 连接里的相对图片只查一次会话工作区', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stream-local-images-cwd-'));
  try {
    fs.writeFileSync(path.join(dir, 'shot.png'), fakePng());
    const sessionId = 's-local-images-cwd';
    let listCalls = 0;
    const events = [1, 2].map((seq) => ({
      type: 'assistant/message',
      seq,
      time: 1_700_000_000_000 + seq,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '![shot](shot.png)' }] } },
    }));
    const mux = async function* () {
      for (const event of events) {
        yield { rpcId: `r-${event.seq}`, payload: { type: 'session/event', sessionId, event } };
      }
    };
    const ctx = {
      apiProxy: {
        events: { mux },
        sessions: {
          list: async () => {
            listCalls += 1;
            return { result: { ok: true, value: { items: [{ sessionId, cwd: dir }] } } };
          },
          history: async () => ({ result: { ok: true, value: { events: [] } } }),
        },
      },
    };
    const res = response();
    await handleStream(ctx, request(`/api/mobile/v1/session/stream?sessionId=${sessionId}`), res);

    const frames = dataFrames(res.chunks).filter((frame) => frame.type === 'assistant/message');
    assert.equal(frames.length, 2);
    assert.equal(frames.filter((frame) => eventText(frame).includes('dsh-local-image:')).length, 2);
    assert.equal(listCalls, 1, '预算按事件重置时，工作区目录的记忆仍要在整条连接里共享');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('断线重放与实时里的相对图片共用一次会话工作区查询', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stream-local-images-replay-cwd-'));
  try {
    fs.writeFileSync(path.join(dir, 'shot.png'), fakePng());
    const sessionId = 's-local-images-replay-cwd';
    let listCalls = 0;
    const makeEvent = (seq) => ({
      type: 'assistant/message',
      seq,
      time: 1_700_000_000_000 + seq,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '![shot](shot.png)' }] } },
    });
    const replayed = [2, 3].map((seq) => ({ event: makeEvent(seq) }));
    const live = makeEvent(4);
    const mux = async function* () {
      yield { rpcId: 'r-4', payload: { type: 'session/event', sessionId, event: live } };
    };
    const ctx = {
      apiProxy: {
        events: { mux },
        sessions: {
          list: async () => {
            listCalls += 1;
            return { result: { ok: true, value: { items: [{ sessionId, cwd: dir }] } } };
          },
          history: async () => ({ result: { ok: true, value: { events: replayed, hasMore: false } } }),
        },
      },
    };
    const res = response();
    await handleStream(ctx, request(`/api/mobile/v1/session/stream?sessionId=${sessionId}&lastSeq=1`), res);

    const frames = dataFrames(res.chunks).filter((frame) => frame.type === 'assistant/message');
    assert.equal(frames.length, 3);
    assert.equal(frames.filter((frame) => eventText(frame).includes('dsh-local-image:')).length, 3);
    assert.equal(listCalls, 1, '回放与实时共用同一份工作区记忆');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
