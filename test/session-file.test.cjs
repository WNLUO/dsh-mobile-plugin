// 2026-12-24：补正文裸盘符链接（%20 编码与 #L 行号锚）的放行与越界守卫。
// 验证会话文件权限、交付声明与字节响应兼容。
'use strict';

/**
 * 交付文件取字节（POST /api/mobile/v1/session/file）的契约。
 *
 * 这条路由的边界比它的实现重要，所以逐条钉住：
 *
 *  1. **放行面是两条**：本会话工作区里的文件（按解析后的落点判，`../` 爬出去不算），
 *     以及本会话 present 声明过的路径（字符串全等）。两条都不认的路径一次盘都不碰，
 *     回 403 —— 这是「移动 API 不暴露任意读」的唯一执行点。
 *  2. **相对路径按会话 cwd 解析**，绝对路径原样。
 *  3. 认了、盘上没有 → 404；认的是个目录 → 400。两种都不是「路径有问题」。
 *  4. 回的是原始字节 + 与扩展名对得上的 `content-type` / 准确的 `content-length`，
 *     不是 JSON 信封 —— App 那边直接读 arrayBuffer。
 *  5. 走进声明那条路时读历史失败 → 502，不能假装成「没有声明」。
 *
 * 起真 http 服务、真读临时目录，只有宿主那一侧是假对象。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const {
  handleSessionFile,
  createSessionFileScope,
  normalizeRequestedPath,
  FILE_CHUNK_BYTES,
} = require('../lib/mobile/session-file.js');
const e2ee = require('../lib/shared/e2ee.js');

const BASE = '/api/mobile/v1/session/file';

/** 一条会话的上下行密钥（写块只用 `down`）。 */
const TEST_KEYS = e2ee.deriveSessionKeys(Buffer.alloc(32, 0x22));

/** 一条交付声明事件（形状与宿主 dsh-tool-present 追加的那条一致）。 */
function presented(turn, paths) {
  return {
    type: 'deliverables/presented',
    data: { turn, files: paths.map((item) => (typeof item === 'string' ? { path: item } : item)) },
  };
}

/**
 * 起一个只挂这条路由的服务；宿主 sessions.* 是假对象。
 *
 * @param {object} options
 * @param {string} [options.cwd] 会话工作区（相对路径的解析基准）
 * @param {object[]} [options.events] 历史事件
 * @param {object} [options.historyError] history 回错误时的 error 对象
 */
