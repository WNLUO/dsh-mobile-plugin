// 2026-12-26：补无扩展名 DSH 附件对象、压缩摘要正文图片的改写守卫。
'use strict';
// 正文里的本机图片 → 内联 data URI。
//
// 真机现象：DSH 桌面回答里写的 `![](/tmp/x.png)` 在 App 对话页显示的是一串字面 markdown。
// 原因是渲染侧只认 http(s) 远程图，而手机既没有那个文件、移动 API 也没有「按路径读文件」
// 的能力面（见 host-bridge-endpoints 守卫的 forbidden 表）。正确的修法不是加路由，而是换形状：
// 与用户自己发的图片完全一致地内联成 data URI。
//
// 这里直接驱动纯函数 inlineTextImages（不经过 HTTP），把「什么该换、什么必须原样保留」
// 钉住：本机位图才换（绝对路径，或按会话工作区解析的相对路径）；远程、data:、没给工作区
// 目录时的相对路径、非图片字节、超预算一律保持字面 markdown —— 宁可显示成字面文本，
// 也不能让一段历史或一帧 SSE 因为一张图取不到而挂掉。
// 2026-11-26 补：编号背后的字节现在落在持久目录，原图被清后重投影仍要拿回同一个编号；
// 副本落不稳时不发编号、复制失败不留死链，同一张图的多个写法都能找回。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// 持久副本落在 DSH_HOME 下：整套指到自己的临时目录，别写进真家目录。
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-images-home-'));

const { inlineTextImages, createTextImageBudget, localImagePathOf, localImageOf, imageSizeOf, hasRelativeImage, withTextImageSignature } = require('../lib/mobile/local-images.js');
const { resolveEventAttachments } = require('../lib/mobile/attachments.js');
const { deriveMessages } = require('../lib/mobile/sessions.js');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TINY_PNG = Buffer.concat([PNG_MAGIC, Buffer.from('body-of-a-fake-png')]);
/** 一张只有 VP8X 文件头、宽高字段是真的假 WebP（默认 1040×720）。 */
function fakeWebp(width = 1040, height = 720) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'latin1');
  buf.write('VP8X', 12, 'latin1');
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}
function tinyGif(width = 3, height = 2) {
  const buf = Buffer.alloc(20);
  buf.write('GIF89a', 0, 'latin1');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

/** 每次跑在自己的临时目录里：真实路径检测是这条逻辑的全部意义。 */
async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-images-'));
  try {
    // 必须 await：临时目录要活到回调（含其中的读盘）全部跑完，否则文件会先被删掉。
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('绝对路径的本机 PNG 被换成 data URI，且保留 alt 与周围文本', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'shot.png');
  fs.writeFileSync(shot, TINY_PNG);
  const text = `看这张图\n\n![截图](${shot})\n\n后面还有话`;
  const out = await inlineTextImages(text);
  assert.notEqual(out, text, '应当被改写');
  assert.ok(/!\[截图\]\(dsh-local-image:[a-f0-9]{16}(\?w=\d+&h=\d+)?\)/.test(out), out);
  assert.ok(out.includes('看这张图') && out.includes('后面还有话'), '图片以外的文本必须原样保留');
}));

test('没有扩展名的本机文件按文件头认成图片（DSH 附件库对象就是这样）', () => withTempDir(async (dir) => {
  const shot = path.join(dir, '34e712a40b94fef298946f088d59ccf4ab5d50f54e88e6fa39653d5e7eca8f4d');
  fs.writeFileSync(shot, fakeWebp(1040, 720));
  const text = `![改后的引导页](${shot})`;
  const out = await inlineTextImages(text);
  const match = /!\[改后的引导页\]\(dsh-local-image:([a-f0-9]{16})\?w=1040&h=720\)/.exec(out);
  assert.ok(match, out);
  const entry = localImageOf(match[1]);
  assert.ok(entry, '编号要能从登记表里查回来');
  assert.equal(entry.mediaType, 'image/webp');
  assert.equal(await inlineTextImages(text), out, '同一张图第二次投影仍拿回同一个编号');
  assert.equal(localImagePathOf(`<${shot}>`), path.normalize(shot), '尖括号写法同样认');
  assert.equal(localImagePathOf(`file://${shot}`), path.normalize(shot), 'file:// 写法同样认');
}));

test('没有扩展名的文本文件 / 目录 / 不存在的路径仍保持字面', () => withTempDir(async (dir) => {
  const note = path.join(dir, '34e712a40b94fef298946f088d59ccf4ab5d50f54e88e6fa39653d5e7eca8f4d');
  fs.writeFileSync(note, 'not an image');
  assert.equal(await inlineTextImages(`![说明](${note})`), `![说明](${note})`);
  const folder = path.join(dir, 'folder-without-ext');
  fs.mkdirSync(folder);
  assert.equal(await inlineTextImages(`![目录](${folder})`), `![目录](${folder})`);
  const missing = path.join(dir, 'missing-without-ext');
  assert.equal(await inlineTextImages(`![没有](${missing})`), `![没有](${missing})`);
}));

test('无扩展名的相对链接一律不认（cwd 已知也不 resolve）', () => withTempDir(async (dir) => {
  fs.mkdirSync(path.join(dir, 'deliverables'));
  fs.writeFileSync(path.join(dir, 'deliverables', 'shot.png'), TINY_PNG);
  fs.writeFileSync(path.join(dir, 'deliverables', 'shot'), TINY_PNG);
  assert.equal(hasRelativeImage('![x](deliverables/shot)'), false);
  assert.equal(localImagePathOf('deliverables/shot'), null, '没给 cwd 的相对路径照旧不认');
  assert.equal(localImagePathOf('deliverables/shot', dir), null, 'cwd 已知也不能把无后缀相对链接顺手 resolve');
  const budget = createTextImageBudget();
  budget.cwd = dir;
  const out = await inlineTextImages('![a](deliverables/shot.png) ![b](deliverables/shot)', budget);
  assert.ok(out.includes('dsh-local-image:'), out);
  assert.ok(out.includes('![b](deliverables/shot)'), '不因同段已有 .png 就改写无后缀相对链接');
}));

test('file:// 只认本机 host（空 host / localhost），远程主机不认', () => {
  assert.equal(localImagePathOf('file://remotehost/share/a.png'), null);
  assert.equal(localImagePathOf('file://localhost/tmp/a.png'), path.normalize('/tmp/a.png'));
});

test('尖括号包裹的目的地（CommonMark）同样能内联', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'shot.png');
  fs.writeFileSync(shot, TINY_PNG);
  const out = await inlineTextImages(`![](<${shot}>)`);
  assert.ok(out.includes('dsh-local-image:'), out);
  assert.ok(!/dsh-local-image:<|%3C/.test(out), '尖括号不能留在编号上');
}));

test('带空格的路径靠 `<>` 包裹也能内联，括号两侧的空白一并忽略', () => withTempDir(async (dir) => {
  const nested = path.join(dir, 'nested dir');
  fs.mkdirSync(nested);
  const spacedShot = path.join(nested, 'shot 1.png');
  const plainShot = path.join(dir, 'shot.png');
  fs.writeFileSync(spacedShot, TINY_PNG);
  fs.writeFileSync(plainShot, TINY_PNG);

  // 带空格的路径只有 `<>` 这一种合法写法，而 App 侧解析器认它 —— 两边必须一致。
  const bracketed = await inlineTextImages(`![](<${spacedShot}>)`);
  assert.ok(bracketed.includes('dsh-local-image:'), bracketed.slice(0, 80));

  // 括号内的首尾空白按 mdast 的做法忽略（`![a]( /x/a.png )`）。
  const padded = await inlineTextImages(`![a]( ${plainShot} )`);
  assert.ok(padded.includes('dsh-local-image:'), padded.slice(0, 80));

  // 裸写带空格的路径连解析都不成立（会截成 `…/nested`），保持字面。
  const bare = `![a](${spacedShot})`;
  assert.equal(await inlineTextImages(bare), bare);
}));

test('file:// 形式的绝对路径能内联', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'shot.png');
  fs.writeFileSync(shot, TINY_PNG);
  const out = await inlineTextImages(`![](file://${shot})`);
  assert.ok(out.includes('dsh-local-image:'), out);
}));