async function serve(options = {}) {
  const calls = { history: 0, list: 0 };
  const ctx = {
    apiProxy: {
      sessions: {
        history: async () => {
          calls.history += 1;
          if (options.historyError) return { result: { ok: false, error: options.historyError } };
          return { result: { ok: true, value: { events: options.events || [] } } };
        },
        list: async () => {
          calls.list += 1;
          return { result: { ok: true, value: { items: [{ sessionId: 's1', cwd: options.cwd ?? null }] } } };
        },
      },
    },
  };
  const server = http.createServer((req, res) => {
    // 加密会话那一档：真机上这一格由 `guarded` 解完信封之后挂上（见 `shared/e2ee-request`），
    // 这里按同一个形状直接给，路由拿到的还是普通 req / res。
    if (options.e2ee) req.__dshE2ee = { keys: TEST_KEYS, req: { ts: 1, nonce: options.e2ee.nonce } };
    Promise.resolve(handleSessionFile(ctx, req, res)).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String((error && error.message) || error) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    calls,
    post: async (body) => {
      const response = await fetch(`${origin}${BASE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const type = response.headers.get('content-type') || '';
      const length = response.headers.get('content-length');
      const disposition = response.headers.get('content-disposition');
      const fileSize = response.headers.get('x-dsh-file-size');
      if (type.startsWith('application/json')) {
        return { status: response.status, body: await response.json(), type, length, disposition, fileSize };
      }
      const buf = Buffer.from(await response.arrayBuffer());
      return { status: response.status, bytes: buf, type, length, disposition, fileSize };
    },
    close: () => new Promise((resolve) => {
      // fetch 的 keep-alive 连接会让 close 干等：先断掉空闲连接再收服务器。
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function withHost(options, run) {
  const host = await serve(options);
  try {
    await run(host);
  } finally {
    await host.close();
  }
}

/** 建一个临时工作区，返回 { dir, cleanup }。 */
async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-session-file-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/** 只建一条会话的假 ctx（`createSessionFileScope` 要什么就给什么）。 */
function scopeCtx({ cwd = '', events = [] } = {}) {
  return {
    apiProxy: {
      sessions: {
        list: async () => ({ result: { ok: true, value: { items: [{ sessionId: 's1', cwd }] } } }),
        history: async () => ({ result: { ok: true, value: { events } } }),
      },
    },
  };
}

/**
 * 临时把 `process.platform` 换成另一套。win32 的盘符 / 反斜杠判定必须在 win32 的 path 上跑，
 * 而测试机通常是 POSIX；作用域每个请求现读平台，所以换这一格就够了。结束时原样还回去。
 */
async function withPlatform(platform, run) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
}

test('声明过的文件：按 cwd 解析相对路径，回原始字节与媒体类型', async (t) => {
  const dir = await workspace(t);
  const content = '第一行\nhello\n';
  await fs.mkdir(path.join(dir, 'out'));
  await fs.writeFile(path.join(dir, 'out', 'a.txt'), content, 'utf8');
  await fs.writeFile(path.join(dir, 'out', 'clip.mp4'), Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));

  await withHost({ cwd: dir, events: [presented(1, ['out/a.txt'])] }, async (host) => {
    const res = await host.post({ sessionId: 's1', path: 'out/a.txt' });
    assert.equal(res.status, 200);
    assert.equal(res.type, 'text/plain; charset=utf-8');
    assert.equal(res.length, String(Buffer.byteLength(content)));
    assert.equal(res.bytes.toString('utf8'), content);
    assert.match(res.disposition, /filename="a\.txt"/);
  });

  await withHost({ cwd: dir, events: [presented(1, ['out/clip.mp4'])] }, async (host) => {
    const res = await host.post({ sessionId: 's1', path: 'out/clip.mp4' });
    assert.equal(res.status, 200);
    assert.equal(res.type, 'video/mp4');
    assert.deepEqual([...res.bytes], [0, 0, 0, 24, 102, 116, 121, 112]);
  });
});

test('工作区里的文件：不用交付声明也能取（正文里点的链接走这条）', async (t) => {
  const dir = await workspace(t);
  const content = '# 星尘笔记\n正文\n';
  await fs.mkdir(path.join(dir, 'test-docs'));
  await fs.writeFile(path.join(dir, 'test-docs', '说明.md'), content, 'utf8');
  // 一条声明都没有：放行只因为落点在工作区里；声明那一侧的历史一次都不该读。
  await withHost({ cwd: dir, events: [] }, async (host) => {
    const res = await host.post({ sessionId: 's1', path: 'test-docs/说明.md' });
    assert.equal(res.status, 200);
    assert.equal(res.bytes.toString('utf8'), content);
    assert.equal(host.calls.history, 0);
  });
});

test('正文里的 file:/// 链接：POSIX 上解码 %20 后按工作区放行', async (t) => {
  const dir = await workspace(t);
  const name = '某论文 修改稿.docx';
  await fs.writeFile(path.join(dir, name), 'docx-bytes', 'utf8');
  const url = `file://${encodeURI(path.join(dir, name))}`;
  assert.match(url, /%20/, '这条要覆盖空格编码');

  await withHost({ cwd: dir, events: [] }, async (host) => {
    const res = await host.post({ sessionId: 's1', path: url });
    assert.equal(res.status, 200);
    assert.equal(res.bytes.toString('utf8'), 'docx-bytes');
    assert.equal(host.calls.history, 0);
  });
});

test('正文里的 file:/// 链接：win32 下归一成本机路径，越界仍是 403', async () => {
  const cwd = 'E:\\project\\workspace';
  const name = '某论文 修改稿.docx';
  const expected = path.win32.join(cwd, 'Documents', name);
  const url = `file:///E:/project/workspace/Documents/${encodeURIComponent(name)}`;
  assert.match(url, /%20/, '这条要覆盖空格编码');

  await withPlatform('win32', async () => {
    const scope = createSessionFileScope(scopeCtx({ cwd }), 's1');

    const fromUrl = await scope.resolve(url);
    assert.equal(fromUrl.ok, true);
    assert.equal(fromUrl.target, expected);

    // 少一层 `file://`、带前导斜杠的写法：win32 上摘掉斜杠后同样落在工作区里。
    const fromSlash = await scope.resolve(`/E:/project/workspace/Documents/${name}`);
    assert.equal(fromSlash.ok, true);
    assert.equal(fromSlash.target, expected);

    // 归一不放宽白名单：file:// 指到工作区外照样 403。
    const outside = await scope.resolve('file:///D:/secret/a.docx');
    assert.equal(outside.ok, false);
    assert.equal(outside.status, 403);
    assert.equal(outside.code, 'outside-workspace');
  });
});

test('归一规则：只认 file:// 开头，POSIX 不摘盘符斜杠，非法编码不抛', () => {
  // win32：摘掉盘符前那个多余的 `/`，空格按 URL 编码解回来。
  assert.equal(
    normalizeRequestedPath('file:///E:/Documents/%E6%9F%90%E8%AE%BA%E6%96%87%20.doc', 'win32'),
    'E:/Documents/某论文 .doc',
  );
  // POSIX：同一个 `/E:/…` 是合法的绝对路径，原样保留。
  assert.equal(normalizeRequestedPath('/E:/data/a.docx', 'linux'), '/E:/data/a.docx');
  assert.equal(normalizeRequestedPath('file:///E:/data/a.docx', 'linux'), '/E:/data/a.docx');
  // 不以 `file://` 开头的一律不动（含名字里带 `file:` 的普通相对路径）。
  assert.equal(normalizeRequestedPath('notes/file:1.txt', 'win32'), 'notes/file:1.txt');
  // 非法百分号退回原串，不抛。
  assert.equal(normalizeRequestedPath('file:///tmp/100%zz.docx', 'win32'), 'file:///tmp/100%zz.docx');
});

test('归一规则：编辑器行号锚与裸盘符 URL 编码', () => {
  const encoded = `E:/project/workspace/Documents/${encodeURIComponent('某论文 修改稿.docx')}`;
  // 裸盘符 %20 + 行号锚：先剥锚、再解码一次。
  assert.equal(normalizeRequestedPath(`${encoded}#L10-L20`, 'win32'), 'E:/project/workspace/Documents/某论文 修改稿.docx');
  assert.equal(normalizeRequestedPath(`${encoded}#L10`, 'win32'), 'E:/project/workspace/Documents/某论文 修改稿.docx');
  assert.equal(normalizeRequestedPath(`${encoded}#L10C1-L20C3`, 'win32'), 'E:/project/workspace/Documents/某论文 修改稿.docx');
  // 整串 encodeURI（空格、中文与锚一起交上来）。
  assert.equal(
    normalizeRequestedPath(encodeURI('E:/project/workspace/Documents/某论文 修改稿.docx#L10-L20'), 'win32'),
    'E:/project/workspace/Documents/某论文 修改稿.docx',
  );
  // file:/// 与前导 /E:/ 也带锚。
  assert.equal(normalizeRequestedPath(`file:///${encoded}#L10-L20`, 'win32'), 'E:/project/workspace/Documents/某论文 修改稿.docx');
  assert.equal(normalizeRequestedPath(`/${encoded}#L10-L20`, 'win32'), 'E:/project/workspace/Documents/某论文 修改稿.docx');
  // 相对路径只剥锚、不解码；文件名里普通 # 原样保留。
  assert.equal(normalizeRequestedPath('notes/a%20b.md#L10-L20', 'win32'), 'notes/a%20b.md');
  assert.equal(normalizeRequestedPath('notes/foo#bar.md', 'win32'), 'notes/foo#bar.md');
  assert.equal(normalizeRequestedPath('notes/foo#bar.md#L10-L20', 'win32'), 'notes/foo#bar.md');
  // 非法百分号仍退回整串（含锚），不抛。
  assert.equal(normalizeRequestedPath('E:/project/100%zz.docx#L10-L20', 'win32'), 'E:/project/100%zz.docx#L10-L20');
});

test('正文里的 Windows 裸盘符链接：%20 与 #L 锚归一后按工作区放行，越界仍 403', async () => {
  const cwd = 'E:\\project\\workspace';
  const name = '某论文 修改稿.docx';
  const expected = path.win32.join(cwd, 'Documents', name);
  const base = 'E:/project/workspace/Documents/';
  const encoded = `${base}${encodeURIComponent(name)}`;

  await withPlatform('win32', async () => {
    const scope = createSessionFileScope(scopeCtx({ cwd }), 's1');

    for (const requested of [
      `${encoded}#L10-L20`,
      `${encoded}#L10`,
      `${encoded}#L10C1-L20C3`,
      encodeURI(`E:/project/workspace/Documents/${name}#L10-L20`),
      `file:///${encoded}#L10-L20`,
      `/${encoded}#L10-L20`,
    ]) {
      const fromLink = await scope.resolve(requested);
      assert.equal(fromLink.ok, true, `${requested} 应当落在工作区里`);
      assert.equal(fromLink.target, expected);
    }

    // 归一不放宽放行：解码后的 ..、区外绝对路径、畸形百分号一律 403。
    for (const denied of [
      'E:/project/workspace/%2e%2e/secret/a.docx#L10-L20',
      'E:/project/workspace/%2F..%2Fsecret/a.docx#L10-L20',
      'D:/secret/a.docx#L10-L20',
      'file:///D:/secret/a.docx#L10-L20',
      'E:/project/100%zz.docx#L10-L20',
    ]) {
      const res = await scope.resolve(denied);
      assert.equal(res.ok, false, `${denied} 不该放行`);
      assert.equal(res.status, 403);
      assert.equal(res.code, 'outside-workspace');
    }
  });
});

test('正文里的行号锚与文件名普通 #：相对路径与 file:/// 都能取回原件', async (t) => {
  const dir = await workspace(t);
  await fs.mkdir(path.join(dir, 'docs'), { recursive: true });
  const content = '# 星尘笔记\n正文\n';
  const name = 'foo#bar 说明.md';
  const file = path.join(dir, 'docs', name);
  await fs.writeFile(file, content, 'utf8');

  await withHost({ cwd: dir, events: [] }, async (host) => {
    for (const requested of [
      `docs/${name}`,
      `docs/${name}#L10-L20`,
      `docs/${name}#L10`,
      `docs/${name}#L10C1-L20C3`,
      `file://${encodeURI(file)}#L10-L20`,
    ]) {
      const res = await host.post({ sessionId: 's1', path: requested });
      assert.equal(res.status, 200, `${requested} 应当 200`);
      assert.equal(res.bytes.toString('utf8'), content);
    }
    assert.equal(host.calls.history, 0);
  });
});

test('工作区外的一条都不给：403 outside-workspace，且一次盘都不碰', async (t) => {
  const dir = await workspace(t);
  // 工作区的**隔壁**：`../x/outside.txt` 与它的绝对路径写法都指向这里。
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-session-file-out-'));
  t.after(async () => { await fs.rm(outside, { recursive: true, force: true }); });
  const outsideFile = path.join(outside, 'outside.txt');
  await fs.writeFile(outsideFile, 'nope', 'utf8');

  await withHost({ cwd: dir, events: [presented(1, ['out/a.txt'])] }, async (host) => {
    const escape = await host.post({ sessionId: 's1', path: `../${path.basename(outside)}/outside.txt` });
    assert.equal(escape.status, 403);
    assert.equal(escape.body.error.code, 'outside-workspace');
    const absolute = await host.post({ sessionId: 's1', path: outsideFile });
    assert.equal(absolute.status, 403);
    assert.equal(absolute.body.error.code, 'outside-workspace');
    const ranged = await host.post({ sessionId: 's1', path: outsideFile, offset: 0, length: FILE_CHUNK_BYTES });
    assert.equal(ranged.status, 403, '请求有界字节段不能绕过会话权限');
    assert.equal(ranged.body.error.code, 'outside-workspace');
  });
});

test('本会话的收件桶：另一台设备发来的视频能取回，别的会话的桶仍 403', async (t) => {
  const dir = await workspace(t);
  const inbox = await workspace(t);
  // 需求变更（2026-12-25）：原来整台电脑按日期放行收件目录，一个工作区能看到别的工作区
  // 传上来的附件；现在按会话分桶，只认当前会话那一个桶。
  const own = path.join(inbox, encodeURIComponent('s1'));
  const other = path.join(inbox, encodeURIComponent('s2'));
  await fs.mkdir(own, { recursive: true });
  await fs.mkdir(other, { recursive: true });
  const video = path.join(own, '1000001776.mp4');
  await fs.writeFile(video, Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));
  // 收件根下的散文件与别的会话的桶不算放过。
  await fs.writeFile(path.join(inbox, 'loose.mp4'), 'nope', 'utf8');
  const secret = path.join(other, 'secret.mp4');
  await fs.writeFile(secret, 'nope', 'utf8');

  const previous = process.env.DSH_MOBILE_INBOX;
  process.env.DSH_MOBILE_INBOX = inbox;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_MOBILE_INBOX;
    else process.env.DSH_MOBILE_INBOX = previous;
  });

  await withHost({ cwd: dir, events: [] }, async (host) => {
    const got = await host.post({ sessionId: 's1', path: video });
    assert.equal(got.status, 200);
    assert.equal(got.type, 'video/mp4');
    assert.deepEqual([...got.bytes], [0, 0, 0, 24, 102, 116, 121, 112]);
    assert.equal(host.calls.history, 0);

    const ranged = await host.post({ sessionId: 's1', path: video, offset: 0, length: FILE_CHUNK_BYTES });
    assert.equal(ranged.status, 206);
    assert.deepEqual([...ranged.bytes], [0, 0, 0, 24, 102, 116, 121, 112]);

    for (const denied of [path.join(inbox, 'loose.mp4'), secret]) {
      const res = await host.post({ sessionId: 's1', path: denied });
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, 'outside-workspace');
    }
  });
});