test('代码块与行内代码里的图片语法保持字面（那是写法示例，不是图）', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'shot.png');
  fs.writeFileSync(shot, TINY_PNG);
  const text = [
    '写法和真图：',
    '',
    '```md',
    `![示例](${shot})`,
    '```',
    '',
    '~~~',
    `![波浪号围栏](${shot})`,
    '~~~',
    '',
    '````',
    '```',
    `![四反引号围栏](${shot})`,
    '```',
    '````',
    '',
    `\`![行内](${shot})\``,
    '',
    `![真图](${shot})`,
  ].join('\n');
  const out = await inlineTextImages(text);
  assert.ok(out.includes(`\`\`\`md\n![示例](${shot})\n\`\`\``), '反引号围栏必须原样保留');
  assert.ok(out.includes(`~~~\n![波浪号围栏](${shot})\n~~~`), '波浪号围栏同样原样保留');
  assert.ok(out.includes(`\`\`\`\n![四反引号围栏](${shot})\n\`\`\``), '4 个反引号的围栏不能被 3 个的闭合行提前关掉');
  assert.ok(out.includes(`\`![行内](${shot})\``), '行内代码必须原样保留');
  assert.ok(out.includes('![真图](dsh-local-image:'), '围栏外的真图仍要换成编号');
  assert.equal((out.match(/dsh-local-image:/g) || []).length, 1, '只有代码块外那一处能换成编号');
}));

test('未闭合的围栏一直保护到文末', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'shot.png');
  fs.writeFileSync(shot, TINY_PNG);
  const text = `示例：\n\n\`\`\`\n![x](${shot})\n`;
  assert.equal(await inlineTextImages(text), text);
}));

test('不是图片的地址一律保持字面 markdown', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'shot.png');
  fs.writeFileSync(shot, TINY_PNG);
  const cases = [
    '![r](https://cdn.example.com/a.png)',   // 远程图：App 自己会拉
    '![d](data:image/png;base64,AAAA)',      // 已经是内联形状
    '![rel](./docs/a.png)',                   // 相对路径：没有工作区目录（下面另有一条给了就内联）
    '![w](www.example.com/a.png)',            // 裸域名
    `![t](${path.join(dir, 'notes.txt')})`,   // 扩展名不是图片
    // 不存在的文件。用临时目录里的路径而不是 `/tmp/a.png`：后者在别人机器上
    // 真可能存在，那时这条会莫名其妙地红（2026-10-23 实测踩过）。
    `![bare](${path.join(dir, 'not-there.png')})`,
    '![empty](https://x.com/a.png)',          // 与第一条同形，保证多图场景不互相干扰
    // 网页图片地址（协议相对）与 Windows 网络共享：既不是本机文件，也不该去 stat。
    '![sina](//n.sinaimg.cn/finance/blackcat/pc/img/a.jpg)',
    '![unc](\\\\server\\share\\a.png)',
  ];
  for (const text of cases) {
    assert.equal(await inlineTextImages(text), text, text);
  }
  assert.ok(fs.existsSync(path.join(dir, 'shot.png')), '这些路径本身不该被创建/改写');
}));

// 桌面端画得出正文里的相对地址（它按会话工作区解析），手机端也得画得出：插件这边唯一的
// 差别就是「不拿绝对路径也得知道从哪里起算」，所以工作区目录一给，相对地址照样内联。
test('相对地址按工作区目录内联；没给目录或文件不存在时保持字面', () => withTempDir(async (dir) => {
  fs.mkdirSync(path.join(dir, 'deliverables'));
  fs.writeFileSync(path.join(dir, 'deliverables', 'shot.png'), TINY_PNG);
  const text = '![日落插画](deliverables/shot.png)';

  const withCwd = createTextImageBudget();
  withCwd.cwd = dir;
  const out = await inlineTextImages(text, withCwd);
  assert.ok(out.includes('dsh-local-image:'), out.slice(0, 80));
  assert.ok(out.includes('![日落插画]('), 'alt 与文字保持原样');

  // 2026-11-26 口径变了：同一段相对地址之前登记过，另一台设备查不到工作区目录时
  // 仍按原写法拿回同一个编号；真正从没登记过的相对地址才保持字面（见下面 missing）。
  const again = await inlineTextImages(text);
  assert.equal(again, out, '没给工作区目录也按原写法命中旧编号');

  const missing = createTextImageBudget();
  missing.cwd = dir;
  const missText = '![缺](deliverables/none.png)';
  assert.equal(await inlineTextImages(missText, missing), missText, '盘上没有就保持字面');
}));

test('扩展名像图片但字节不是图片：按魔术字节拒绝，绝不按扩展名撒谎', () => withTempDir(async (dir) => {
  const decoy = path.join(dir, 'decoy.png');
  fs.writeFileSync(decoy, Buffer.from('#!/bin/sh\necho not an image\n'));
  const text = `![x](${decoy})`;
  assert.equal(await inlineTextImages(text), text, '字节不是位图就不能内联');
}));

test('没有图片语法时返回同一个字符串（调用方据此免掉对象拷贝）', async () => {
  const text = '普通回答，只有行内 `code` 与 **强调**。';
  assert.equal(await inlineTextImages(text), text);
  assert.equal(await inlineTextImages('![a](https://x.com/a.png)'), '![a](https://x.com/a.png)');
});

test('预算用尽后剩下的图片保持字面 markdown', async () => withTempDir(async (dir) => {
  const a = path.join(dir, 'a.png');
  const b = path.join(dir, 'b.png');
  fs.writeFileSync(a, TINY_PNG);
  fs.writeFileSync(b, TINY_PNG);
  const text = `![a](${a})\n![b](${b})`;
  const out = await inlineTextImages(text, createTextImageBudget(0));
  assert.equal(out, text, '预算为 0 时一个字都不该动');

  const first = await inlineTextImages(text);
  assert.ok(first.includes('dsh-local-image:'), first);
  // 预算按「张数」算（编号只有几十字节）：两张小图都换得了。
  assert.equal((first.match(/dsh-local-image:/g) || []).length, 2, first);
}));

test('单张很大的图也照常登记编号并落持久副本（不再标 tooLarge，取图口走流式）', async () => withTempDir(async (dir) => {
  const huge = path.join(dir, 'huge.png');
  fs.writeFileSync(huge, Buffer.concat([TINY_PNG, Buffer.alloc(3 * 1024 * 1024)]));
  const out = await inlineTextImages(`![big](${huge})`);
  const m = /dsh-local-image:([a-f0-9]+)/.exec(out);
  assert.ok(m, '超过上限的图也要换成编号，不能退回字面 markdown');
  const entry = localImageOf(m[1]);
  assert.ok(entry, '编号要能在登记表里查到');
  assert.equal(entry.tooLarge, undefined, '需求变更：不再有「太大」这一档');
  assert.ok(entry.filePath && fs.existsSync(entry.filePath), '大图也要落持久副本，取图口按编号流式读它');
  assert.equal(fs.readFileSync(entry.filePath).length, 3 * 1024 * 1024 + TINY_PNG.length);
}));

/** 起一只只听回环的小服务跑一条用例；返回它自己关掉，不把端口漏出去。 */
async function withLoopbackServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// 生图插件常把成品图挂在自己电脑的一个回环小服务上，回的是 `http://127.0.0.1:<端口>/…`。
// 手机拿着它只会指回手机自己，所以由电脑去取回来、落盘、按编号给手机。下面几条真起服务跑。
test('回环地址上的图片由电脑取回、换成编号并可被取图口读到', () => withLoopbackServer((req, res) => {
  if (req.url === '/shot.png') {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(TINY_PNG);
    return;
  }
  res.writeHead(404);
  res.end();
}, async (base) => {
  const out = await inlineTextImages(`![远程生成](${base}/shot.png)`);
  const m = /dsh-local-image:([a-f0-9]+)/.exec(out);
  assert.ok(m, out);
  assert.ok(out.includes('![远程生成]('), 'alt 与文字保持原样');
  const entry = localImageOf(m[1]);
  assert.ok(entry && entry.mediaType === 'image/png', '按魔术字节登记成 PNG');
  assert.ok(entry.filePath && fs.existsSync(entry.filePath), '字节落成临时文件，取图口按编号读它');
  assert.equal(fs.readFileSync(entry.filePath).length, TINY_PNG.length, '落盘的就是取回来的那份字节');
}));

test('localhost 这种主机名同样认，路径与查询串原样交给电脑去取', () => withLoopbackServer((req, res) => {
  if (req.url === '/img?id=7') {
    res.writeHead(200);
    res.end(TINY_PNG);
    return;
  }
  res.writeHead(404);
  res.end();
}, async (base) => {
  const url = base.replace('127.0.0.1', 'localhost');
  const out = await inlineTextImages(`![](<${url}/img?id=7>)`);
  assert.ok(out.includes('dsh-local-image:'), out);
}));

test('回环地址但字节不是图片：保持字面 markdown', () => withLoopbackServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><p>not an image</p>');
}, async (base) => {
  const text = `![x](${base}/page.png)`;
  assert.equal(await inlineTextImages(text), text);
}));

test('回环地址但服务不在：保持字面 markdown，不抛也不干等', async () => {
  const text = '![x](http://127.0.0.1:1/nope.png)';
  assert.equal(await inlineTextImages(text), text);
});