test('收件目录里的软链指到区外：403 outside-workspace', async (t) => {
  const dir = await workspace(t);
  const inbox = await workspace(t);
  const outside = await workspace(t);
  const day = path.join(inbox, encodeURIComponent('s1'));
  await fs.mkdir(day, { recursive: true });
  const secret = path.join(outside, 'secret.txt');
  await fs.writeFile(secret, 'nope', 'utf8');
  await fs.symlink(secret, path.join(day, 'link.txt'));

  const previous = process.env.DSH_MOBILE_INBOX;
  process.env.DSH_MOBILE_INBOX = inbox;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_MOBILE_INBOX;
    else process.env.DSH_MOBILE_INBOX = previous;
  });

  await withHost({ cwd: dir, events: [] }, async (host) => {
    const res = await host.post({ sessionId: 's1', path: path.join(day, 'link.txt') });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'outside-workspace');
  });
});

test('声明过、盘上没有：404 missing', async (t) => {
  const dir = await workspace(t);
  await withHost({ cwd: dir, events: [presented(1, ['out/gone.png'])] }, async (host) => {
    const res = await host.post({ sessionId: 's1', path: 'out/gone.png' });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'missing');
  });
});

test('声明的是目录：400 not-a-file', async (t) => {
  const dir = await workspace(t);
  await fs.mkdir(path.join(dir, 'out'));
  await withHost({ cwd: dir, events: [presented(1, ['out'])] }, async (host) => {
    const res = await host.post({ sessionId: 's1', path: 'out' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'not-a-file');
  });
});

test('绝对路径原样读', async (t) => {
  const dir = await workspace(t);
  const abs = path.join(dir, 'abs.pdf');
  await fs.writeFile(abs, '%PDF-1.4\n');
  // cwd 给一个不相干的目录：绝对路径不该被 cwd 影响。
  await withHost({ cwd: path.join(dir, 'nowhere'), events: [presented(1, [abs])] }, async (host) => {
    const res = await host.post({ sessionId: 's1', path: abs });
    assert.equal(res.status, 200);
    assert.equal(res.type, 'application/pdf');
  });
});

test('缺参数：400，不读历史', async () => {
  await withHost({ events: [] }, async (host) => {
    const res = await host.post({ sessionId: 's1' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'bad-request');
    assert.equal(host.calls.history, 0);
  });
});

test('读历史失败：502，不当成空清单', async () => {
  await withHost({ historyError: { code: 'boom', message: '宿主炸了' } }, async (host) => {
    const res = await host.post({ sessionId: 's1', path: 'x.txt' });
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, 'history-failed');
    assert.match(res.body.error.message, /宿主炸了/);
  });
});

/**
 * 加密会话那一档的**长度契约**（2026-10-30）。
 *
 * 分块信封在线上是定长的：`size + 32 × 块数`。这个数以前不给（发 chunked），代价是客户端
 * 只能「流到哪儿算哪儿」地判收没收完 —— Android 那个原生下载器按「实收字节数 ==
 * content-length」判，分块响应一律被判成 `Download interrupted.`，用户看到的是「点开文件说
 * 网络断了」（而那会儿它连一个 HTTP 请求都没发出去过，因为原生那层先拦下了）。
 *
 * 所以这里钉三件事，一个长度都不能错：① 头里有 `content-length`、没有 `transfer-encoding`；
 * ② 实收字节数与它相等；③ 它等于按块数与固定开销独立算出来的那个数（算少了对端读不满、
 * 算多了对端一直等）。取几个**跨块边界**的长度，尾块与空文件都在里面。
 */
test('加密会话：响应给出准确长度，实收字节数与它相等（含尾块与空文件）', async (t) => {
  const dir = await workspace(t);
  // 0 = 空文件也要发一块；65535 / 65536 / 65537 分别落在「差一块、正好一块、多一字节尾块」。
  const sizes = [0, 1, FILE_CHUNK_BYTES - 1, FILE_CHUNK_BYTES, FILE_CHUNK_BYTES + 1, FILE_CHUNK_BYTES * 2];
  const cases = [];
  for (const size of sizes) {
    const name = `blob-${size}.bin`;
    await fs.writeFile(path.join(dir, name), Buffer.alloc(size, 0x41));
    cases.push({ name, size });
  }
  const nonce = e2ee.b64url(Buffer.alloc(12, 0x44));

  await withHost({ cwd: dir, e2ee: { nonce } }, async (host) => {
    for (const { name, size } of cases) {
      const res = await host.post({ sessionId: 's1', path: name });
      assert.equal(res.status, 200, `${name} 应当 200`);
      assert.equal(res.type, 'application/x-dsh-e2ee-chunks');
      // 独立算一遍：块数 = floor(size / CHUNK) + 1，每块多 4 + 12 + 16 字节。
      // （这一条同时钉住「不许再发分块」：发分块时头里根本没有 content-length。）
      const expected = size + (Math.floor(size / FILE_CHUNK_BYTES) + 1) * (4 + 12 + 16);
      assert.equal(Number(res.length), expected, `${name} 的 content-length 与块数算出来的不一致`);
      // 原文件大小单独给一份：中转有时会把 `content-length` 吞掉（改成分块），客户端要靠它
      // 判「到底收全没有」—— 分块信封自己的认证判不出「正好在块边界被截断」那种。
      assert.equal(Number(res.fileSize), size, `${name} 的 x-dsh-file-size 不对`);
      assert.equal(res.bytes.length, expected, `${name} 实收字节数与 content-length 不一致`);
    }
  });
});