test('非回环的远程图绝不由电脑去取（能力面只到回环）', async () => {
  const text = '![r](http://203.0.113.10:8080/a.png)';
  assert.equal(await inlineTextImages(text), text);
});

test('localImagePathOf 只认本机位图（相对地址要有工作区目录才认）', () => {
  assert.equal(localImagePathOf('/tmp/a.png'), path.normalize('/tmp/a.png'));
  assert.equal(localImagePathOf('</tmp/a.PNG>'), path.normalize('/tmp/a.PNG'));
  assert.equal(localImagePathOf(path.join(os.homedir(), 'a.png')), path.join(os.homedir(), 'a.png'));
  assert.equal(localImagePathOf('~/a.webp'), path.join(os.homedir(), 'a.webp'));
  assert.equal(localImagePathOf('file:///tmp/a.jpeg'), path.normalize('/tmp/a.jpeg'));
  assert.equal(localImagePathOf('https://x.com/a.png'), null);
  assert.equal(localImagePathOf('data:image/png;base64,AA'), null);
  assert.equal(localImagePathOf('a.png'), null);
  assert.equal(localImagePathOf('a.png', '/tmp'), path.normalize('/tmp/a.png'));
  assert.equal(localImagePathOf('./docs/a.png', '/tmp'), path.normalize('/tmp/docs/a.png'));
  assert.equal(localImagePathOf('/tmp/a.txt'), null);
});

// 网页地址与 Windows 网络路径都不是本机文件：不认它们，否则在 Windows 上会被当成本机绝对
// 路径（UNC）去 stat，一读就卡几十秒。真实现场：`![](//n.sinaimg.cn/…/a.jpg)` 卡了约 29 秒。
test('双分隔符打头的网页地址 / UNC / 扩展路径一律不认', () => {
  // 协议相对网页地址
  assert.equal(localImagePathOf('//n.sinaimg.cn/finance/blackcat/pc/img/a.jpg'), null);
  assert.equal(localImagePathOf('//cdn.example.com/x/a.png'), null);
  // Windows 网络共享（UNC）
  assert.equal(localImagePathOf('\\\\server\\share\\a.png'), null); // \\server\share\a.png
  // Windows 扩展长度路径（\\?\）
  assert.equal(localImagePathOf('\\\\?\\C:\\Users\\a.png'), null); // \\?\C:\Users\a.png
  // file:// 指向网络共享也不认（剥完仍是双斜杠）
  assert.equal(localImagePathOf('file:////server/share/a.png'), null);
});

test('目录即使叫 .png 也不是图片（只有普通文件才内联）', () => withTempDir(async (dir) => {
  const decoyDir = path.join(dir, 'dir.png');
  fs.mkdirSync(decoyDir);
  const text = `![d](${decoyDir})`;
  assert.equal(await inlineTextImages(text), text);
}));

// 上面都是纯函数；这一条走真实接线：事件 → resolveEventAttachments → deriveMessages，
// 也就是 App 真正收到的那份形状（text 与 blocks[].text 必须同时带上 data URI，
// 因为 MessageBubble 有 blocks 时渲染 blocks、没有时渲染 text，两条路都得能画出来）。
test('接线：事件文本里的本机图片在派生出的消息里也是内联形状', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'shot.png');
  fs.writeFileSync(shot, TINY_PNG);
  const event = {
    seq: 3,
    time: 1_700_000_000_000,
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: `看这张：\n\n![截图](${shot})\n\n完。` }] } },
  };
  const resolved = await resolveEventAttachments({}, 'sess-1', event);
  const items = deriveMessages([resolved]);
  const item = items[0];
  assert.ok(item.text.includes('dsh-local-image:'), item.text.slice(0, 120));
  assert.ok(item.blocks[0].text.includes('dsh-local-image:'), JSON.stringify(item.blocks[0]).slice(0, 120));
  assert.ok(item.text.includes('![截图]('), '文字部分仍在，只是目的地换了');

  const untouched = await resolveEventAttachments({}, 'sess-1', event, { budget: { remaining: 0 } });
  assert.ok(deriveMessages([untouched])[0].text.includes(`![截图](${shot})`), '预算用尽时保持字面 markdown');
}));

test('接线：无扩展名的附件对象在派生正文里也是编号形状，且计入改写签名', () => withTempDir(async (dir) => {
  const shot = path.join(dir, '34e712a40b94fef298946f088d59ccf4ab5d50f54e88e6fa39653d5e7eca8f4d');
  fs.writeFileSync(shot, fakeWebp(1040, 720));
  const event = {
    seq: 4,
    time: 1_700_000_000_001,
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: `![改后的引导页](${shot})` }] } },
  };
  const budget = createTextImageBudget();
  const resolved = await resolveEventAttachments({}, 'sess-1', event, { budget });
  const [item] = deriveMessages([resolved]);
  assert.ok(item.text.includes('dsh-local-image:'), item.text.slice(0, 120));
  assert.ok(item.blocks[0].text.includes('dsh-local-image:'), JSON.stringify(item.blocks[0]).slice(0, 120));
  assert.ok(!item.text.includes(shot), '原绝对路径不能留给手机');
  assert.equal(budget.signature.length, 1, '改写过就要进派生指纹');
}));

test('压缩摘要里的本机图片同样改写（摘要行在 App 里也是 Markdown）', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'shot.png');
  fs.writeFileSync(shot, TINY_PNG);
  for (const summary of [[{ type: 'text', text: `摘要 ![图](${shot})` }], `摘要 ![图](${shot})`]) {
    const event = {
      seq: 9,
      time: 1_700_000_000_003,
      type: 'compaction/summary',
      data: { compactionId: 'c-1', summary, shadowedSeqs: [1, 2] },
    };
    const resolved = await resolveEventAttachments({}, 'sess-1', event);
    const row = deriveMessages([resolved]).find((item) => item.kind === 'compaction');
    assert.ok(row && typeof row.summary === 'string' && row.summary.includes('dsh-local-image:'), JSON.stringify(row));
    assert.ok(!row.summary.includes(shot), '原绝对路径不能留在摘要里');
  }
}));

test('派生指纹：同一批图片编号顺序无关，多一张就换指纹，没有图时不改投影键', () => {
  const a = createTextImageBudget();
  const b = createTextImageBudget();
  a.signature.push('aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb');
  b.signature.push('bbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaa');
  assert.equal(withTextImageSignature('inlined', a), withTextImageSignature('inlined', b), '解析顺序会浮动，指纹不能跟着抖');
  b.signature.push('cccccccccccccccc');
  assert.notEqual(withTextImageSignature('inlined', a), withTextImageSignature('inlined', b), '多补上一张就是新结果');
  assert.equal(withTextImageSignature('inlined', createTextImageBudget()), 'inlined', '没有图时与老投影键逐字一致');
});

// 接线（相对地址）：工作区目录取自会话列表摘要，一条响应只查一次；会话不在列表里
// （或宿主没回）就退回「相对地址保持字面」，绝不抛。
test('接线：正文里的相对地址图片按会话工作区内联', () => withTempDir(async (dir) => {
  fs.mkdirSync(path.join(dir, 'deliverables'));
  fs.writeFileSync(path.join(dir, 'deliverables', 'shot.png'), TINY_PNG);
  const event = {
    seq: 5,
    time: 1_700_000_000_002,
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: '看这张：\n\n![日落](deliverables/shot.png)' }] } },
  };

  let listCalls = 0;
  const ctx = {
    apiProxy: {
      sessions: {
        list: async () => {
          listCalls += 1;
          return { result: { ok: true, value: { items: [{ sessionId: 'sess-1', cwd: dir }] } } };
        },
      },
    },
  };
  const resolved = await resolveEventAttachments(ctx, 'sess-1', event);
  const [item] = deriveMessages([resolved]);
  assert.ok(item.text.includes('dsh-local-image:'), item.text.slice(0, 120));
  assert.ok(item.blocks[0].text.includes('dsh-local-image:'), 'blocks 那条路同样要画得出来');
  assert.equal(listCalls, 1, '同一条响应只查一次会话列表');

  // 同一段正文之前登记过，另一台设备查不到会话工作区也按原写法拿回编号；不是「猜路径」。
  const noCwd = { apiProxy: { sessions: { list: async () => ({ result: { ok: true, value: { items: [] } } }) } } };
  const plain = await resolveEventAttachments(noCwd, 'sess-1', event);
  assert.ok(deriveMessages([plain], 'sess-no-cwd')[0].text.includes('dsh-local-image:'), '查不到工作区目录仍按原写法命中旧编号');

  // 一条会话列表都不该为绝对路径的图去查（那是老口径，不必多付一次 list 扫描）。
  const absolute = {
    seq: 6,
    time: 1_700_000_000_003,
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: `![绝对](${path.join(dir, 'deliverables', 'shot.png')})` }] } },
  };
  let absoluteCalls = 0;
  const counting = { apiProxy: { sessions: { list: async () => { absoluteCalls += 1; throw new Error('不该被调用'); } } } };
  const absoluteResolved = await resolveEventAttachments(counting, 'sess-1', absolute);
  assert.ok(deriveMessages([absoluteResolved])[0].text.includes('dsh-local-image:'), '绝对路径照旧换成编号');
  assert.equal(absoluteCalls, 0, '绝对路径不该触发会话列表查询');
}));

const attachmentEvent = () => ({
  seq: 4,
  time: 1_700_000_000_001,
  type: 'assistant/message',
  data: { message: { role: 'assistant', content: [
    { type: 'text', text: '图片见附件' },
    { type: 'image', mediaType: 'image/png', attachment: { attachmentId: 'missing-image', mediaType: 'image/png' }, name: 'preview.png' },
  ] } },
});

test('接线（取字节模式）：历史图片附件取回失败仍投影为可重试附件，不泄漏内部块 JSON', async () => {
  const ctx = { apiProxy: { sessions: { attachment: async () => { throw new Error('attachment unavailable'); } } } };
  const resolved = await resolveEventAttachments(ctx, 'sess-1', attachmentEvent(), { referencesOnly: false });
  const [item] = deriveMessages([resolved]);
  assert.equal(item.text, '图片见附件');
  assert.deepEqual(item.unavailableImages, [{ attachmentId: 'missing-image', mediaType: 'image/png', name: 'preview.png' }]);
  assert.equal(item.blocks.some((block) => block.text?.includes('dataUnavailable')), false);
});

// 默认（引用模式）是会话正文图片的正式契约：只下发 attachmentId、不带 data，且**一次宿主
// RPC 都不发**。这条钉的就是「探针式的取字节」不能再回来——它曾让一页 200 条带十几张
// 截图的响应接近 10MB，每次进会话都要重传一遍。
test('接线（引用模式）：图片只下发 attachmentId、不带 data，也不发附件 RPC', async () => {
  let calls = 0;
  const ctx = { apiProxy: { sessions: { attachment: async () => { calls += 1; throw new Error('不该被调用'); } } } };
  const resolved = await resolveEventAttachments(ctx, 'sess-1', attachmentEvent());
  assert.equal(calls, 0, '引用模式不该发宿主 attachment RPC');
  const [item] = deriveMessages([resolved]);
  assert.equal(item.text, '图片见附件');
  assert.deepEqual(item.images, [{ mediaType: 'image/png', name: 'preview.png', attachmentId: 'missing-image' }]);
  assert.equal(Object.hasOwn(item.images[0], 'data'), false, '引用条目不许带 data');
  assert.equal(item.unavailableImages, undefined, '引用模式下取不到字节不是「失败」，是没取');
});
/**
 * 拼一个最小的 JPEG：SOI +（可选）APP1/EXIF 的朝向条目 + SOF0 + EOI。
 *
 * 宽高只写在 SOF0 里；朝向只写在 EXIF 里 —— 正是手机竖拍照片的样子（像素横、靠 EXIF 转）。
 */
function jpegWithOrientation(width, height, orientation) {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (orientation) {
    const tiff = Buffer.alloc(26);
    tiff.write('II', 0, 'latin1');
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(orientation, 18);
    tiff.writeUInt32LE(0, 22);
    const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const app1 = Buffer.alloc(4);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(payload.length + 2, 2);
    parts.push(app1, payload);
  }
  const sof = Buffer.alloc(21);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(sof.length - 2, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  parts.push(sof, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

// 竖拍照片（像素 1200×600、EXIF 朝向 6）在 App 里按 `contain` 画进盒子 —— 宽高还是横的话，
// 那一格就是「中间一条小竖图 + 两侧大片空白」。对调之后盒子与画出来的图同一个比例。
test('JPEG 的 EXIF 朝向 5–8 要把宽高对调（竖拍照片）', () => {
  for (const orientation of [5, 6, 7, 8]) {
    assert.deepEqual(
      imageSizeOf(jpegWithOrientation(1200, 600, orientation)),
      { width: 600, height: 1200 },
      `朝向 ${orientation} 应当对调`,
    );
  }
  for (const orientation of [1, 2, 3, 4]) {
    assert.deepEqual(
      imageSizeOf(jpegWithOrientation(1200, 600, orientation)),
      { width: 1200, height: 600 },
      `朝向 ${orientation} 不该对调`,
    );
  }
  assert.deepEqual(
    imageSizeOf(jpegWithOrientation(800, 600, 0)),
    { width: 800, height: 600 },
    '没有 EXIF 的 JPEG 照旧按像素读',
  );
});

// 第二台设备重新打开会话时，宿主历史里的原路径还在、那个临时文件却可能已经被清掉。
test('原图被清掉后，同一段正文重投影仍是同一个编号，字节从持久副本取', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'moving.gif');
  const bytes = tinyGif(3, 2);
  fs.writeFileSync(shot, bytes);
  const text = `![动图](${shot})`;
  const first = await inlineTextImages(text);
  const matched = /!\[动图\]\(dsh-local-image:([a-f0-9]{16})\?w=3&h=2\)/.exec(first);
  assert.ok(matched, first);

  fs.unlinkSync(shot);
  assert.equal(await inlineTextImages(text), first, '重投影必须还是同一个编号，不能退回字面 markdown');
  const entry = localImageOf(matched[1]);
  assert.ok(entry && fs.existsSync(entry.filePath), '字节落在我们自己的持久副本里');
  assert.deepEqual(fs.readFileSync(entry.filePath), bytes, '副本就是原图那一份字节');
}));

test('模拟插件重启：持久索引让老编号继续可取，列目录也不会被当成路径读取', () => withTempDir(async (dir) => {
  const shot = path.join(dir, 'again.png');
  fs.writeFileSync(shot, TINY_PNG);
  const text = await inlineTextImages(`![重启后](${shot})`);
  const id = /dsh-local-image:([a-f0-9]{16})/.exec(text)[1];

  const modulePath = require.resolve('../lib/mobile/local-images.js');
  delete require.cache[modulePath];
  const restarted = require(modulePath);
  const entry = restarted.localImageOf(id);
  assert.ok(entry && fs.existsSync(entry.filePath), '重启后按编号找回持久副本');
  assert.equal(restarted.localImageOf('../index'), null, '编号形状不对仍然一律拒绝');
}));

test('相对地址：工作区目录查不到时，仍能靠原写法找回同一编号', () => withTempDir(async (dir) => {
  fs.mkdirSync(path.join(dir, 'deliverables'));
  const shot = path.join(dir, 'deliverables', 'shot.png');
  fs.writeFileSync(shot, TINY_PNG);
  const text = '![日落](deliverables/shot.png)';
  const budget = createTextImageBudget();
  budget.cwd = dir;
  const first = await inlineTextImages(text, budget);
  assert.ok(first.includes('dsh-local-image:'), first);
  assert.equal(await inlineTextImages(text), first, '没有 cwd 也该按原写法命中同一编号');
}));

test('副本落不稳就不发编号（不留指向临时路径的死链）', () => withTempDir(async (dir) => {
  const previousHome = process.env.DSH_HOME;
  const blocker = path.join(os.tmpdir(), `dsh-copy-fail-${process.pid}`);
  fs.writeFileSync(blocker, 'not a directory');
  process.env.DSH_HOME = blocker;
  try {
    const shot = path.join(dir, 'blocked.png');
    fs.writeFileSync(shot, TINY_PNG);
    const text = `![落不了盘](${shot})`;
    assert.equal(await inlineTextImages(text), text, '复制失败退回字面 markdown，不让手机拿到死编号');
  } finally {
    process.env.DSH_HOME = previousHome;
    fs.unlinkSync(blocker);
  }
}));

test('同一张回环图挂在两个地址上，重启后两个地址都换回同一编号', async () => withTempDir(async (dir) => {
  const bytes = tinyGif(3, 2);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'image/gif' });
    res.end(bytes);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const a = await inlineTextImages(`![a](${base}/a.gif)`);
  const b = await inlineTextImages(`![b](${base}/b.png)`);
  await new Promise((resolve) => server.close(resolve));

  const idA = /dsh-local-image:([a-f0-9]{16})/.exec(a);
  const idB = /dsh-local-image:([a-f0-9]{16})/.exec(b);
  assert.ok(idA && idB, `${a} / ${b}`);
  assert.equal(idA[1], idB[1], '同一份字节同一个编号');

  delete require.cache[require.resolve('../lib/mobile/local-images.js')];
  const restarted = require('../lib/mobile/local-images.js');
  assert.equal(await restarted.inlineTextImages(`![a](${base}/a.gif)`), a, '第一个地址仍能换回编号');
  assert.equal(await restarted.inlineTextImages(`![b](${base}/b.png)`), b, '第二个地址也要能换回编号');
}));
